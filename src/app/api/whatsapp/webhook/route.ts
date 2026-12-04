import { NextResponse, after } from 'next/server'
import { createHash } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption'
import { getMediaUrl } from '@/lib/whatsapp/meta-api'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import {
  claimContactForNumber,
  findExistingContact,
  insertContactRow,
  isUniqueViolation,
} from '@/lib/contacts/dedupe'
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature'
import { matchesWebhookVerifyToken } from '@/lib/whatsapp/webhook-verification'
import {
  deliveryErrorLabel,
  parseMetaDeliveryError,
  type MetaDeliveryError,
} from '@/lib/whatsapp/delivery-error'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook'
import { processPendingCoexistenceEvents } from '@/lib/whatsapp/coexistence-sync'
import { parseInboundReply } from '@/lib/whatsapp/inbound-reply'
import { relocateSyncedMessage } from '@/lib/whatsapp/synced-message-relocation'
import { archiveWhatsAppMedia, parseProxyMediaUrl } from '@/lib/storage/media-archive'
import { isMissingAdReferralColumn, pickAdReferral } from '@/lib/whatsapp/ad-referral'
import {
  describeUnsupportedMessage,
  normalizeWebhookMessageStatus,
} from '@/lib/whatsapp/unsupported-message'
import {
  collectWebhookTargets,
  markWebhookReceived,
  relayWebhookCopies,
} from '@/lib/whatsapp/webhook-relay'

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
// plan's ceiling). Tune as needed.
export const maxDuration = 60

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

interface WhatsAppMessage {
  id: string
  from: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /** Template quick-reply tap, including a button on a carousel card. */
  button?: { payload?: string; text?: string }
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply'
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
  }
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
  /** "Delete for everyone": names the message the customer deleted. */
  revoke?: { original_message_id?: string; message_id?: string; id?: string }
  /** Click-to-WhatsApp ad / post the customer tapped to start the chat. */
  referral?: unknown
}

interface WhatsAppWebhookEntry {
  id: string
  changes: Array<{
    value: {
      messaging_product: string
      metadata: {
        display_phone_number: string
        phone_number_id: string
      }
      contacts?: Array<{
        profile?: { name?: string }
        wa_id: string
      }>
      messages?: WhatsAppMessage[]
      statuses?: Array<{
        id: string
        status: string
        timestamp: string
        recipient_id: string
        errors?: MetaDeliveryError[]
      }>
      // Coexistence webhook fields carry additional provider-owned shapes.
      // They are stored durably before the async sync worker interprets them.
      [key: string]: unknown
    }
    field: string
  }>
}

function extractWebhookPhoneNumberIds(rawBody: string): string[] {
  try {
    const body = JSON.parse(rawBody) as { entry?: WhatsAppWebhookEntry[] }
    const ids = new Set<string>()
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value
        const metadata = value.metadata
        if (typeof metadata?.phone_number_id === 'string') {
          ids.add(metadata.phone_number_id)
        }
        if (typeof value.phone_number_id === 'string') {
          ids.add(value.phone_number_id)
        }
      }
    }
    return [...ids]
  } catch {
    return []
  }
}

