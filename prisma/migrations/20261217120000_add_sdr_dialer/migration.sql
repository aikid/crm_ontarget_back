CREATE TYPE "CallOrigin" AS ENUM ('LEAD', 'DIALER');

ALTER TABLE "Call"
  ADD COLUMN "origin" "CallOrigin" NOT NULL DEFAULT 'LEAD',
  ALTER COLUMN "leadId" DROP NOT NULL;

ALTER TABLE "Call"
  ADD CONSTRAINT "Call_origin_lead_check"
  CHECK (
    ("origin" = 'LEAD' AND "leadId" IS NOT NULL)
    OR ("origin" = 'DIALER' AND "leadId" IS NULL)
  );
