const test = require("node:test");
const assert = require("node:assert/strict");
const { saveDialerOutcome } = require("../src/services/asterisk/dialer-outcome");

function fakePrisma(overrides = {}) {
  const callRecord = {
    id: "call-1",
    sdrId: "sdr-1",
    provider: "asterisk",
    origin: "DIALER",
    status: "ENDED",
    endedAt: new Date(),
    dialerOutcome: null,
    ...overrides,
  };
  const outcomes = [];
  const tx = {
    call: {
      async findFirst({ where }) {
        return callRecord.id === where.id && callRecord.sdrId === where.sdrId && callRecord.origin === where.origin ? callRecord : null;
      },
      async update({ data }) {
        Object.assign(callRecord, data);
        return callRecord;
      },
    },
    dialerCallOutcome: {
      async create({ data }) {
        const record = { id: "outcome-1", createdAt: new Date(), updatedAt: new Date(), ...data };
        outcomes.push(record);
        callRecord.dialerOutcome = record;
        return record;
      },
    },
  };
  return {
    callRecord,
    outcomes,
    ...tx,
    async $transaction(callback) { return callback(tx); },
  };
}

test("registra desfecho do discador sem criar tentativa de lead", async () => {
  const prisma = fakePrisma();
  const saved = await saveDialerOutcome(prisma, {
    callId: "call-1",
    sdrId: "sdr-1",
    data: { outcome: "VOICEMAIL" },
  });

  assert.equal(saved.replayed, false);
  assert.equal(saved.record.outcome, "VOICEMAIL");
  assert.equal(prisma.outcomes.length, 1);
  assert.equal("attempt" in prisma, false);
  assert.equal(prisma.callRecord.result, "voicemail");
  assert.equal(prisma.callRecord.detail, "Outros - Discador");
});

test("repetição do mesmo desfecho é idempotente", async () => {
  const prisma = fakePrisma();
  const input = { callId: "call-1", sdrId: "sdr-1", data: { outcome: "DIRECTED", vehicle: "Modelo X" } };
  await saveDialerOutcome(prisma, input);
  const replay = await saveDialerOutcome(prisma, input);

  assert.equal(replay.replayed, true);
  assert.equal(prisma.outcomes.length, 1);
  assert.equal(replay.record.vehicle, "Modelo X");
});

test("registra os dados estruturados de agendamento no desfecho do discador", async () => {
  const prisma = fakePrisma();
  const appointmentDate = new Date("2027-01-15T15:00:00.000Z");
  const saved = await saveDialerOutcome(prisma, {
    callId: "call-1",
    sdrId: "sdr-1",
    data: {
      outcome: "SCHEDULED",
      appointment: { date: appointmentDate, period: "Tarde", seller: "Carlos Mendes" },
    },
  });

  assert.equal(saved.record.appointmentDate, appointmentDate);
  assert.equal(saved.record.appointmentPeriod, "Tarde");
  assert.equal(saved.record.appointmentSeller, "Carlos Mendes");
  assert.equal("attempt" in prisma, false);
});

test("rejeita resultado antes do encerramento e acesso por outro SDR", async () => {
  const active = fakePrisma({ status: "CONNECTED", endedAt: null });
  await assert.rejects(
    saveDialerOutcome(active, { callId: "call-1", sdrId: "sdr-1", data: { outcome: "DIRECTED" } }),
    /Aguarde o encerramento/,
  );

  const owned = fakePrisma();
  await assert.rejects(
    saveDialerOutcome(owned, { callId: "call-1", sdrId: "sdr-2", data: { outcome: "DIRECTED" } }),
    /não encontrada/,
  );
});
