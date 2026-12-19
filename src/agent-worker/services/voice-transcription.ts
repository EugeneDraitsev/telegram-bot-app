import { transcribe } from 'ai'

import { trackToolModelCall } from '../tools/context'
import { getAiSdkOpenAiProvider, logger } from '@tg-bot/common'

const MODEL = 'gpt-transcribe'
const TIMEOUT_MS = 30_000

export async function transcribeVoice(
  audio: Buffer,
  deadline: number,
): Promise<string | undefined> {
  const timeoutMs = Math.min(TIMEOUT_MS, deadline - Date.now())
  if (timeoutMs <= 0) return undefined

  try {
    const { text } = await trackToolModelCall(
      { name: 'voice_transcription', model: `openai/${MODEL}` },
      () =>
        transcribe({
          model: getAiSdkOpenAiProvider().transcription(MODEL),
          audio,
          maxRetries: 0,
          abortSignal: AbortSignal.timeout(timeoutMs),
        }),
    )
    return text.trim() || undefined
  } catch (error) {
    logger.warn({ error }, 'voice.transcription_failed')
    return undefined
  }
}
