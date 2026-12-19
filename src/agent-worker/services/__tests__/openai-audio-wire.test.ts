import { createOpenAI } from '@ai-sdk/openai'
import { mock, spyOn } from 'bun:test'

import * as context from '../../tools/context'
import { transcribeVoice } from '../voice-transcription'
import * as common from '@tg-bot/common'

afterEach(() => mock.restore())

test('sends Telegram voice as an OGG upload to the transcription endpoint', async () => {
  const audio = Buffer.from('OggS-test-audio')
  const fetchMock = mock(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url).endsWith('/audio/transcriptions')).toBe(true)
    const form = await new Request(url, init).formData()
    expect(form.get('model')).toBe('gpt-transcribe')
    const file = form.get('file') as File
    expect(file.name).toBe('audio.ogg')
    expect(file.type).toBe('audio/ogg')
    expect(Buffer.from(await file.arrayBuffer())).toEqual(audio)
    return Response.json({ text: ' decoded voice ' })
  })
  spyOn(common, 'getAiSdkOpenAiProvider').mockReturnValue(
    createOpenAI({
      apiKey: 'test-key',
      fetch: fetchMock as unknown as typeof fetch,
    }),
  )
  const track = spyOn(context, 'trackToolModelCall').mockImplementation(
    (_options, run) => run(),
  )
  await expect(transcribeVoice(audio, Date.now() + 5000)).resolves.toBe(
    'decoded voice',
  )
  expect(fetchMock).toHaveBeenCalledTimes(1)
  await expect(transcribeVoice(audio, Date.now() - 1)).resolves.toBeUndefined()
  expect(track).toHaveBeenCalledTimes(1)
})
