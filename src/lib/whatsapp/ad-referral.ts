/**
 * Click-to-WhatsApp ad / post details Meta attaches to the first message a
 * customer sends from an ad (`messages[].referral` in the webhook). Stored
 * on `messages.ad_referral` (migration 068) so the inbox can show which ad
 * the customer came from.
 */
export interface AdReferral {
  source_type: 'ad' | 'post' | string
  source_id?: string
  source_url?: string
  headline?: string
  body?: string
  media_type?: string
  image_url?: string
  video_url?: string
  thumbnail_url?: string
  ctwa_clid?: string
}

const STRING_FIELDS = [
  'source_id',
  'source_url',
  'headline',
  'body',
  'media_type',
  'image_url',
  'video_url',
  'thumbnail_url',
  'ctwa_clid',
] as const

const URL_FIELDS = new Set(['source_url', 'image_url', 'video_url', 'thumbnail_url'])
const MAX_LENGTH = 2000

/**
 * Keep only the known referral fields, as bounded strings. URLs must be
 * http(s). Returns null when there is nothing worth showing.
 */
export function pickAdReferral(raw: unknown): AdReferral | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = raw as Record<string, unknown>
  const out: AdReferral = {
    source_type:
      typeof input.source_type === 'string' && input.source_type.trim()
        ? input.source_type.trim().slice(0, 20)
        : 'ad',
  }
  for (const field of STRING_FIELDS) {
    const value = input[field]
    if (typeof value !== 'string') continue
    const trimmed = value.trim().slice(0, MAX_LENGTH)
    if (!trimmed) continue
    if (URL_FIELDS.has(field) && !/^https?:\/\//i.test(trimmed)) continue
    out[field] = trimmed
  }
  const hasDetail = out.source_id || out.source_url || out.headline || out.body || out.ctwa_clid
  return hasDetail ? out : null
}

/** The insert failed only because migration 068 has not been run yet. */
export function isMissingAdReferralColumn(
  error: { code?: string; message?: string } | null | undefined,
): boolean {
  if (!error) return false
  return (
    (error.code === 'PGRST204' || error.code === '42703') &&
    /ad_referral/.test(error.message ?? '')
  )
}
