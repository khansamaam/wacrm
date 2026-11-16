-- 068: remember which Click-to-WhatsApp ad / post a message came from.
--
-- Meta attaches a `referral` object (headline, body, source_url, ad id,
-- ctwa_clid, image) to the first message a customer sends from an ad. The
-- webhook stores the cleaned object here and the inbox shows a "From ad"
-- card on that message. NULL for every other message.
--
-- Additive only. The app keeps working before this runs (it retries the
-- insert without the column). Rollback:
-- supabase/migrations/rollback/068_message_ad_referral_rollback.sql

BEGIN;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS ad_referral JSONB;

COMMENT ON COLUMN public.messages.ad_referral IS
  'Click-to-WhatsApp referral (ad/post headline, source_url, ids) from the inbound webhook; NULL otherwise.';

NOTIFY pgrst, 'reload schema';

COMMIT;
