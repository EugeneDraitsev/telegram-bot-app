import {
  extractLyriaInteractionOutput,
  extractOmniInteractionVideo,
} from './google-interactions.adapter'
import {
  extractTelegramVideoFrames,
  getErrorMessage,
  getGoogleApiKey,
  logger,
  type MediaBuffer,
  TRIMMED_VIDEO_MAX_BYTES,
  trimTelegramVideo,
  VIDEO_TRIM_TIMEOUT_MS,
} from '@tg-bot/common'

const OMNI_REQUEST_TIMEOUT_MS = 160_000
const LYRIA_REQUEST_TIMEOUT_MS = 300_000
const TOOL_SLACK_MS = 10_000
const GOOGLE_INTERACTIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/interactions'
// Inline media is base64-encoded in JSON (~4/3 expansion). Keep raw inputs at
// 14 MiB so the encoded media plus request metadata stays below 20 MB.
const MAX_INLINE_MEDIA_RAW_BYTES = 14 * 1024 * 1024
const MAX_OMNI_MEDIA_ITEMS = 3
const MAX_LYRIA_IMAGES = 10

export const LYRIA_TOOL_TIMEOUT_MS = LYRIA_REQUEST_TIMEOUT_MS + TOOL_SLACK_MS
// Omni can spend its whole budget generating after a long input was trimmed.
export const OMNI_VIDEO_TOOL_TIMEOUT_MS =
  OMNI_REQUEST_TIMEOUT_MS + TOOL_SLACK_MS + VIDEO_TRIM_TIMEOUT_MS

export const OMNI_VIDEO_MODEL = 'gemini-omni-1.2-flash'
export const LYRIA_MODEL = 'lyria-4'
// Lyria 4 doesn't accept images. 3.5 also covers a project missing Lyria 4.
export const LYRIA_FALLBACK_MODEL = 'lyria-3.5'

// 360p keeps generation fast and costs a third of 720p.
const OMNI_VIDEO_RESOLUTION = '360p'
export const MIN_OMNI_VIDEO_SECONDS = 3
export const MAX_OMNI_VIDEO_SECONDS = 15
const MAX_OMNI_FRAME_VIDEO_SECONDS = 10
// Keep uploaded videos within the editing limit and the inline input budget.
const MAX_OMNI_INPUT_VIDEO_SECONDS = 15
// Omni documents jpeg and png image inputs; animation must arrive as video.
const UNSUPPORTED_OMNI_MIME_TYPES = new Set(['image/gif'])

export type OmniAspectRatio = '9:16' | '16:9'
export type LyriaModel = typeof LYRIA_MODEL | typeof LYRIA_FALLBACK_MODEL

interface GeneratedMedia {
  buffer: Buffer
  mimeType: string
}

interface GeneratedOmniVideo extends GeneratedMedia {
  /** Set when the source video was refused and its stills were used instead. */
  fromFrames?: boolean
}

class OmniVideoInputRefusedError extends Error {
  constructor(cause: unknown) {
    super(
      `Google refused the uploaded video input: ${getErrorMessage(cause)}`,
      { cause },
    )
    this.name = 'OmniVideoInputRefusedError'
  }
}

class GoogleMediaInteractionError extends Error {
  constructor(
    readonly status: number,
    readonly providerCode: string | undefined,
    readonly reason: string,
  ) {
    super(
      `Google media generation failed (HTTP ${status}${providerCode ? `, ${providerCode}` : ''}): ${reason}`,
    )
    this.name = 'GoogleMediaInteractionError'
  }
}

/** Interactions errors arrive as `{ error: { message, code: 'not_found' } }`. */
function createInteractionError(
  status: number,
  body: unknown,
  statusText: string,
): GoogleMediaInteractionError {
  const details = (body as { error?: Record<string, unknown> } | null)?.error
  // Return the provider's reason to the tool loop, without raw response bodies.
  return new GoogleMediaInteractionError(
    status,
    typeof details?.code === 'string' ? details.code.slice(0, 80) : undefined,
    typeof details?.message === 'string'
      ? details.message.slice(0, 1000)
      : statusText || 'Request rejected',
  )
}

interface GeneratedMusic extends GeneratedMedia {
  text?: string
}

/** A Lyria id Google documents but has not enabled on this project yet. */
export class LyriaModelUnavailableError extends Error {
  constructor(cause: unknown) {
    super('Lyria model is not available on this project', { cause })
    this.name = 'LyriaModelUnavailableError'
  }
}

