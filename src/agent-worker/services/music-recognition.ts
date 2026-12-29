import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'

import {
  createShazamSignature,
  SIGNATURE_SAMPLE_RATE,
} from './shazam-signature'
import { type MediaBuffer, runFfmpeg } from '@tg-bot/common'

/** Ends before the default tool timeout, so the model gets a clear result. */
const TOTAL_TIMEOUT_MS = 15_000
const FFMPEG_TIMEOUT_MS = 8_000
const REQUEST_TIMEOUT_MS = 4_000

const MAX_AUDIO_SECONDS = 180
const WINDOW_SAMPLES = 12 * SIGNATURE_SAMPLE_RATE
const MIN_SAMPLES = 3 * SIGNATURE_SAMPLE_RATE

/**
 * Clips often speed a track up, and Shazam tolerates only about 5%. The 4% step
 * puts two of these speeds in reach of any track sped up by at most 19%.
 * Keep five: a Lambda address gets HTTP 429 on the sixth request, paced or not.
 */
const SPEEDS = [1, 0.92, 0.88, 0.96, 0.84]
/** Shazam names some track for almost any music. Real matches barely drift. */
const EXACT_SKEW = 0.001
const SAME_SPEED = 0.005

const answerSchema = z.object({
  matches: z.array(
    z.object({ timeskew: z.number(), frequencyskew: z.number() }),
  ),
  track: z.object({ title: z.string(), subtitle: z.string() }).optional(),
})

export interface MusicMatch {
  track: string
  /** How fast the clip plays the track: 1.12 is 12% faster than the original. */
  speed: number
}

async function extractSamples(media: MediaBuffer): Promise<Int16Array> {
  // MP4 can keep its index at the end, so ffmpeg needs a seekable file.
  const directory = await mkdtemp(path.join(tmpdir(), 'music-'))
  try {
    const input = path.join(directory, 'input')
    await writeFile(input, media.buffer)
    const pcm = await runFfmpeg(
      [
        ...['-hide_banner', '-nostdin', '-loglevel', 'error'],
        ...['-i', input, '-map', '0:a:0', '-t', String(MAX_AUDIO_SECONDS)],
        ...['-ac', '1', '-ar', String(SIGNATURE_SAMPLE_RATE), '-f', 's16le'],
        'pipe:1',
      ],
      undefined,
      FFMPEG_TIMEOUT_MS,
    )
    // Copy, because a pooled buffer can start at an odd offset.
    return new Int16Array(new Uint8Array(pcm).buffer, 0, pcm.length >> 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** The middle of the clip, replayed at the given speed. */
function getWindow(samples: Int16Array, speed: number): Int16Array {
  const length = Math.min(WINDOW_SAMPLES, Math.floor(samples.length / speed))
  const start = (samples.length - length * speed) / 2
  return Int16Array.from({ length }, (_, i) => {
    const position = start + i * speed
    const index = Math.floor(position)
    const current = samples[index] ?? 0
    const next = samples[index + 1] ?? current
    return current + (next - current) * (position - index)
  })
}

/** Unofficial endpoint. It receives only the fingerprint, never the audio. */
async function askShazam(samples: Int16Array, signal: AbortSignal) {
  const uri = createShazamSignature(samples)
  if (!uri) return undefined
  const response = await fetch(
    `https://amp.shazam.com/discovery/v5/en-US/GB/iphone/-/tag/${randomUUID()}/${randomUUID()}?sync=true&webv3=true&sampling=true&connected=&shazamapiversion=v3&sharehub=true&video=v3`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ]),
      body: JSON.stringify({
        timezone: 'UTC',
        signature: {
          uri,
          samplems: Math.trunc((samples.length / SIGNATURE_SAMPLE_RATE) * 1000),
        },
        timestamp: Date.now(),
        context: {},
        geolocation: {},
      }),
    },
  )
  if (!response.ok) {
    throw new Error('Shazam request failed', { cause: response.status })
  }
  const { matches, track } = answerSchema.parse(await response.json())
  const [match] = matches
  return match && track
    ? { ...match, track: `${track.subtitle} — ${track.title}` }
    : undefined
}

/** Undefined means that no track matched reliably. */
export async function recognizeMusic(
  media: MediaBuffer,
): Promise<MusicMatch | undefined> {
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS)
  const samples = await extractSamples(media)
  if (samples.length < MIN_SAMPLES) return undefined

  const candidates: Array<{ track: string; original: number }> = []
  for (const speed of SPEEDS) {
    const answer = await askShazam(getWindow(samples, speed), signal)
    if (!answer) continue

    const { track, timeskew, frequencyskew } = answer
    const original = speed * (1 - timeskew)
    const exact =
      Math.abs(timeskew) < EXACT_SKEW && Math.abs(frequencyskew) < EXACT_SKEW
    // A wrong track does not imply the same original speed twice.
    const confirmed = candidates.some(
      (other) =>
        other.track === track &&
        Math.abs(other.original - original) < SAME_SPEED,
    )
    if (exact || confirmed) return { track, speed: 1 / original }
    candidates.push({ track, original })
  }
  return undefined
}