async function loadWebhookSignatureSecrets(rawBody: string): Promise<string[]> {
  const candidates = new Set<string>()
  const legacySecret = process.env.META_APP_SECRET?.trim()
  if (legacySecret) candidates.add(legacySecret)
  // Coexistence / Embedded Signup app (may differ from the legacy app).
  // Template and account events carry no phone_number_id, so without this
  // they would fail verification when only the coexistence app is used.
  const coexistenceSecret = process.env.META_COEXISTENCE_APP_SECRET?.trim()
  if (coexistenceSecret) candidates.add(coexistenceSecret)

  const phoneNumberIds = extractWebhookPhoneNumberIds(rawBody)
  if (phoneNumberIds.length === 0) return [...candidates]

  const { data, error } = await supabaseAdmin()
    .from('whatsapp_numbers')
    .select('phone_number_id, meta_app_secret')
    .in('phone_number_id', phoneNumberIds)

  if (error) {
    console.error('[webhook] failed to load per-number app secrets:', error)
    return [...candidates]
  }

  for (const row of data ?? []) {
    if (!row.meta_app_secret) continue
    try {
      candidates.add(decrypt(row.meta_app_secret))
    } catch (error) {
      console.error(
        '[webhook] failed to decrypt per-number app secret:',
        row.phone_number_id,
        error,
      )
    }
  }

  return [...candidates]
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode')
    const challenge = searchParams.get('hub.challenge')
    const verifyToken = searchParams.get('hub.verify_token')

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    // A platform token allows Meta to verify a brand-new app before its first
    // WhatsApp number exists in the database. Existing per-number tokens remain
    // valid below, so this is additive and requires no connection migration.
    const platformVerifyToken =
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN?.trim()
    if (matchesWebhookVerifyToken(verifyToken, platformVerifyToken)) {
      return webhookChallengeResponse(challenge)
    }

    // Every connected number may carry its own verification token.
    const { data: configs, error: configError } = await supabaseAdmin()
      .from('whatsapp_numbers')
      .select('id, verify_token')

    if (configError || !configs) {
      console.error('Error fetching configs for verification:', configError)
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      )
    }

    // Check if any config's verify_token matches. Also collect the
    // matching row so we can opportunistically upgrade its token to
    // GCM if it was still in the legacy CBC format.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null
    for (const config of configs) {
      if (!config.verify_token) continue
      try {
        if (
          matchesWebhookVerifyToken(verifyToken, decrypt(config.verify_token))
        ) {
          matchedConfig = config
          break
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      // Fire-and-forget GCM upgrade. Safe to run on every subscribe
      // since it's a no-op once the column is already GCM.
      if (isLegacyFormat(matchedConfig.verify_token)) {
        void supabaseAdmin()
          .from('whatsapp_numbers')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error,
              )
            }
          })
      }
      return webhookChallengeResponse(challenge)
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

