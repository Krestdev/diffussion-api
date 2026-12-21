-- « Temps passé » (owner 2026-11-29): the active time of each person in Diffusion, per day of the
-- company's time zone, credited by the tabs' heartbeats. One row per person per day, kept for good.
CREATE TABLE "user_activity_day" (
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "activeSeconds" INTEGER NOT NULL DEFAULT 0,
    "sessions" INTEGER NOT NULL DEFAULT 1,
    "firstSeenAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_activity_day_pkey" PRIMARY KEY ("userId","day")
);

CREATE INDEX "user_activity_day_companyId_day_idx" ON "user_activity_day"("companyId", "day");

ALTER TABLE "user_activity_day" ADD CONSTRAINT "user_activity_day_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "user_activity_day" ADD CONSTRAINT "user_activity_day_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
