const assert = require("node:assert/strict");
const test = require("node:test");

const {
  assignmentAfterOutcome,
  nextAssignmentExpiry,
} = require("../src/services/lead-assignment");

test("a primeira tentativa sem contato vincula o lead ao SDR por três dias", () => {
  const now = new Date("2026-12-04T12:00:00.000Z");
  const assignment = assignmentAfterOutcome({
    outcome: "VOICEMAIL",
    sequence: 1,
    sdrId: "sdr-1",
    currentExpiry: null,
    now,
  });

  assert.equal(assignment.assignedSdrId, "sdr-1");
  assert.equal(assignment.assignmentExpiresAt.toISOString(), "2026-12-07T12:00:00.000Z");
});

test("nova tentativa acrescenta três dias ao prazo ainda vigente", () => {
  const now = new Date("2026-12-05T12:00:00.000Z");
  const expiry = nextAssignmentExpiry(new Date("2026-12-07T12:00:00.000Z"), now);
  assert.equal(expiry.toISOString(), "2026-12-10T12:00:00.000Z");
});

test("prazo já vencido reinicia a contagem a partir da nova tentativa", () => {
  const now = new Date("2026-12-10T12:00:00.000Z");
  const expiry = nextAssignmentExpiry(new Date("2026-12-07T12:00:00.000Z"), now);
  assert.equal(expiry.toISOString(), "2026-12-13T12:00:00.000Z");
});

test("a terceira tentativa encerra a exclusividade para o lead ir ao limbo", () => {
  const assignment = assignmentAfterOutcome({
    outcome: "NO_ANSWER",
    sequence: 3,
    sdrId: "sdr-1",
    currentExpiry: new Date("2026-12-10T12:00:00.000Z"),
    now: new Date("2026-12-05T12:00:00.000Z"),
  });

  assert.deepEqual(assignment, { assignedSdrId: null, assignmentExpiresAt: null });
});