function webhookChallengeResponse(challenge: string): Response {
  return new Response(challenge, {
    status: 200,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain',
    },
  })
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await request.text()
  const signature = request.headers.get('x-hub-signature-256')
  const candidateSecrets = await loadWebhookSignatureSecrets(rawBody)

  if (!verifyMetaWebhookSignature(rawBody, signature, candidateSecrets)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { entry?: WhatsAppWebhookEntry[] }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    try {
      await processWebhook(body)
      await processPendingCoexistenceEvents(supabaseAdmin(), 10)
    } catch (error) {
      console.error('Error processing webhook:', error)
    }
    // Bookkeeping + optional relay run after this app's own processing and
    // never throw, so they cannot affect inbound handling.
    const { phoneNumberIds } = collectWebhookTargets(body)
    await markWebhookReceived(supabaseAdmin(), phoneNumberIds)
    await relayWebhookCopies({
      admin: supabaseAdmin(),
      rawBody,
      signature,
      body,
    })
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

const COEXISTENCE_WEBHOOK_FIELDS = new Set([
  'history',
  'smb_app_state_sync',
  'smb_message_echoes',
  'account_update',
])

function isCoexistenceWebhookField(field: string): boolean {
  return COEXISTENCE_WEBHOOK_FIELDS.has(field)
}

interface NumberWebhookConfig {
  id: string
  account_id: string
  created_by_user_id: string
  access_token: string | null
  connection_method: 'cloud_api' | 'coexistence'
}

async function findWhatsAppNumberByPhoneId(
  phoneNumberId: string,
): Promise<NumberWebhookConfig | null> {
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_numbers')
    .select('id, account_id, created_by_user_id, access_token, connection_method')
    .eq('phone_number_id', phoneNumberId)
    .maybeSingle()

  if (error) {
    console.error('[webhook] number lookup failed:', phoneNumberId, error)
    return null
  }
  if (!data) return null
  if (data.created_by_user_id) return data as NumberWebhookConfig

  const { data: account } = await supabaseAdmin()
    .from('accounts')
    .select('owner_user_id')
    .eq('id', data.account_id)
    .maybeSingle()
  if (!account?.owner_user_id) return null
  return { ...data, created_by_user_id: account.owner_user_id } as NumberWebhookConfig
}

function coexistencePhoneNumberId(value: Record<string, unknown>): string | null {
  const metadata = value.metadata as { phone_number_id?: unknown } | undefined
  if (typeof metadata?.phone_number_id === 'string') return metadata.phone_number_id
  if (typeof value.phone_number_id === 'string') return value.phone_number_id
  return null
}

async function ingestCoexistenceEvent(
  entryId: string,
  field: string,
  value: Record<string, unknown>,
) {
  const phoneNumberId = coexistencePhoneNumberId(value)
  let number = phoneNumberId
    ? await findWhatsAppNumberByPhoneId(phoneNumberId)
    : null

  // Some account_update payloads identify only the WABA via entry.id.
  if (!number) {
    const { data } = await supabaseAdmin()
      .from('whatsapp_numbers')
      .select('id, account_id, created_by_user_id, access_token, connection_method')
      .eq('waba_id', entryId)
      .eq('connection_method', 'coexistence')
      .limit(2)
    if (data?.length === 1) number = data[0] as NumberWebhookConfig
  }

  if (!number) {
    console.warn('[webhook] coexistence event has no unique local number:', {
      field,
      phoneNumberId,
      entryId,
    })
    return
  }

  const payload = { entry_id: entryId, field, value }
  const eventKey = createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
  const { error } = await supabaseAdmin()
    .from('whatsapp_webhook_events')
    .upsert(
      {
        whatsapp_number_id: number.id,
        account_id: number.account_id,
        event_key: eventKey,
        event_type: field,
        payload,
      },
      { onConflict: 'whatsapp_number_id,event_key', ignoreDuplicates: true },
    )
  if (error) {
    console.error('[webhook] coexistence event persistence failed:', error)
    return
  }

  const now = new Date().toISOString()
  const eventName = typeof value.event === 'string' ? value.event : null
  const disconnected =
    field === 'account_update' &&
    (eventName === 'PARTNER_REMOVED' || eventName === 'DISABLED_UPDATE')

  const update: Record<string, unknown> = { last_event_at: now }
  if (field === 'history') update.history_sync_status = 'processing'
  if (field === 'smb_app_state_sync') update.contacts_sync_status = 'processing'
  if (disconnected) {
    update.status = 'disconnected'
    update.is_default = false
    update.disconnected_at = now
  }
  await supabaseAdmin().from('whatsapp_numbers').update(update).eq('id', number.id)

  // Keep sends deterministic if Meta disconnects the workspace default. A
  // different connected number is promoted; historical rows remain linked to
  // the disconnected sender and are never reassigned.
  if (disconnected) {
    const { data: current } = await supabaseAdmin()
      .from('whatsapp_numbers')
      .select('is_default')
      .eq('id', number.id)
      .maybeSingle()
    if (!current?.is_default) {
      const { data: existingDefault } = await supabaseAdmin()
        .from('whatsapp_numbers')
        .select('id')
        .eq('account_id', number.account_id)
        .eq('is_default', true)
        .maybeSingle()
      if (!existingDefault) {
        const { data: replacements } = await supabaseAdmin()
          .from('whatsapp_numbers')
          .select('id')
          .eq('account_id', number.account_id)
          .eq('status', 'connected')
          .neq('id', number.id)
          .order('created_at', { ascending: true })
          .limit(1)
        const replacement = replacements?.[0]
        if (replacement) {
          await supabaseAdmin()
            .from('whatsapp_numbers')
            .update({ is_default: true })
            .eq('id', replacement.id)
        }
      }
    }
  }
}

async function processWebhook(body: { entry?: WhatsAppWebhookEntry[] }) {
  if (!body.entry) return

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          { field: change.field, value: change.value as unknown },
          supabaseAdmin(),
          entry.id,
        )
        continue
      }

      const value = change.value
      const phoneNumberId = value.metadata?.phone_number_id

      // Coexistence events can be very large and may arrive out of order.
      // Store the complete change first; a retry-safe worker processes it
      // independently of this route's maxDuration.
      if (isCoexistenceWebhookField(change.field)) {
        await ingestCoexistenceEvent(entry.id, change.field, value)
        continue
      }

      const config = phoneNumberId
        ? await findWhatsAppNumberByPhoneId(phoneNumberId)
        : null

      // Handle status updates
      if (value.statuses) {
        if (!config) {
          console.error('No WhatsApp number found for status metadata:', phoneNumberId)
          continue
        }
        for (const status of value.statuses) {
          // A message mirrored via /api/v1/messages/sync may sit under a
          // guessed number; Meta's status names the real sender.
          await relocateSyncedMessage(supabaseAdmin(), status.id, config)
          await handleStatusUpdate(status, config.id)
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue

      if (!config) {
        console.error('No config found for phone_number_id:', phoneNumberId)
        continue
      }
      if (!config.access_token) {
        console.error('WhatsApp number has no access token:', phoneNumberId)
        continue
      }
      const decryptedAccessToken = decrypt(config.access_token)

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i]
        const contact = value.contacts[i] || value.contacts[0]

        await processMessage(
          message,
          contact,
          // Tenancy — drives every contact / conversation lookup
          // and the engines' active-row dispatch.
          config.account_id,
          // Audit / sender-of-record — used as the user_id on row
          // inserts that need it for NOT NULL FK compliance. Always
          // the admin who saved the WhatsApp config.
          config.created_by_user_id,
          decryptedAccessToken,
          config.id,
          'cloud_api',
        )
      }
    }
  }
}

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once Meta has
// delivered or the user has read or replied, a later "failed" status
// event is a bug in Meta's pipeline or a spoof attempt and must be
// ignored.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s)
  return idx < 0 ? -1 : idx
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent'
  }
  if (current === 'failed') {
    return false // failed is terminal
  }
  const ci = ladderLevel(current)
  const ii = ladderLevel(incoming)
  if (ii < 0) return false // unknown incoming status
  if (ci < 0) return true // unknown current — accept anything on the ladder
  return ii > ci
}

