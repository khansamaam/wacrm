import { describe, expect, it } from 'vitest'
import { parseInboundReply } from './inbound-reply'

describe('parseInboundReply', () => {
  it('normalizes a template or carousel quick-reply button', () => {
    expect(
      parseInboundReply({
        type: 'button',
        button: { text: 'Buy me', payload: 'BUY_ME' },
      }),
    ).toEqual({
      contentText: 'Buy me',
      interactiveReplyId: 'BUY_ME',
    })
  })

  it('falls back to button text when a legacy payload is absent', () => {
    expect(
      parseInboundReply({ type: 'button', button: { text: 'Call me' } }),
    ).toEqual({
      contentText: 'Call me',
      interactiveReplyId: 'Call me',
    })
  })

  it('normalizes an interactive button reply', () => {
    expect(
      parseInboundReply({
        type: 'interactive',
        interactive: {
          button_reply: { id: 'existing', title: 'Existing customer' },
        },
      }),
    ).toEqual({
      contentText: 'Existing customer',
      interactiveReplyId: 'existing',
    })
  })

  it('turns a Flow / ad lead-form submission into readable text', () => {
    expect(
      parseInboundReply({
        type: 'interactive',
        interactive: {
          type: 'nfm_reply',
          nfm_reply: {
            name: 'flow',
            body: 'Sent',
            response_json: JSON.stringify({
              flow_token: 'secret-token',
              screen_0_Full_name_0: 'Sara Ali',
              screen_0_Treatment_1: ['Acne', 'Scars'],
              preferred_time: 'Evening',
              empty: '',
            }),
          },
        },
      }),
    ).toEqual({
      contentText:
        'Form submitted\nFull name: Sara Ali\nTreatment: Acne, Scars\nPreferred time: Evening',
      interactiveReplyId: null,
    })
  })

  it('falls back to the form body when the response is not JSON', () => {
    expect(
      parseInboundReply({
        type: 'interactive',
        interactive: { type: 'nfm_reply', nfm_reply: { body: 'Sent', response_json: 'oops' } },
      })?.contentText,
    ).toBe('Form submitted\nSent')
  })

  it('names unknown interactive types instead of a blank reply', () => {
    expect(
      parseInboundReply({ type: 'interactive', interactive: { type: 'call_permission_reply' } }),
    ).toEqual({
      contentText: '[Interactive reply: call_permission_reply]',
      interactiveReplyId: null,
    })
  })

  it('ignores ordinary inbound messages', () => {
    expect(parseInboundReply({ type: 'text' })).toBeNull()
  })
})
