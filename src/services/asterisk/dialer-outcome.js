const { HttpError } = require("../../lib/http-error");

const TERMINAL_CALL_STATUSES = new Set(["ENDED", "FAILED", "CANCELED", "BUSY", "NO_ANSWER", "REJECTED"]);
const VEHICLE_OUTCOMES = new Set(["FUTURE_INTEREST", "DIRECTED", "SCHEDULED"]);
const NOTES_OUTCOMES = new Set(["ALREADY_BOUGHT", "NOT_QUALIFIED", "LIMBO", "FUTURE_INTEREST", "DIRECTED", "SCHEDULED"]);

async function saveDialerOutcome(prisma, { callId, sdrId, data }) {
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const call = await tx.call.findFirst({
        where: { id: callId, sdrId, provider: "asterisk", origin: "DIALER" },
        include: { dialerOutcome: true },
      });
      if (!call) throw new HttpError(404, "Chamada do discador não encontrada.");
      if (!TERMINAL_CALL_STATUSES.has(call.status) || !call.endedAt) {
        throw new HttpError(409, "Aguarde o encerramento da chamada para registrar o resultado.");
      }
      if (call.dialerOutcome) {
        if (call.dialerOutcome.outcome !== data.outcome) {
          throw new HttpError(409, "Esta chamada já possui outro resultado registrado.");
        }
        return { record: call.dialerOutcome, replayed: true };
      }

      const record = await tx.dialerCallOutcome.create({
        data: {
          callId: call.id,
          sdrId,
          outcome: data.outcome,
          vehicle: VEHICLE_OUTCOMES.has(data.outcome) ? data.vehicle || null : null,
          notes: NOTES_OUTCOMES.has(data.outcome) ? data.notes || null : null,
          callbackAt: data.outcome === "CALLBACK" ? data.callbackAt : null,
          appointmentDate: data.outcome === "SCHEDULED" ? data.appointment.date : null,
          appointmentPeriod: data.outcome === "SCHEDULED" ? data.appointment.period : null,
          appointmentSeller: data.outcome === "SCHEDULED" ? data.appointment.seller || null : null,
        },
      });
      await tx.call.update({ where: { id: call.id }, data: { result: data.outcome.toLowerCase(), detail: "Outros - Discador" } });
      return { record, replayed: false };
    });
    return outcome;
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    const concurrent = await prisma.dialerCallOutcome.findUnique({ where: { callId } });
    if (concurrent?.sdrId === sdrId && concurrent.outcome === data.outcome) {
      return { record: concurrent, replayed: true };
    }
    throw new HttpError(409, "Esta chamada já possui outro resultado registrado.");
  }
}

module.exports = { saveDialerOutcome };
