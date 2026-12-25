-- Additive compatibility: existing attachment byte counts are represented exactly.
-- DOUBLE PRECISION preserves integer byte sizes through 2^53, beyond supported disk sizes.
ALTER TABLE "MessageAttachment" ALTER COLUMN "size" TYPE DOUBLE PRECISION;
CREATE INDEX "Message_createdAt_id_idx" ON "Message"("createdAt", "id");