/** Google can refuse the input immediately or block the generated track. */
export class LyriaPromptRefusedError extends Error {
  constructor(readonly reason: string) {
    super(`Google refused the music prompt: ${reason}`)
    this.name = 'LyriaPromptRefusedError'
  }
}

const LYRIA_CONTENT_REFUSAL_CODES = new Set([
  'prohibited_content',
  'content_blocked',
  'recitation',
  'safety',
  'blocklist',
])

function prepareInlineMedia(
  media: MediaBuffer[] | undefined,
  explicit: boolean,
  maxItems: number,
  supports: (item: MediaBuffer) => boolean,
  modelLabel: string,
  getInlineBytes: (item: MediaBuffer) => number = (item) =>
    item.buffer.byteLength,
): MediaBuffer[] {
  const selected = media ?? []
  const unsupported = selected.find((item) => !supports(item))
  if (explicit && unsupported) {
    throw new Error(
      `${modelLabel} does not support selected ${unsupported.mediaType} media`,
    )
  }
  const supported = selected.filter(supports)

  if (explicit && supported.length > maxItems) {
    throw new Error(
      `${modelLabel} accepts at most ${maxItems} selected media items`,
    )
  }

  const totalBytes = supported.reduce(
    (total, item) => total + getInlineBytes(item),
    0,
  )
  if (explicit && totalBytes > MAX_INLINE_MEDIA_RAW_BYTES) {
    throw new Error(
      `${modelLabel} selected media exceeds the 14 MiB raw inline limit`,
    )
  }

  if (explicit) return supported

  const bounded: MediaBuffer[] = []
  let boundedBytes = 0
  for (let index = supported.length - 1; index >= 0; index -= 1) {
    if (bounded.length >= maxItems) break
    const item = supported[index]
    if (!item) continue
    const itemBytes = getInlineBytes(item)
    if (boundedBytes + itemBytes > MAX_INLINE_MEDIA_RAW_BYTES) {
      continue
    }

    bounded.unshift(item)
    boundedBytes += itemBytes
  }
  return bounded
}

export function prepareLyriaMedia(
  media: MediaBuffer[] | undefined,
  explicit: boolean,
): MediaBuffer[] {
  return prepareInlineMedia(
    media,
    explicit,
    MAX_LYRIA_IMAGES,
    (item) => item.mediaType === 'image',
    'Lyria',
  )
}

/** A Telegram video Omni cannot use as is, but the trimmer can cut down. */
function isTrimmableVideo(item: MediaBuffer): boolean {
  return (
    item.mediaType === 'video' &&
    Boolean(item.fileId) &&
    item.durationSeconds != null &&
    item.durationSeconds > MAX_OMNI_INPUT_VIDEO_SECONDS
  )
}

/**
 * What the item will really cost inline. A video still awaiting its trim is
 * charged the trimmer's output ceiling rather than its current size, so a long
 * high-bitrate clip is not dropped for a weight it is about to lose.
 */
function getOmniInlineBytes(item: MediaBuffer): number {
  return isTrimmableVideo(item)
    ? TRIMMED_VIDEO_MAX_BYTES
    : item.buffer.byteLength
}

/**
 * Omni Flash accepts images (single frame, first+last frame, subject
 * references) and at most one video to edit or extend. Media the model cannot
 * use is rejected here, before the caller pays for a generation. An over-long
 * video survives when Telegram can serve it again, because `shortenOmniVideos`
 * cuts it down once the generation is committed to.
 */
export function prepareOmniMedia(
  media: MediaBuffer[] | undefined,
  explicit: boolean,
): MediaBuffer[] {
  const prepared = prepareInlineMedia(
    media,
    explicit,
    MAX_OMNI_MEDIA_ITEMS,
    (item) => item.mediaType !== 'audio',
    'Gemini Omni Flash',
    getOmniInlineBytes,
  )

  const unsupported = prepared.find((item) =>
    UNSUPPORTED_OMNI_MIME_TYPES.has(item.mimeType),
  )
  if (unsupported) {
    throw new Error(
      `Gemini Omni Flash does not accept ${unsupported.mimeType} media; an animation has to arrive as a video`,
    )
  }

  const videos = prepared.filter((item) => item.mediaType === 'video')
  const tooLong = videos.find(
    (item) =>
      item.durationSeconds != null &&
      item.durationSeconds > MAX_OMNI_INPUT_VIDEO_SECONDS &&
      !item.fileId,
  )
  if (tooLong) {
    throw new Error(
      `Gemini Omni Flash can only edit or extend videos up to ${MAX_OMNI_INPUT_VIDEO_SECONDS} seconds; the selected video is ${tooLong.durationSeconds} seconds`,
    )
  }

  if (videos.length <= 1) return prepared
  if (explicit) {
    throw new Error('Gemini Omni Flash accepts at most one selected video')
  }

  const newestVideo = videos.at(-1)
  return prepared.filter(
    (item) => item.mediaType !== 'video' || item === newestVideo,
  )
}

