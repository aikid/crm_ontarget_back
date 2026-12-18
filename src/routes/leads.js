const express = require("express");
const { Prisma } = require("@prisma/client");
const { z } = require("zod");
const prisma = require("../lib/prisma");
const { HttpError, required } = require("../lib/http-error");
const { findLead, leadInclude } = require("../services/lead-query");
const { assignmentAfterOutcome, isAssignmentOutcome } = require("../services/lead-assignment");
const { reservationWindow } = require("../services/sdr-queue");
const { serializeLead } = require("../services/serializers");
const { leadForAuth } = require("../auth/access");
const { requireCsrf, requireRole } = require("../middleware/auth");

const router = express.Router();
const outcomes = new Set([
  "NO_ANSWER",
  "VOICEMAIL",
  "INVALID_NUMBER",
  "REFUSED",
  "CONTACTED",
  "QUALIFIED",
  "DIRECTED",
  "SCHEDULED",
  "NOT_QUALIFIED",
  "ALREADY_BOUGHT",
  "LIMBO",
  "FUTURE_INTEREST",
  "CALLBACK",
]);

const leadStatusByOutcome = {
  INVALID_NUMBER: "INVALID_NUMBER",
  REFUSED: "REFUSED",
  CONTACTED: "CONTACTED",
  QUALIFIED: "QUALIFIED",
  DIRECTED: "DIRECTED",
  SCHEDULED: "SCHEDULED",
  NOT_QUALIFIED: "NOT_QUALIFIED",
  ALREADY_BOUGHT: "ALREADY_BOUGHT",
  LIMBO: "LIMBO",
  FUTURE_INTEREST: "FUTURE_INTEREST",
  CALLBACK: "CALLBACK",
};

const legacyCallResult = {
  NO_ANSWER: "no_answer",
  VOICEMAIL: "voicemail",
  INVALID_NUMBER: "invalid",
  REFUSED: "no_interest",
  CONTACTED: "contacted",
  QUALIFIED: "qualified",
  DIRECTED: "directed",
  SCHEDULED: "scheduled",
  NOT_QUALIFIED: "not_qualified",
  ALREADY_BOUGHT: "already_bought",
  LIMBO: "limbo",
  FUTURE_INTEREST: "future_interest",
  CALLBACK: "callback",
};

const outcomesWithVehicle = new Set(["FUTURE_INTEREST", "DIRECTED", "SCHEDULED"]);
const outcomesWithNotes = new Set(["ALREADY_BOUGHT", "NOT_QUALIFIED", "LIMBO", "FUTURE_INTEREST", "DIRECTED", "SCHEDULED"]);
const appointmentSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Informe uma data de agendamento válida."),
  period: z.enum(["Manhã", "Tarde", "Noite"], { message: "Informe o período do agendamento." }),
  seller: z.string().trim().max(120).optional(),
});

function appointmentDate(value) {
  const date = new Date(`${value}T12:00:00-03:00`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, "A data do agendamento é inválida.");
  }
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  if (value < today) throw new HttpError(400, "O agendamento não pode ser registrado em uma data passada.");
  return date;
}

function optionalNotes(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new HttpError(400, "notes deve ser um texto.");
  const notes = value.trim();
  if (notes.length > 2_000) throw new HttpError(400, "As observações devem ter no máximo 2.000 caracteres.");
  return notes || null;
}

function optionalVehicle(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400, "vehicle deve ser um texto.");
  const vehicle = value.trim();
  if (vehicle.length > 120) throw new HttpError(400, "O veículo de interesse deve ter no máximo 120 caracteres.");
  return vehicle || undefined;
}

router.get("/:leadId", requireRole("GESTOR", "CLIENT", "SELLER"), async (request, response) => {
  const lead = await leadForAuth(request.auth, request.params.leadId, leadInclude);
  if (["CLIENT", "SELLER"].includes(request.auth.user.role)) {
    const completedAudit = await prisma.audit.findFirst({
      where: { leadId: lead.id, auditedAt: { not: null } },
      select: { id: true },
    });
    if (!completedAudit) throw new HttpError(404, "Lead auditado não encontrado.");
  }
  response.json(serializeLead(lead));
});

