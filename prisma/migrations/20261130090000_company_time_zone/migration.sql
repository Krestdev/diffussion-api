-- The company's time zone, copied from the core's Tenant.timeZone by the directory sync: the days
-- of « Temps passé » (owner 2026-11-30). Every company starts on Douala time until the next sync.
ALTER TABLE "company" ADD COLUMN "timeZone" VARCHAR(60) NOT NULL DEFAULT 'Africa/Douala';
