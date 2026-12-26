import { mock, spyOn } from 'bun:test'
import { existsSync } from 'node:fs'

import { recognizeMusic } from '../music-recognition'
import { createShazamSignature } from '../shazam-signature'
import * as common from '@tg-bot/common'

const video = {
  buffer: Buffer.from('video bytes'),
  mediaType: 'video' as const,
  mimeType: 'video/mp4',
}

/** Notes that change every half second, like the reference chord probe. */
const music = Int16Array.from({ length: 4 * 16_000 }, (_, i) => {
  const note = 400 + 170 * (Math.floor(i / 8_000) % 5)
  const decay = Math.exp((-6 * (i % 8_000)) / 16_000)
  return [1, 2, 3, 5].reduce(
    (sum, k) =>
      sum + 6_000 * decay * Math.sin((2 * Math.PI * note * k * i) / 16_000),
    0,
  )
})

const answer = (title: string, timeskew = 0, frequencyskew = timeskew) =>
  Response.json({
    matches: [{ id: '1', timeskew, frequencyskew }],
    track: { title, subtitle: 'Artist' },
  })

const mockSamples = (samples: Int16Array) =>
  spyOn(common, 'runFfmpeg').mockResolvedValue(
    Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
  )

afterEach(() => mock.restore())

test('builds the signature layout Shazam expects', () => {
  const uri = createShazamSignature(music) ?? ''
  expect(uri).toStartWith('data:audio/vnd.shazam.sig;base64,')
  const bytes = Buffer.from(uri.split(',')[1], 'base64')
  expect(bytes.readUInt32LE(0)).toBe(0xcafe2580)
  expect(bytes.readUInt32LE(4)).toBe(Bun.hash.crc32(bytes.subarray(8)))
  expect(bytes.readUInt32LE(8)).toBe(bytes.length - 48)
  expect(bytes.readUInt32LE(28)).toBe(3 << 27)
  expect(bytes.readUInt32LE(40)).toBe(music.length + 3_840)
  expect(bytes.readUInt32LE(52)).toBe(bytes.length - 48)

  // The first peak of the 520-1450 Hz band is the 800 Hz second harmonic.
  let offset = 56
  while (bytes.readUInt32LE(offset) !== 0x60030041) {
    const size = bytes.readUInt32LE(offset + 4)
    offset += 8 + size + ((4 - (size % 4)) % 4)
  }
  const hz = (bytes.readUInt16LE(offset + 11) * 125) / 1024
  expect(hz).toBeCloseTo(800, -1)
  expect(createShazamSignature(new Int16Array(64_000))).toBeUndefined()
})

test('accepts a match without drift after one request and sends no audio', async () => {
  const ffmpeg = mockSamples(music)
  const calls = spyOn(globalThis, 'fetch').mockResolvedValueOnce(answer('Song'))
  await expect(recognizeMusic(video)).resolves.toEqual({
    track: 'Artist — Song',
    speed: 1,
  })
  expect(calls).toHaveBeenCalledTimes(1)
  const [url, init] = calls.mock.calls[0]
  expect(String(url)).toStartWith('https://amp.shazam.com/discovery/v5/')
  expect(init?.signal).toBeInstanceOf(AbortSignal)
  expect(JSON.parse(String(init?.body))).toMatchObject({
    signature: { samplems: 4_000, uri: expect.stringContaining('shazam.sig') },
    geolocation: {},
  })
  const args = ffmpeg.mock.calls[0][0]
  expect(existsSync(args[args.indexOf('-i') + 1])).toBe(false)
})

// The answers Shazam gave for a clip that plays the track 12% faster.
test('finds a sped-up track once two speeds agree on the original', async () => {
  mockSamples(music)
  const calls = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(answer('In Yer Memory', -0.00171, 0.00821))
    .mockResolvedValueOnce(answer('Pump Up the Jam', 0.02929, 0.02578))
    .mockResolvedValueOnce(answer('Pump Up the Jam', -0.01531, -0.01875))
  const match = await recognizeMusic(video)
  expect(match?.track).toBe('Artist — Pump Up the Jam')
  expect(match?.speed).toBeCloseTo(1.12, 2)
  expect(calls).toHaveBeenCalledTimes(3)
})

test('rejects drifting guesses and stays within five requests', async () => {
  mockSamples(music)
  const calls = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(answer('A', -0.0102, -0.0127))
    .mockResolvedValueOnce(Response.json({ matches: [] }))
    // The same track again, but with another original speed.
    .mockResolvedValueOnce(answer('A', 0.0195, 0.0194))
    .mockResolvedValueOnce(answer('B', 0.0108, 0.0097))
    .mockResolvedValueOnce(answer('C', -0.0324, -0.0023))
  await expect(recognizeMusic(video)).resolves.toBeUndefined()
  expect(calls).toHaveBeenCalledTimes(5)
})

test('stops at the rate limit and skips clips that are too short', async () => {
  const calls = spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(null, { status: 429 }),
  )
  const ffmpeg = mockSamples(music)
  await expect(recognizeMusic(video)).rejects.toThrow('Shazam request failed')
  ffmpeg.mockRestore()
  mockSamples(music.subarray(0, 2 * 16_000))
  await expect(recognizeMusic(video)).resolves.toBeUndefined()
  expect(calls).toHaveBeenCalledTimes(1)
})
