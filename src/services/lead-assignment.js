const ASSIGNMENT_DAYS = 3;
const ASSIGNMENT_MS = ASSIGNMENT_DAYS * 24 * 60 * 60_000;
const assignmentOutcomes = new Set(["NO_ANSWER", "VOICEMAIL"]);

function isAssignmentOutcome(outcome) {
  return assignmentOutcomes.has(outcome);
}

function nextAssignmentExpiry(currentExpiry, now = new Date()) {
  const current = currentExpiry ? new Date(currentExpiry) : null;
  const base = current && !Number.isNaN(current.getTime()) && current > now ? current : now;
  return new Date(base.getTime() + ASSIGNMENT_MS);
}

function assignmentAfterOutcome({ outcome, sequence, sdrId, currentExpiry, now = new Date() }) {
  if (!isAssignmentOutcome(outcome) || sequence >= 3) {
    return { assignedSdrId: null, assignmentExpiresAt: null };
  }

  return {
    assignedSdrId: sdrId,
    assignmentExpiresAt: nextAssignmentExpiry(currentExpiry, now),
  };
}

module.exports = {
  ASSIGNMENT_DAYS,
  assignmentAfterOutcome,
  isAssignmentOutcome,
  nextAssignmentExpiry,
};
