const { Prisma } = require("@prisma/client");
const { HttpError } = require("../lib/http-error");

const RESERVATION_MINUTES = 15;

function reservationWindow(now = new Date()) {
  return new Date(now.getTime() + RESERVATION_MINUTES * 60_000);
}

async function lockUser(tx, userId) {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`);
}

async function reserveNextCandidate(tx, userId, campaignId, now) {
  const candidates = await tx.$queryRaw(Prisma.sql`
    SELECT lead."id", lead."assignedSdrId", lead."assignmentExpiresAt"
    FROM "Lead" lead
    WHERE lead."campaignId" = ${campaignId}
      AND lead."status" = 'PENDING'
      AND lead."invalidPhone" = false
      AND lead."attempts" < 3
      AND (lead."reservedUntil" IS NULL OR lead."reservedUntil" <= ${now})
      AND (
        lead."assignedSdrId" IS NULL
        OR lead."assignmentExpiresAt" IS NULL
        OR lead."assignmentExpiresAt" <= ${now}
        OR lead."assignedSdrId" = ${userId}
      )
    ORDER BY lead."createdAt" ASC, lead."id" ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  `);

  if (!candidates.length) return null;
  const candidate = candidates[0];
  const hasActiveAssignment = candidate.assignedSdrId
    && candidate.assignmentExpiresAt
    && candidate.assignmentExpiresAt > now;
  const clearStaleAssignment = !hasActiveAssignment
    && (candidate.assignedSdrId || candidate.assignmentExpiresAt);

  return tx.lead.update({
    where: { id: candidate.id },
    data: {
      reservedById: userId,
      reservedAt: now,
      reservedUntil: reservationWindow(now),
      ...(clearStaleAssignment ? { assignedSdrId: null, assignmentExpiresAt: null } : {}),
    },
  });
}

async function claimNextLead(prisma, userId, campaignId) {
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const now = new Date();

    const current = await tx.lead.findFirst({
      where: { reservedById: userId, reservedUntil: { gt: now } },
      orderBy: { reservedAt: "asc" },
    });
    if (current) {
      if (current.campaignId !== campaignId) {
        throw new HttpError(409, "Finalize ou libere o lead atual antes de acessar outra campanha.");
      }
      return current;
    }

    const reserved = await reserveNextCandidate(tx, userId, campaignId, now);
    if (!reserved) throw new HttpError(404, "Não há leads disponíveis na fila.");
    return reserved;
  });
}

async function renewReservation(prisma, userId, leadId) {
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const now = new Date();
    const rows = await tx.$queryRaw(Prisma.sql`
      SELECT "id", "reservedById", "reservedUntil"
      FROM "Lead"
      WHERE "id" = ${leadId}
      FOR UPDATE
    `);
    const lead = rows[0];
    if (!lead) throw new HttpError(404, "Lead não encontrado.");
    if (lead.reservedById !== userId || !lead.reservedUntil || lead.reservedUntil <= now) {
      throw new HttpError(409, "A reserva deste lead expirou ou pertence a outro SDR.");
    }
    return tx.lead.update({
      where: { id: leadId },
      data: { reservedUntil: reservationWindow(now) },
    });
  });
}

async function switchCampaignReservation(prisma, userId, campaignId) {
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const now = new Date();

    // A tela pode perder a referencia do lead anterior enquanto a reserva
    // continua no banco. Por isso a troca completa acontece no servidor.
    await tx.lead.updateMany({
      where: { reservedById: userId, campaignId: { not: campaignId } },
      data: { reservedById: null, reservedAt: null, reservedUntil: null },
    });

    const current = await tx.lead.findFirst({
      where: { reservedById: userId, campaignId, reservedUntil: { gt: now } },
      orderBy: { reservedAt: "asc" },
    });
    if (current) return current;

    // Nao lanca dentro da transacao: assim a liberacao anterior e confirmada
    // mesmo quando a campanha de destino esta sem leads disponiveis.
    return reserveNextCandidate(tx, userId, campaignId, now);
  });
}

async function releaseReservation(prisma, userId, leadId) {
  const released = await prisma.lead.updateMany({
    where: { id: leadId, reservedById: userId },
    data: { reservedById: null, reservedAt: null, reservedUntil: null },
  });
  if (!released.count) throw new HttpError(409, "Este lead não está reservado para o SDR autenticado.");
}

async function claimCallback(prisma, userId, leadId) {
  return prisma.$transaction(async (tx) => {
    await lockUser(tx, userId);
    const now = new Date();
    const active = await tx.lead.findFirst({ where: { reservedById: userId, reservedUntil: { gt: now } } });
    if (active && active.id !== leadId) {
      throw new HttpError(409, "Finalize ou libere o lead atual antes de iniciar o retorno.");
    }

    const rows = await tx.$queryRaw(Prisma.sql`
      SELECT lead."id", lead."reservedById", lead."reservedUntil", lead."attempts",
             callback."assignedToId", callback."scheduledAt", callback."completedAt"
      FROM "Lead" lead
      INNER JOIN "Callback" callback ON callback."leadId" = lead."id"
      WHERE lead."id" = ${leadId}
      FOR UPDATE OF lead
    `);
    const lead = rows[0];
    if (!lead) throw new HttpError(404, "Retorno não encontrado.");
    if (lead.assignedToId !== userId || lead.completedAt) throw new HttpError(403, "Este retorno pertence a outro SDR.");
    if (lead.scheduledAt > now) throw new HttpError(409, "O horário deste retorno ainda não chegou.");
    if (lead.attempts >= 3) throw new HttpError(409, "Este lead já atingiu o limite de três tentativas.");
    if (lead.reservedUntil && lead.reservedUntil > now && lead.reservedById !== userId) {
      throw new HttpError(409, "Este lead já está em atendimento por outro SDR.");
    }

    return tx.lead.update({
      where: { id: leadId },
      data: { reservedById: userId, reservedAt: now, reservedUntil: reservationWindow(now) },
    });
  });
}

module.exports = {
  RESERVATION_MINUTES,
  claimCallback,
  claimNextLead,
  releaseReservation,
  reservationWindow,
  renewReservation,
  switchCampaignReservation,
};
