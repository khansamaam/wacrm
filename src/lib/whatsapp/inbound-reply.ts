/**
 * Minimal webhook shape shared by Meta's two reply formats:
 *
 * - Template quick-reply buttons (including carousel cards) arrive as a
 *   top-level `button` message.
 * - Interactive button/list replies arrive under `interactive`.
 *
 * Normalising both shapes here keeps the webhook route and downstream flow /
 * automation matching independent of Meta's transport-specific structure.
 */
export interface MetaInboundReplyMessage {
  type: string
  button?: {
    payload?: string
    text?: string
  }
  interactive?: {
    type?: string
    button_reply?: { id?: string; title?: string }
    list_reply?: { id?: string; title?: string; description?: string }
    /** WhatsApp Flow / ad lead-form submission. */
    nfm_reply?: { name?: string; body?: string; response_json?: string }
  }
}

/** First line of a form submission's text; the inbox labels it "Form reply". */
export const FORM_REPLY_HEADER = 'Form submitted'

const MAX_FORM_FIELDS = 30
const MAX_FORM_VALUE = 500

/**
 * Meta's Flow field keys look like `screen_0_Full_name_0`; show `Full name`.
 * Other keys are shown with underscores as spaces.
 */
function formFieldLabel(key: string): string {
  const stripped = key.replace(/^screen_\d+_/, '').replace(/_\d+$/, '')
  const label = stripped.replace(/_/g, ' ').trim()
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : key
}

function formFieldValue(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) {
    const parts = value.map(formFieldValue).filter(Boolean)
    return parts.length ? parts.join(', ') : null
  }
  if (typeof value === 'object') return clean(JSON.stringify(value))
  return clean(String(value))
}

/** Readable "Form submitted / Label: value" text for an nfm_reply. */
function describeFormReply(
  reply: NonNullable<NonNullable<MetaInboundReplyMessage['interactive']>['nfm_reply']>,
): string {
  const lines = [FORM_REPLY_HEADER]
  let fields: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(reply.response_json ?? '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fields = parsed as Record<string, unknown>
    }
  } catch {
    // Not JSON: fall through to the body text below.
  }
  for (const [key, raw] of Object.entries(fields)) {
    if (key === 'flow_token') continue
    if (lines.length > MAX_FORM_FIELDS) break
    const value = formFieldValue(raw)
    if (value) lines.push(`${formFieldLabel(key)}: ${value.slice(0, MAX_FORM_VALUE)}`)
  }
  if (lines.length === 1) {
    const body = clean(reply.body)
    if (body) lines.push(body)
  }
  return lines.join('\n')
}

export interface ParsedInboundReply {
  contentText: string
  interactiveReplyId: string | null
}

function clean(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/** Return a display label and stable routing id for an inbound button tap. */
export function parseInboundReply(
  message: MetaInboundReplyMessage,
): ParsedInboundReply | null {
  if (message.type === 'button') {
    const text = clean(message.button?.text)
    const payload = clean(message.button?.payload)

    return {
      contentText: text ?? payload ?? '[Button reply]',
      // Meta normally supplies payload. Falling back to the visible text
      // keeps legacy templates routable when their webhook omits it.
      interactiveReplyId: payload ?? text,
    }
  }

  if (message.type === 'interactive') {
    if (message.interactive?.nfm_reply) {
      return {
        contentText: describeFormReply(message.interactive.nfm_reply),
        interactiveReplyId: null,
      }
    }
    const reply =
      message.interactive?.button_reply ?? message.interactive?.list_reply
    const id = clean(reply?.id)
    const title = clean(reply?.title)

    const subtype = clean(message.interactive?.type)
    return {
      contentText:
        title ?? id ?? (subtype ? `[Interactive reply: ${subtype}]` : '[Interactive reply]'),
      interactiveReplyId: id,
    }
  }

  return null
}