async function shortenVideo(
  item: MediaBuffer,
  aspectRatio: OmniAspectRatio,
): Promise<MediaBuffer> {
  const { fileId } = item
  if (!fileId || !isTrimmableVideo(item)) {
    return item
  }

  try {
    const buffer = await trimTelegramVideo({
      fileId,
      maxDurationSeconds: MAX_OMNI_INPUT_VIDEO_SECONDS,
      aspectRatio,
    })

    return {
      ...item,
      buffer,
      mimeType: 'video/mp4',
      durationSeconds: MAX_OMNI_INPUT_VIDEO_SECONDS,
      // The clip was re-framed, so the dimensions Telegram reported are gone.
      width: undefined,
      height: undefined,
    }
  } catch (error) {
    logger.error(
      { error: getErrorMessage(error), fileId },
      'google_media.video_trim_failed',
    )
    throw new Error(
      `Could not shorten the selected video to ${MAX_OMNI_INPUT_VIDEO_SECONDS} seconds`,
      { cause: error },
    )
  }
}

/**
 * Cut every over-long Telegram video or video note down to the few seconds Omni
 * can edit or extend, using the ffmpeg lambda, and centre-crop it to the frame
 * Omni is being asked to produce. Omni only outputs 9:16 or 16:9, so a square
 * video note would otherwise be re-framed by the model itself, which loses the
 * original composition on an edit or an extension. Runs after
 * `prepareOmniMedia` accepted the selection, so only media that is about to
 * reach the model is re-encoded.
 */
export function shortenOmniVideos(
  media: MediaBuffer[],
  aspectRatio: OmniAspectRatio,
): Promise<MediaBuffer[]> {
  return Promise.all(media.map((item) => shortenVideo(item, aspectRatio)))
}

function mediaInput(prompt: string, media: MediaBuffer[]) {
  return [
    ...media.map((item) => ({
      type: item.mediaType,
      mime_type: item.mimeType,
      data: item.buffer.toString('base64'),
    })),
    { type: 'text', text: prompt.trim() },
  ]
}

async function postGoogleInteraction(
  body: Record<string, unknown>,
  timeoutMs: number,
  explain: (error: unknown) => Error | undefined,
  revision?: string,
): Promise<unknown> {
  try {
    const response = await fetch(GOOGLE_INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': getGoogleApiKey(),
        ...(revision && { 'Api-Revision': revision }),
      },
      body: JSON.stringify({ ...body, store: false }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const details = await response.json().catch(() => null)
      throw createInteractionError(
        response.status,
        details,
        response.statusText,
      )
    }

    return await response.json()
  } catch (error) {
    logger.error(
      { model: body.model, error: getErrorMessage(error) },
      'google_media.interaction_failed',
    )
    // The tool loop lets the model explain provider refusals in the user's language.
    throw (
      explain(error) ??
      (error instanceof GoogleMediaInteractionError
        ? error
        : new Error('Google media generation failed', { cause: error }))
    )
  }
}

/**
 * Older video-input refusals also occurred for neutral test clips. Keep the
 * still-frame fallback for those, but propagate explicit content moderation
 * refusals so the model can explain them without silently changing the input.
 */
function explainOmniFailure(
  error: unknown,
  hasVideoInput: boolean,
): Error | undefined {
  const message = getErrorMessage(error)
  if (
    error instanceof GoogleMediaInteractionError &&
    error.providerCode === 'content_blocked'
  ) {
    return error
  }
  if (!hasVideoInput || !message.includes('Input blocked')) return undefined

  return new OmniVideoInputRefusedError(error)
}

