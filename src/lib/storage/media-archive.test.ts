import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  archiveWhatsAppMedia,
  getArchivedMedia,
  isExpiredMetaMediaError,
  mediaArchiveEnabled,
  parseProxyMediaUrl,
  putArchivedMedia,
  resetMediaArchiveConfig,
} from './media-archive'

const STORAGE_ENV = {
  MEDIA_STORAGE_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com/',
  MEDIA_STORAGE_REGION: 'eu-central-003',
  MEDIA_STORAGE_BUCKET: 'media',
  MEDIA_STORAGE_KEY_ID: 'key',
  MEDIA_STORAGE_SECRET: 'secret',
}

function setStorageEnv(on: boolean) {
  for (const [k, v] of Object.entries(STORAGE_ENV)) {
    if (on) process.env[k] = v
    else delete process.env[k]
  }
  resetMediaArchiveConfig()
}

describe('parseProxyMediaUrl', () => {
  it('reads media id and number id', () => {
    expect(parseProxyMediaUrl('/api/whatsapp/media/123?number=abc-1')).toEqual({
      mediaId: '123',
      whatsappNumberId: 'abc-1',
    })
    expect(parseProxyMediaUrl('/api/whatsapp/media/1%2F2?x=1&number=n%201')).toEqual({
      mediaId: '1/2',
      whatsappNumberId: 'n 1',
    })
  })

  it('ignores other urls', () => {
    expect(parseProxyMediaUrl(null)).toBeNull()
    expect(parseProxyMediaUrl('/api/whatsapp/media/123')).toBeNull()
    expect(parseProxyMediaUrl('https://cdn.example/x.jpg')).toBeNull()
  })
})

describe('isExpiredMetaMediaError', () => {
  it('matches only code 100 / subcode 33', () => {
    expect(isExpiredMetaMediaError(new Error('Unsupported get request (Meta code 100, subcode 33, trace x)'))).toBe(true)
    expect(isExpiredMetaMediaError(new Error('(Meta code 100, subcode 2388273)'))).toBe(false)
    expect(isExpiredMetaMediaError(new Error('(Meta code 10)'))).toBe(false)
    expect(isExpiredMetaMediaError('code 100, subcode 33')).toBe(false)
  })
})

describe('when storage is not configured', () => {
  beforeEach(() => setStorageEnv(false))

  it('does nothing and never calls fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    expect(mediaArchiveEnabled()).toBe(false)
    expect(await getArchivedMedia('n', 'm')).toBeNull()
    expect(await putArchivedMedia('n', 'm', new Uint8Array([1]), 'image/jpeg')).toBe(false)
    expect(await archiveWhatsAppMedia({ whatsappNumberId: 'n', mediaId: 'm', accessToken: 't' })).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
})

describe('when storage is configured', () => {
  beforeEach(() => setStorageEnv(true))
  afterEach(() => {
    vi.restoreAllMocks()
    setStorageEnv(false)
  })

  function requestOf(call: unknown[]): Request {
    return call[0] as Request
  }

  it('reads an archived object', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Uint8Array([7, 8]), { status: 200, headers: { 'content-type': 'image/png' } }),
    )
    const hit = await getArchivedMedia('num', '42')
    expect(hit?.contentType).toBe('image/png')
    expect(Array.from(hit!.buffer)).toEqual([7, 8])
    const req = requestOf(fetchSpy.mock.calls[0])
    expect(req.url).toBe('https://s3.eu-central-003.backblazeb2.com/media/whatsapp/num/42')
    expect(req.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=key\/\d{8}\/eu-central-003\/s3\//)
  })

  it('returns null on 404 and on network errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 404 }))
    expect(await getArchivedMedia('num', '42')).toBeNull()
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await getArchivedMedia('num', '42')).toBeNull()
  })

  it('archives from Meta when not yet stored', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = input instanceof Request ? input : new Request(input as string, init)
      if (req.url.includes('backblazeb2.com') && req.method === 'HEAD') return new Response(null, { status: 404 })
      if (req.url.includes('graph.facebook.com')) return Response.json({ url: 'https://lookaside.example/file', mime_type: 'audio/ogg' })
      if (req.url === 'https://lookaside.example/file') return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/ogg' } })
      if (req.method === 'PUT') return new Response(null, { status: 200 })
      throw new Error(`unexpected ${req.method} ${req.url}`)
    })
    expect(await archiveWhatsAppMedia({ whatsappNumberId: 'num', mediaId: '42', accessToken: 'tok' })).toBe(true)
    const putCall = fetchSpy.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(putCall?.[0]).toBe('https://s3.eu-central-003.backblazeb2.com/media/whatsapp/num/42')
    const init = putCall?.[1] as RequestInit
    const headers = new Headers(init.headers)
    expect(headers.get('content-type')).toBe('audio/ogg')
    expect(headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /)
    // A plain byte body (not a stream), so the upload has a Content-Length.
    expect(init.body).toBeInstanceOf(Uint8Array)
    expect(Array.from(init.body as Uint8Array)).toEqual([1, 2, 3])
  })

  it('skips the download when already archived', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }))
    expect(await archiveWhatsAppMedia({ whatsappNumberId: 'num', mediaId: '42', accessToken: 'tok' })).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('never throws when Meta has already deleted the file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = input instanceof Request ? input : new Request(input as string, init)
      if (req.method === 'HEAD') return new Response(null, { status: 404 })
      return Response.json({ error: { code: 100, error_subcode: 33, message: 'gone' } }, { status: 400 })
    })
    expect(await archiveWhatsAppMedia({ whatsappNumberId: 'num', mediaId: '42', accessToken: 'tok' })).toBe(false)
  })
})
