import { describe, expect, it } from 'vitest'
import { isMissingAdReferralColumn, pickAdReferral } from './ad-referral'

describe('pickAdReferral', () => {
  it('keeps the known Click-to-WhatsApp fields', () => {
    expect(
      pickAdReferral({
        source_url: 'https://fb.me/abc',
        source_id: '1202',
        source_type: 'ad',
        headline: ' Gold loan offer ',
        body: 'Tap to chat',
        media_type: 'image',
        image_url: 'https://scontent.example/x.jpg',
        ctwa_clid: 'clid-1',
        extra: 'dropped',
      }),
    ).toEqual({
      source_url: 'https://fb.me/abc',
      source_id: '1202',
      source_type: 'ad',
      headline: 'Gold loan offer',
      body: 'Tap to chat',
      media_type: 'image',
      image_url: 'https://scontent.example/x.jpg',
      ctwa_clid: 'clid-1',
    })
  })

  it('drops non-http urls and non-string values', () => {
    expect(
      pickAdReferral({ source_type: 'post', source_url: 'javascript:alert(1)', headline: 5, source_id: '9' }),
    ).toEqual({ source_type: 'post', source_id: '9' })
  })

  it('returns null without useful detail', () => {
    expect(pickAdReferral(undefined)).toBeNull()
    expect(pickAdReferral('ad')).toBeNull()
    expect(pickAdReferral({ source_type: 'ad', media_type: 'image' })).toBeNull()
  })

  it('bounds long strings', () => {
    const r = pickAdReferral({ headline: 'x'.repeat(5000) })
    expect(r?.headline).toHaveLength(2000)
    expect(r?.source_type).toBe('ad')
  })
})

describe('isMissingAdReferralColumn', () => {
  it('detects the pre-migration error only', () => {
    expect(isMissingAdReferralColumn({ code: 'PGRST204', message: "Could not find the 'ad_referral' column of 'messages'" })).toBe(true)
    expect(isMissingAdReferralColumn({ code: '42703', message: 'column "ad_referral" does not exist' })).toBe(true)
    expect(isMissingAdReferralColumn({ code: 'PGRST204', message: "Could not find the 'other' column" })).toBe(false)
    expect(isMissingAdReferralColumn({ code: '23505', message: 'ad_referral' })).toBe(false)
    expect(isMissingAdReferralColumn(null)).toBe(false)
  })
})
