import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  MessageTemplate,
  TemplateMessageButtonSnapshot,
  TemplateMessageSnapshot,
} from '@/types';

type TemplateDefinition = Pick<
  MessageTemplate,
  'header_type' | 'header_content' | 'footer_text' | 'buttons'
>;

const HAS_VARIABLE = /\{\{\s*\d+\s*\}\}/;

/**
 * Buttons as the customer sees them, from the template definition alone.
 * A URL button with a variable keeps its label but no link: the real link
 * was filled in by the sending system and is unknown here.
 */
function staticButtons(
  buttons: TemplateDefinition['buttons']
): TemplateMessageButtonSnapshot[] | undefined {
  const out = (buttons ?? []).map((button): TemplateMessageButtonSnapshot => {
    switch (button.type) {
      case 'URL':
        return HAS_VARIABLE.test(button.url)
          ? { type: button.type, text: button.text }
          : { type: button.type, text: button.text, url: button.url };
      case 'PHONE_NUMBER':
        return { type: button.type, text: button.text, phone_number: button.phone_number };
      case 'COPY_CODE':
        return { type: button.type, text: button.text };
      case 'QUICK_REPLY':
        return { type: button.type, text: button.text };
    }
  });
  return out.length ? out : undefined;
}

/**
 * Fill in what a synced template message left out (header text, footer,
 * buttons) from the workspace's own copy of that template, so the inbox
 * shows it as the customer saw it. Anything the caller sent wins. Text
 * with variables is left out rather than shown with raw {{1}}. Media
 * headers are not guessed. Never throws.
 */
export async function completeSyncedTemplateSnapshot(
  db: SupabaseClient,
  accountId: string,
  templateName: string | null,
  payload: TemplateMessageSnapshot | null
): Promise<TemplateMessageSnapshot | null> {
  if (!templateName) return payload;
  if (payload?.header_type || payload?.footer_text || payload?.buttons?.length) {
    return payload;
  }
  try {
    const { data, error } = await db
      .from('message_templates')
      .select('header_type, header_content, footer_text, buttons')
      .eq('account_id', accountId)
      .eq('name', templateName)
      .limit(5);
    if (error || !data?.length) return payload;

    // Same name in several languages / WABAs: only use parts they agree on.
    const definitions = data as TemplateDefinition[];
    const first = definitions[0];
    const same = (pick: (d: TemplateDefinition) => unknown) =>
      definitions.every((d) => JSON.stringify(pick(d) ?? null) === JSON.stringify(pick(first) ?? null));

    const completed: TemplateMessageSnapshot = { ...(payload ?? {}) } as TemplateMessageSnapshot;
    let added = false;
    if (
      first.header_type === 'text' &&
      first.header_content &&
      !HAS_VARIABLE.test(first.header_content) &&
      same((d) => [d.header_type, d.header_content])
    ) {
      completed.header_type = 'text';
      completed.header_text = first.header_content;
      added = true;
    }
    if (first.footer_text && same((d) => d.footer_text)) {
      completed.footer_text = first.footer_text;
      added = true;
    }
    if (same((d) => d.buttons)) {
      const buttons = staticButtons(first.buttons);
      if (buttons) {
        completed.buttons = buttons;
        added = true;
      }
    }
    return added ? completed : payload;
  } catch (error) {
    console.warn('[external-message-sync] template lookup failed:', error);
    return payload;
  }
}
