-- Rollback for 068_message_ad_referral.sql (drops the stored ad details).
BEGIN;
ALTER TABLE public.messages DROP COLUMN IF EXISTS ad_referral;
NOTIFY pgrst, 'reload schema';
COMMIT;