/**
 * Omni video generation, editing and extension all use the same Interactions
 * call: media inputs plus a prompt, with the video output format requested
 * through `response_format`. The AI SDK does not expose video response formats
 * yet, so the request is sent directly.
 */
interface OmniVideoRequest {
  prompt: string
  aspectRatio: OmniAspectRatio
  durationSeconds: number
  media?: MediaBuffer[]
}

async function requestOmniVideo(
  options: OmniVideoRequest,
  media: MediaBuffer[],
): Promise<GeneratedMedia> {
  const hasVideoInput = media.some((item) => item.mediaType === 'video')
  // Omni can read two images as a first and last frame, and it rejects that
  // interpolation above 10 seconds.
  const isFramePair =
    media.filter((item) => item.mediaType === 'image').length === 2
  const durationSeconds = isFramePair
    ? Math.min(options.durationSeconds, MAX_OMNI_FRAME_VIDEO_SECONDS)
    : options.durationSeconds
  const body = await postGoogleInteraction(
    {
      model: OMNI_VIDEO_MODEL,
      input: mediaInput(options.prompt, media),
      response_format: {
        type: 'video',
        aspect_ratio: options.aspectRatio,
        resolution: OMNI_VIDEO_RESOLUTION,
        duration: `${durationSeconds}s`,
      },
    },
    OMNI_REQUEST_TIMEOUT_MS,
    (error) => explainOmniFailure(error, hasVideoInput),
  )

  const video = extractOmniInteractionVideo(body)
  if (!video) throw new Error('Gemini Omni Flash returned no video output')

  return video
}

/**
 * Ask Omni to work on the video itself first, so the day the account gains
 * video input nothing has to change. When it is refused, rebuild the request
 * from the clip's first and last still: both ends let Omni interpolate the
 * motion the clip really had, and image input is accepted.
 */
export async function generateOmniVideo(
  options: OmniVideoRequest,
): Promise<GeneratedOmniVideo> {
  const media = options.media ?? []

  try {
    return await requestOmniVideo(options, media)
  } catch (error) {
    const source = media.find((item) => item.mediaType === 'video')
    if (!(error instanceof OmniVideoInputRefusedError) || !source?.fileId) {
      throw error
    }

    const frames = await extractTelegramVideoFrames({
      fileId: source.fileId,
      maxDurationSeconds: MAX_OMNI_INPUT_VIDEO_SECONDS,
      aspectRatio: options.aspectRatio,
    })
    const stills: MediaBuffer[] = frames.map((buffer) => ({
      buffer,
      mimeType: 'image/jpeg',
      mediaType: 'image',
    }))
    const alsoSelected = media.filter((item) => item.mediaType === 'image')
    const result = await requestOmniVideo(
      {
        ...options,
        durationSeconds: Math.min(
          options.durationSeconds,
          MAX_OMNI_FRAME_VIDEO_SECONDS,
        ),
      },
      [...stills, ...alsoSelected].slice(0, MAX_OMNI_MEDIA_ITEMS),
    )

    return { ...result, fromFrames: true }
  }
}

function explainLyriaFailure(error: unknown): Error | undefined {
  if (!(error instanceof GoogleMediaInteractionError)) return undefined
  if (
    error.providerCode &&
    LYRIA_CONTENT_REFUSAL_CODES.has(error.providerCode)
  ) {
    return new LyriaPromptRefusedError(error.reason)
  }
  // Only a missing model warrants a second generation on a different model.
  return error.status === 404 && /\bmodel\b/i.test(error.reason)
    ? new LyriaModelUnavailableError(error)
    : undefined
}

/** Keep the same slack before the tool deadline across both attempts. */
export function getLyriaRetryTimeoutMs(elapsedMs: number): number {
  return LYRIA_REQUEST_TIMEOUT_MS - Math.max(0, elapsedMs)
}

export async function generateLyriaMusic(options: {
  prompt: string
  model: LyriaModel
  media?: MediaBuffer[]
  timeoutMs?: number
}): Promise<GeneratedMusic> {
  const body = await postGoogleInteraction(
    {
      model: options.model,
      input: options.media?.length
        ? mediaInput(options.prompt, options.media)
        : options.prompt.trim(),
    },
    options.timeoutMs ?? LYRIA_REQUEST_TIMEOUT_MS,
    explainLyriaFailure,
    '2026-05-20',
  )
  const output = extractLyriaInteractionOutput(body)
  if (!output) throw new Error('Lyria returned no audio output')

  return output
}
