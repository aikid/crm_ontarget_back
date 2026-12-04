ALTER TABLE "Lead"
  ADD COLUMN "assignedSdrId" TEXT,
  ADD COLUMN "assignmentExpiresAt" TIMESTAMP(3);

ALTER TABLE "Lead"
  ADD CONSTRAINT "Lead_assignedSdrId_fkey"
  FOREIGN KEY ("assignedSdrId") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "Lead_assignedSdrId_assignmentExpiresAt_idx"
  ON "Lead"("assignedSdrId", "assignmentExpiresAt");

-- Preserva a exclusividade de leads pendentes que já tiveram uma tentativa
-- recente antes da implantação desta regra.
WITH non_contacts AS (
  SELECT
    attempt."leadId",
    attempt."sdrId",
    attempt."createdAt",
    COUNT(*) OVER (PARTITION BY attempt."leadId") AS attempt_count,
    MIN(attempt."createdAt") OVER (PARTITION BY attempt."leadId") AS first_attempt_at,
    MAX(attempt."createdAt") OVER (PARTITION BY attempt."leadId") AS last_attempt_at
  FROM "Attempt" attempt
  INNER JOIN "Lead" lead ON lead."id" = attempt."leadId"
  WHERE lead."status" = 'PENDING'
    AND lead."attempts" BETWEEN 1 AND 2
    AND attempt."outcome" IN ('NO_ANSWER', 'VOICEMAIL')
), assignment_backfill AS (
  SELECT DISTINCT ON (non_contacts."leadId")
    non_contacts."leadId",
    non_contacts."sdrId",
    CASE
      WHEN non_contacts.attempt_count = 1
        THEN non_contacts.first_attempt_at + INTERVAL '3 days'
      WHEN non_contacts.last_attempt_at <= non_contacts.first_attempt_at + INTERVAL '3 days'
        THEN non_contacts.first_attempt_at + (non_contacts.attempt_count * INTERVAL '3 days')
      ELSE non_contacts.last_attempt_at + INTERVAL '3 days'
    END AS assignment_expires_at
  FROM non_contacts
  ORDER BY non_contacts."leadId", non_contacts."createdAt" DESC
)
UPDATE "Lead" lead
SET
  "assignedSdrId" = backfill."sdrId",
  "assignmentExpiresAt" = backfill.assignment_expires_at
FROM assignment_backfill backfill
WHERE lead."id" = backfill."leadId";

-- O estado legado EXHAUSTED era produzido exclusivamente pelo esgotamento
-- das três tentativas sem contato. A nova regra consolida esse caso em LIMBO.
UPDATE "Lead"
SET "status" = 'LIMBO'
WHERE "status" = 'EXHAUSTED'
  AND "attempts" >= 3;
