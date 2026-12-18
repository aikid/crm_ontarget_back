ALTER TABLE "DialerCallOutcome"
  ADD COLUMN "appointmentDate" TIMESTAMP(3),
  ADD COLUMN "appointmentPeriod" TEXT,
  ADD COLUMN "appointmentSeller" TEXT;