async function handleStatusUpdate(status: {
  id: string
  status: string
  timestamp: string
  recipient_id: string
  errors?: MetaDeliveryError[]
}, whatsappNumberId: string) {
  status = { ...status, status: normalizeWebhookMessageStatus(status.status) }
  const deliveryError =
    status.status === 'failed'
      ? parseMetaDeliveryError(status.errors)
      : null
  const failureLabel =
    status.status === 'failed' ? deliveryErrorLabel(deliveryError) : null
  if (failureLabel) {
    console.warn(
      `[webhook] WhatsApp delivery failed for ${status.id}: ${failureLabel}`,
    )
  }

  // 1) Mirror onto messages (legacy behavior) — Meta's status values
  //    already match the CHECK constraint on messages.status. No
  //    `.select()`: message_id is NOT unique (migration 009 — Meta ids
  //    repeat across numbers), so this updates 0..N rows and must not
  //    assume a single row.
  const { error: msgErr } = await supabaseAdmin()
    .from('messages')
    .update({
      status: status.status,
      delivery_error_code: deliveryError?.code ?? null,
      delivery_error_message: failureLabel,
    })
    .eq('message_id', status.id)
    .eq('whatsapp_number_id', whatsappNumberId)

  if (msgErr) {
    console.error('Error updating message status:', msgErr)
  }

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString()

  const { data: recipient, error: recFetchErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status, broadcasts!inner(whatsapp_number_id)')
    .eq('whatsapp_message_id', status.id)
    .eq('broadcasts.whatsapp_number_id', whatsappNumberId)
    .maybeSingle()

  if (recFetchErr) {
    console.error('Error fetching broadcast recipient:', recFetchErr)
  } else if (
    recipient &&
    // Guard transitions — forward-only on the success ladder, and
    // `failed` only from pre-delivered states.
    isValidStatusTransition(recipient.status, status.status)
  ) {
    const update: Record<string, unknown> = { status: status.status }
    if (status.status === 'sent' && !('sent_at' in update)) update.sent_at = tsIso
    if (status.status === 'delivered') update.delivered_at = tsIso
    if (status.status === 'read') update.read_at = tsIso
    if (status.status === 'failed') update.error_message = failureLabel

    const { error: recUpdateErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update(update)
      .eq('id', recipient.id)

    if (recUpdateErr) {
      console.error('Error updating broadcast recipient status:', recUpdateErr)
    }
  }

  // 3) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  //    Bounded to one row (message_id isn't unique) purely to resolve
  //    the owning account for delivery.
  const { data: msgRow } = await supabaseAdmin()
    .from('messages')
    .select('conversation_id, conversations(account_id)')
    .eq('message_id', status.id)
    .eq('whatsapp_number_id', whatsappNumberId)
    .limit(1)
    .maybeSingle()

  if (msgRow) {
    const conv = msgRow.conversations as { account_id: string } | null
    const accountId = conv?.account_id
    if (accountId) {
      await dispatchWebhookEvent(
        supabaseAdmin(),
        accountId,
        'message.status_updated',
        {
          whatsapp_message_id: status.id,
          conversation_id: msgRow.conversation_id,
          status: status.status,
          delivery_error_code: deliveryError?.code ?? null,
          delivery_error_message: failureLabel,
        }
      )
    }
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(
  accountId: string,
  contactId: string,
  whatsappNumberId: string,
) {
  try {
    // Most recent outbound broadcast in this account that hasn't
    // been replied to yet. Account-scoped so a shared inbox reply
    // marks the broadcast as replied regardless of which teammate
    // sent it.
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id, whatsapp_number_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .eq('broadcasts.whatsapp_number_id', whatsappNumberId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr)
    }
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
/**
 * Mark the message a customer deleted "for everyone". Meta names the
 * original in `revoke.original_message_id`; other spellings are accepted
 * defensively. The raw payload is logged because the shape is lightly
 * documented, so an unmatched revoke can be diagnosed from the logs.
 */
async function handleRevoke(
  message: WhatsAppMessage,
  conversationId: string,
  whatsappNumberId: string,
): Promise<void> {
  const originalId =
    message.revoke?.original_message_id ??
    message.revoke?.message_id ??
    message.revoke?.id ??
    message.context?.id ??
    null
  if (!originalId) {
    console.warn('[webhook] revoke without an original message id:', JSON.stringify(message))
    return
  }
  const deletedAt = new Date(parseInt(message.timestamp) * 1000).toISOString()
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .update({ deleted_by_customer_at: deletedAt })
    .eq('conversation_id', conversationId)
    .eq('whatsapp_number_id', whatsappNumberId)
    .eq('message_id', originalId)
    .select('id')
  if (error) {
    console.error('[webhook] failed to mark message as deleted by customer:', error.message)
    return
  }
  if (!data || data.length === 0) {
    console.warn('[webhook] revoke for an unknown message:', JSON.stringify(message))
  }
}

async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction
  if (!reaction?.message_id) return

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

async function processMessage(
  message: WhatsAppMessage,
  // Meta can omit the contact entry or its profile (e.g. no public name).
  contact: { profile?: { name?: string }; wa_id?: string } | undefined,
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string,
  whatsappNumberId: string,
  messageOrigin: 'cloud_api' | 'business_app' | 'history_sync',
) {
  const senderPhone = normalizePhone(message.from)
  const contactName = contact?.profile?.name ?? ''

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    senderPhone,
    contactName,
    whatsappNumberId,
  )
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id,
    whatsappNumberId,
  )
  if (!convResult) return
  const conversation = convResult.conversation

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // the reaction short-circuit below — so a conversation first opened by
  // a reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
      whatsapp_number_id: whatsappNumberId,
    })
  }

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id)
    return
  }

  // "Delete for everyone" — not a new message. Tag the original as deleted
  // (it stays visible to staff, migration 063) and stop: no bubble, no
  // unread bump, no flows / automations / AI.
  if (message.type === 'revoke') {
    await handleRevoke(message, conversation.id, whatsappNumberId)
    return
  }

  // Parse message content based on type
  const { contentText, mediaUrl, mediaType, interactiveReplyId } =
    await parseMessageContent(message, accessToken, whatsappNumberId)

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    )
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      )
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, template_name, message_id, status, created_at
  // `mediaType` is intentionally unused — the schema has no media_type
  // column; the MIME type is only used to construct the proxy URL during
  // parseMessageContent. Silence the unused-var warning:
  void mediaType

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'button'
      ? 'interactive' // template / carousel quick-reply tap
      : message.type === 'sticker'
        ? 'image'   // stickers are images
        : 'text'    // reaction, unknown → text fallback

  // Determine whether this is the contact's very first inbound message
  // BEFORE we insert, so the count is accurate. Covers the case where
  // the contact row already exists (manual add / CSV import) but they've
  // never messaged us before — which new_contact_created wouldn't catch.
  const { count: priorCustomerMsgCount } = await supabaseAdmin()
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer')
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0

  const messageRow = {
    conversation_id: conversation.id,
    sender_type: 'customer',
    content_type: contentType,
    content_text: contentText,
    media_url: mediaUrl,
    message_id: message.id,
    status: 'delivered',
    created_at: new Date(parseInt(message.timestamp) * 1000).toISOString(),
    reply_to_message_id: replyToInternalId,
    // Populated for interactive replies and template/carousel button taps.
    // Migration 010 added the column; null for all ordinary messages.
    interactive_reply_id: interactiveReplyId,
    whatsapp_number_id: whatsappNumberId,
    message_origin: messageOrigin,
  }
  const adReferral = pickAdReferral(message.referral)
  let { error: msgError } = await supabaseAdmin()
    .from('messages')
    .insert(adReferral ? { ...messageRow, ad_referral: adReferral } : messageRow)
  if (adReferral && isMissingAdReferralColumn(msgError)) {
    // Migration 068 not run yet: keep the message, drop the ad details.
    ;({ error: msgError } = await supabaseAdmin().from('messages').insert(messageRow))
  }

  if (msgError) {
    console.error('Error inserting message:', msgError)
    return
  }

  // Update conversation
  const { error: convError } = await supabaseAdmin()
    .from('conversations')
    .update({
      last_message_text: contentText || `[${message.type}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)

  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  // Keep a permanent copy of the media: Meta deletes it after about 7 days.
  // No-op until media storage is configured; never throws.
  const archivable = parseProxyMediaUrl(mediaUrl)
  if (archivable) await archiveWhatsAppMedia({ ...archivable, accessToken })

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id, whatsappNumberId)

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    whatsappNumberId,
    message:
      interactiveReplyId
        ? {
            kind: 'interactive_reply',
            reply_id: interactiveReplyId,
            reply_title: contentText ?? '',
            meta_message_id: message.id,
          }
        : {
            kind: 'text',
            text: contentText ?? message.text?.body ?? '',
            meta_message_id: message.id,
          },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const inboundText = contentText ?? message.text?.body ?? ''
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  // Content-level triggers are suppressed when a flow consumed the
  // message — see the comment block above.
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  for (const triggerType of automationTriggers) {
    runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      // Only automations of the number this message arrived on fire.
      whatsappNumberId,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // AI auto-reply. Runs only for plain-text inbound the deterministic
  // flow runner did NOT consume (flows win over the LLM), and only when
  // the account has enabled it. Awaited inside `after()` (same reason as
  // the webhook dispatch below); `dispatchInboundToAiReply` owns its
  // eligibility gates + try/catch and never throws.
  if (!flowConsumed && !interactiveReplyId && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
    })
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  })
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string,
  whatsappNumberId: string,
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  const verifyAndBuildUrl = async (
    mediaId: string
  ): Promise<string | null> => {
    try {
      await getMediaUrl({ mediaId, accessToken })
      return `/api/whatsapp/media/${mediaId}?number=${encodeURIComponent(whatsappNumberId)}`
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      )
      return null
    }
  }

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          mediaUrl: await verifyAndBuildUrl(message.document.id),
          mediaType: message.document.mime_type,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'button':
    case 'interactive': {
      // Template quick replies (including carousel cards) use top-level
      // `button`; regular interactive messages use `interactive`. Store both
      // as one internal reply shape so the inbox, Flows, and automations agree.
      const reply = parseInboundReply(message)
      if (reply?.contentText.startsWith('[Interactive reply')) {
        // A reply shape we can't read yet: keep the raw form for support.
        console.warn('[webhook] unreadable interactive reply:', JSON.stringify(message))
      }
      return reply ? { ...empty, ...reply } : empty
    }

    default:
      // Log the raw shape so new Meta message types can be supported.
      console.warn(
        `[webhook] unsupported message type "${message.type}":`,
        JSON.stringify(message),
      )
      return {
        ...empty,
        contentText: describeUnsupportedMessage(message),
      }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string,
  // Contacts are separate per WhatsApp number (migration 060).
  whatsappNumberId: string,
): Promise<ContactOutcome | null> {
  // Find an existing contact for this account by phone. The shared
  // helper pre-filters in SQL by the last-8-digit suffix (so we don't
  // pull every contact on every inbound message) then applies the
  // strict `phonesMatch` in JS on the small candidate set. The same
  // helper backs the manual contact form and CSV import, so all three
  // paths agree on what "same number" means (issue #212).
  const existingContact = await findExistingContact(
    supabaseAdmin(),
    accountId,
    phone,
    whatsappNumberId,
  )

  if (existingContact) {
    await claimContactForNumber(supabaseAdmin(), existingContact, whatsappNumberId)
    // Update name if it changed
    if (name && name !== existingContact.name) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  const { data: newContact, error: createError } = await insertContactRow(
    supabaseAdmin(),
    {
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: name || phone,
      whatsapp_number_id: whatsappNumberId,
    },
  )

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and the
    // unique index (migration 022) rejected the duplicate. Re-resolve
    // the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(
        supabaseAdmin(),
        accountId,
        phone,
        whatsappNumberId,
      )
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
  whatsappNumberId: string,
) {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — Meta retries a delivery, or a
  // batch fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .eq('whatsapp_number_id', whatsappNumberId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
      whatsapp_number_id: whatsappNumberId,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migration 036) rejected the duplicate. Re-resolve the winning
    // row instead of dropping the message — mirrors findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .eq('whatsapp_number_id', whatsappNumberId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
