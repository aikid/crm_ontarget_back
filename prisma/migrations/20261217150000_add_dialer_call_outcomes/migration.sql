CREATE TABLE "DialerCallOutcome" (
  "id" TEXT NOT NULL,
  "callId" TEXT NOT NULL,
  "sdrId" TEXT NOT NULL,
  "outcome" "AttemptOutcome" NOT NULL,
  "vehicle" TEXT,
  "notes" TEXT,
  "callbackAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DialerCallOutcome_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DialerCallOutcome_callId_key" ON "DialerCallOutcome"("callId");
CREATE INDEX "DialerCallOutcome_sdrId_createdAt_idx" ON "DialerCallOutcome"("sdrId", "createdAt");
CREATE INDEX "DialerCallOutcome_outcome_createdAt_idx" ON "DialerCallOutcome"("outcome", "createdAt");

ALTER TABLE "DialerCallOutcome"
  ADD CONSTRAINT "DialerCallOutcome_callId_fkey"
  FOREIGN KEY ("callId") REFERENCES "Call"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DialerCallOutcome"
  ADD CONSTRAINT "DialerCallOutcome_sdrId_fkey"
  FOREIGN KEY ("sdrId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