router.post("/:leadId/outcomes", requireRole("SDR"), requireCsrf, async (request, response) => {
  const outcome = required(request.body.outcome || request.body.result, "outcome");
  if (!outcomes.has(outcome)) throw new HttpError(400, "Resultado de contato inválido.");
  const notes = outcomesWithNotes.has(outcome) ? optionalNotes(request.body.notes) : null;
  const vehicle = outcomesWithVehicle.has(outcome) ? optionalVehicle(request.body.vehicle) : undefined;
  const leadId = request.params.leadId;
  await leadForAuth(request.auth, leadId);

  let callbackAt = null;
  let appointment = null;
  if (outcome === "CALLBACK") {
    const rawDate = request.body.callback?.scheduledAt || request.body.callbackAt;
    callbackAt = new Date(required(rawDate, "callback.scheduledAt"));
    if (Number.isNaN(callbackAt.getTime())) throw new HttpError(400, "A data do retorno é inválida.");
    if (callbackAt <= new Date()) throw new HttpError(400, "O retorno deve ser agendado para uma data futura.");
  }
  if (outcome === "SCHEDULED") {
    const parsed = appointmentSchema.parse(request.body.appointment);
    appointment = { ...parsed, date: appointmentDate(parsed.date), seller: parsed.seller || null };
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Lead" WHERE "id" = ${leadId} FOR UPDATE`);
    const lead = await tx.lead.findUnique({ where: { id: leadId } });
    if (!lead) throw new HttpError(404, "Lead não encontrado.");

    const call = request.body.callId
      ? await tx.call.findFirst({
          where: { id: request.body.callId, leadId, sdrId: request.auth.user.id },
          include: { attempt: true },
        })
      : null;

    if (call?.attempt) {
      if (call.attempt.outcome !== outcome) {
        throw new HttpError(409, "Esta ligação já possui outro resultado registrado.");
      }
      return { replayed: true };
    }

    const now = new Date();
    if (lead.reservedById !== request.auth.user.id || !lead.reservedUntil || lead.reservedUntil <= now) {
      throw new HttpError(409, "A reserva deste lead expirou ou pertence a outro SDR.");
    }
    if (lead.attempts >= 3) throw new HttpError(409, "Este lead já atingiu o limite de três tentativas.");
    if (outcome === "CALLBACK" && lead.attempts >= 2) {
      throw new HttpError(409, "Não é possível agendar retorno após a terceira e última tentativa.");
    }

    const sequence = lead.attempts + 1;
    const status = isAssignmentOutcome(outcome)
      ? (sequence >= 3 ? "LIMBO" : "PENDING")
      : leadStatusByOutcome[outcome];
    const assignment = assignmentAfterOutcome({
      outcome,
      sequence,
      sdrId: request.auth.user.id,
      currentExpiry: lead.assignedSdrId === request.auth.user.id ? lead.assignmentExpiresAt : null,
      now,
    });
    const keepLeadReserved = outcome === "VOICEMAIL" && sequence < 3;

    const attempt = await tx.attempt.create({
      data: {
        leadId,
        sdrId: request.auth.user.id,
        sequence,
        outcome,
        notes,
        startedAt: lead.reservedAt || now,
        finishedAt: now,
      },
    });

    await tx.lead.update({
      where: { id: leadId },
      data: {
        status,
        attempts: sequence,
        lastContact: now,
        invalidPhone: outcome === "INVALID_NUMBER",
        ...(vehicle ? { vehicle } : {}),
        reservedById: keepLeadReserved ? request.auth.user.id : null,
        reservedAt: keepLeadReserved ? now : null,
        reservedUntil: keepLeadReserved ? reservationWindow(now) : null,
        ...assignment,
      },
    });

    if (lead.attempts === 0) {
      await tx.campaign.update({ where: { id: lead.campaignId }, data: { workedLeads: { increment: 1 } } });
    }

    if (outcome === "CALLBACK") {
      await tx.callback.upsert({
        where: { leadId },
        create: { leadId, assignedToId: request.auth.user.id, scheduledAt: callbackAt, notes },
        update: { assignedToId: request.auth.user.id, scheduledAt: callbackAt, notes, completedAt: null },
      });
    } else {
      await tx.callback.updateMany({ where: { leadId, completedAt: null }, data: { completedAt: now } });
    }

    if (["QUALIFIED", "DIRECTED", "SCHEDULED"].includes(outcome)) {
      const qualificationType = outcome === "SCHEDULED" ? "Agendado" : outcome === "DIRECTED" ? "Direcionado" : "Qualificado";
      await tx.qualification.upsert({
        where: { leadId },
        create: { leadId, type: qualificationType, notes },
        update: { type: qualificationType, notes },
      });
    }

    if (outcome === "SCHEDULED") {
      await tx.appointment.upsert({
        where: { leadId },
        create: { leadId, date: appointment.date, period: appointment.period, seller: appointment.seller, notes },
        update: { date: appointment.date, period: appointment.period, seller: appointment.seller, notes },
      });
    }

    if (call) {
      await tx.call.update({
        where: { id: call.id },
        data: {
          attemptId: attempt.id,
          result: legacyCallResult[outcome],
          detail: notes,
          durationSec: Number.isInteger(request.body.durationSec) ? request.body.durationSec : undefined,
          endedAt: now,
        },
      });
    }

    return { replayed: false };
  });

  response.status(result.replayed ? 200 : 201).json(serializeLead(await findLead(leadId)));
});

module.exports = router;
