import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { completeSyncedTemplateSnapshot } from './external-template-snapshot';

function dbReturning(rows: unknown[] | null, error: unknown = null) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    limit: vi.fn(async () => ({ data: rows, error })),
  };
  return { db: { from: vi.fn(() => query) } as unknown as SupabaseClient, query };
}

const definition = {
  header_type: 'text',
  header_content: 'Glamour Care',
  footer_text: 'Reply STOP to opt out',
  buttons: [
    { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+971501443888' },
    { type: 'URL', text: 'Pay now', url: 'https://glamourcareclinics.com/pay.php?urlid={{1}}', example: 'x' },
    { type: 'URL', text: 'Website', url: 'https://glamourcareclinics.com' },
    { type: 'QUICK_REPLY', text: 'Call me' },
  ],
};

describe('completeSyncedTemplateSnapshot', () => {
  it('adds header, footer and buttons the sync call left out', async () => {
    const { db, query } = dbReturning([definition]);
    const result = await completeSyncedTemplateSnapshot(db, 'acc', 'reminder', { body_text: 'Hi' });
    expect(query.eq).toHaveBeenCalledWith('account_id', 'acc');
    expect(query.eq).toHaveBeenCalledWith('name', 'reminder');
    expect(result).toEqual({
      body_text: 'Hi',
      header_type: 'text',
      header_text: 'Glamour Care',
      footer_text: 'Reply STOP to opt out',
      buttons: [
        { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+971501443888' },
        // Variable link: label only, never a wrong URL.
        { type: 'URL', text: 'Pay now' },
        { type: 'URL', text: 'Website', url: 'https://glamourcareclinics.com' },
        { type: 'QUICK_REPLY', text: 'Call me' },
      ],
    });
  });

  it('keeps what the caller sent', async () => {
    const { db } = dbReturning([definition]);
    const sent = { body_text: 'Hi', footer_text: 'Mine' };
    expect(await completeSyncedTemplateSnapshot(db, 'acc', 'reminder', sent)).toBe(sent);
  });

  it('skips header text with variables and parts the copies disagree on', async () => {
    const { db } = dbReturning([
      { ...definition, header_content: 'Hello {{1}}' },
      { ...definition, header_content: 'Hello {{1}}', footer_text: 'Other footer', buttons: null },
    ]);
    const result = await completeSyncedTemplateSnapshot(db, 'acc', 'reminder', { body_text: 'Hi' });
    expect(result).toEqual({ body_text: 'Hi' });
  });

  it('returns the payload unchanged when the template is plain, unknown or the lookup fails', async () => {
    const plain = { body_text: 'Hi' };
    expect(
      await completeSyncedTemplateSnapshot(dbReturning([{ header_type: null, header_content: null, footer_text: null, buttons: null }]).db, 'acc', 'r', plain),
    ).toBe(plain);
    expect(await completeSyncedTemplateSnapshot(dbReturning([]).db, 'acc', 'r', plain)).toBe(plain);
    expect(await completeSyncedTemplateSnapshot(dbReturning(null, { message: 'down' }).db, 'acc', 'r', plain)).toBe(plain);
    expect(await completeSyncedTemplateSnapshot(dbReturning([definition]).db, 'acc', null, plain)).toBe(plain);
  });
});
