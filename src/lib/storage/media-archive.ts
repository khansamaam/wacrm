import { AwsClient } from 'aws4fetch'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'

/**
 * Permanent copy of WhatsApp media in S3-compatible object storage
 * (Backblaze B2; Cloudflare R2, Oracle etc. work the same way).
 *
 * Meta keeps media sent to us for only about 7 days; after that its media
 * id returns "object does not exist" (code 100, subcode 33). Messages keep
 * their `/api/whatsapp/media/<id>?number=<numberId>` proxy URL; the proxy
 * serves the stored copy when it exists and otherwise falls back to Meta.
 *
 * Disabled (every function a no-op returning null/false) until
 * MEDIA_STORAGE_ENDPOINT, MEDIA_STORAGE_REGION, MEDIA_STORAGE_BUCKET,
 * MEDIA_STORAGE_KEY_ID and MEDIA_STORAGE_SECRET are set. The bucket stays
 * private; requests are signed (path-style URLs). Nothing here throws:
 * archiving must never affect message handling.
 */

interface StorageConfig {
  client: AwsClient
  baseUrl: string
}

let cachedConfig: StorageConfig | null | undefined

function storage(): StorageConfig | null {
  if (cachedConfig !== undefined) return cachedConfig
  const endpoint = process.env.MEDIA_STORAGE_ENDPOINT?.trim().replace(/\/+$/, '')
  const region = process.env.MEDIA_STORAGE_REGION?.trim()
  const bucket = process.env.MEDIA_STORAGE_BUCKET?.trim()
  const accessKeyId = process.env.MEDIA_STORAGE_KEY_ID?.trim()
  const secretAccessKey = process.env.MEDIA_STORAGE_SECRET?.trim()
  cachedConfig =
    endpoint && region && bucket && accessKeyId && secretAccessKey
      ? {
          client: new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region }),
          baseUrl: `${/^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`}/${bucket}`,
        }
      : null
  return cachedConfig
}

export function mediaArchiveEnabled(): boolean {
  return storage() !== null
}

/** Test hook: forget the cached env config. */
export function resetMediaArchiveConfig(): void {
  cachedConfig = undefined
}

export function mediaArchiveKey(whatsappNumberId: string, mediaId: string): string {
  return `whatsapp/${encodeURIComponent(whatsappNumberId)}/${encodeURIComponent(mediaId)}`
}

const PROXY_URL = /^\/api\/whatsapp\/media\/([^?/]+)\?(?:.*&)?number=([^&]+)/

/** `{ mediaId, whatsappNumberId }` from a stored proxy media_url, or null. */
export function parseProxyMediaUrl(
  mediaUrl: string | null | undefined,
): { mediaId: string; whatsappNumberId: string } | null {
  const match = mediaUrl ? PROXY_URL.exec(mediaUrl) : null
  if (!match) return null
  try {
    return {
      mediaId: decodeURIComponent(match[1]),
      whatsappNumberId: decodeURIComponent(match[2]),
    }
  } catch {
    return null
  }
}

export async function getArchivedMedia(
  whatsappNumberId: string,
  mediaId: string,
): Promise<{ buffer: Uint8Array; contentType: string } | null> {
  const config = storage()
  if (!config) return null
  try {
    const res = await config.client.fetch(
      `${config.baseUrl}/${mediaArchiveKey(whatsappNumberId, mediaId)}`,
    )
    if (res.status === 404) return null
    if (!res.ok) {
      console.warn(`[media-archive] storage read failed for ${mediaId}: ${res.status}`)
      return null
    }
    return {
      buffer: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') || 'application/octet-stream',
    }
  } catch (error) {
    console.warn(`[media-archive] storage read failed for ${mediaId}:`, error)
    return null
  }
}

export async function putArchivedMedia(
  whatsappNumberId: string,
  mediaId: string,
  buffer: Uint8Array,
  contentType: string,
): Promise<boolean> {
  const config = storage()
  if (!config) return false
  try {
    // Sign, then send the bytes directly: a signed Request carries its body
    // as a stream (chunked upload) and B2 rejects that with 411 Length
    // Required. A plain buffer body gets a Content-Length.
    const signed = await config.client.sign(
      `${config.baseUrl}/${mediaArchiveKey(whatsappNumberId, mediaId)}`,
      {
        method: 'PUT',
        body: buffer as BodyInit,
        headers: { 'Content-Type': contentType || 'application/octet-stream' },
      },
    )
    const res = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: buffer as BodyInit,
    })
    if (!res.ok) {
      console.warn(`[media-archive] storage write failed for ${mediaId}: ${res.status}`)
      return false
    }
    return true
  } catch (error) {
    console.warn(`[media-archive] storage write failed for ${mediaId}:`, error)
    return false
  }
}

async function isArchived(whatsappNumberId: string, mediaId: string): Promise<boolean> {
  const config = storage()
  if (!config) return false
  try {
    const res = await config.client.fetch(
      `${config.baseUrl}/${mediaArchiveKey(whatsappNumberId, mediaId)}`,
      { method: 'HEAD' },
    )
    return res.ok
  } catch {
    return false
  }
}

/**
 * Download a media item from Meta and keep a permanent copy. Pass the decrypted
 * `accessToken` when the caller already has it; otherwise the number's
 * token is loaded with `db`. Returns true when the file is stored.
 */
export async function archiveWhatsAppMedia(args: {
  whatsappNumberId: string
  mediaId: string
  accessToken?: string | null
  db?: SupabaseClient
}): Promise<boolean> {
  const { whatsappNumberId, mediaId } = args
  if (!storage()) return false
  try {
    if (await isArchived(whatsappNumberId, mediaId)) return true
    let accessToken = args.accessToken ?? null
    if (!accessToken && args.db) {
      const { data } = await args.db
        .from('whatsapp_numbers')
        .select('access_token')
        .eq('id', whatsappNumberId)
        .maybeSingle()
      const encrypted = data?.access_token as string | undefined
      accessToken = encrypted ? decrypt(encrypted) : null
    }
    if (!accessToken) return false
    const info = await getMediaUrl({ mediaId, accessToken })
    const { buffer, contentType } = await downloadMedia({ downloadUrl: info.url, accessToken })
    return await putArchivedMedia(
      whatsappNumberId,
      mediaId,
      new Uint8Array(buffer),
      contentType || info.mimeType,
    )
  } catch (error) {
    console.warn(
      `[media-archive] could not archive ${mediaId}:`,
      error instanceof Error ? error.message : error,
    )
    return false
  }
}

/** Meta's answer for a media id it no longer keeps (code 100, subcode 33). */
export function isExpiredMetaMediaError(error: unknown): boolean {
  return error instanceof Error && /Meta code 100, subcode 33\b/.test(error.message)
}
