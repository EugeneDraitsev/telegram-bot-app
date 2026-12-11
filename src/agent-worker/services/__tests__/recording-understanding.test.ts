import { createOpenAI } from '@ai-sdk/openai'
import type { Message } from 'grammy/types'

import * as common from '@tg-bot/common'
import { RECORDING_ROLE } from '../../agent/models'
import { runWithToolContext } from '../../tools/context'
import { inspectRecording } from '../recording-understanding'
import * as voice from '../voice-transcription'

const originalApiKey = process.env.OPENAI_API_KEY
const message = { chat: { id: 123 }, from: { id: 7 }, message_id: 1 } as Message
const video = {
  buffer: Buffer.from('video bytes'),
  mediaType: 'video' as const,
  mimeType: 'video/mp4',
  fileId: 'private-telegram-id',
}
const audio = {
  buffer: Buffer.from('OggS'),
  mediaType: 'audio' as const,
  mimeType: 'audio/ogg; codecs=opus',
}
const inspect = (media: common.MediaBuffer, deadline = Date.now() + 10_000) =>
  runWithToolContext(message, [media], () =>
    inspectRecording(media, 'when?', deadline),
  )

const answer = (videoRead = false) =>
  Response.json({
    status: 'completed',
    output: [
      { type: 'reasoning' },
      ...(videoRead ? [{ type: 'video_read_call', status: 'completed' }] : []),
      {
        type: 'message',
        content: [{ type: 'output_text', text: ' At 0:05. ' }],
      },
    ],
  })

beforeEach(() => {
  process.env.OPENAI_API_KEY = 'test-key'
  jest.spyOn(common, 'recordMetric').mockResolvedValue(undefined)
  jest.spyOn(common, 'getAiSdkOpenAiProvider').mockReturnValue(
    createOpenAI({
      apiKey: 'test-key',
      fetch: ((url, init) => fetch(url, init)) as typeof fetch,
    }),
  )
})

afterEach(() => {
  jest.restoreAllMocks()
  if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY
  else process.env.OPENAI_API_KEY = originalApiKey
})

test('uploads once, enables hosted video reads and deletes the temporary file', async () => {
  const calls = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 'file-123' }))
    .mockResolvedValueOnce(answer(true))
    .mockResolvedValueOnce(Response.json({ id: 'file-123', deleted: true }))
  await expect(inspect(video)).resolves.toBe('At 0:05.')
  expect(calls).toHaveBeenCalledTimes(3)
  const [[uploadUrl, upload], [url, read], [deleteUrl, cleanup]] =
    calls.mock.calls
  expect(String(uploadUrl)).toBe('https://api.openai.com/v1/files')
  const form = await new Request(uploadUrl, upload).formData()
  expect(form.get('purpose')).toBe('user_data')
  expect(form.get('expires_after[seconds]')).toBe('3600')
  const file = form.get('file') as File
  expect(file.name).toBe('clip.mp4')
  expect(file.type).toBe(video.mimeType)
  expect(Buffer.from(await file.arrayBuffer())).toEqual(video.buffer)
  expect(String(url)).toBe('https://api.openai.com/v1/responses')
  expect(String(read?.body)).not.toContain(video.fileId)
  expect(JSON.parse(String(read?.body))).toMatchObject({
    model: RECORDING_ROLE.primary.config.model,
    store: false,
    safety_identifier: common.getMessageSafetyIdentifier(message),
    tools: [{ type: 'video_read', execution: 'server' }],
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_video_reference',
            execution: 'server',
            file_id: 'file-123',
          },
          { type: 'input_text', text: expect.stringContaining('when?') },
        ],
      },
    ],
  })
  expect(read?.signal).toBeInstanceOf(AbortSignal)
  expect(String(deleteUrl)).toBe('https://api.openai.com/v1/files/file-123')
  expect(cleanup?.method).toBe('DELETE')
  expect(cleanup?.signal).not.toBe(read?.signal)
})

test('ignores a description without a completed video read', async () => {
  const calls = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 'file-123' }))
    .mockResolvedValueOnce(answer())
    .mockResolvedValueOnce(Response.json({ id: 'file-123', deleted: true }))
  await expect(inspect(video)).resolves.toBeUndefined()
  expect(calls.mock.calls[2][1]?.method).toBe('DELETE')
})

test('a cleanup error does not discard the video analysis', async () => {
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 'file-123' }))
    .mockResolvedValueOnce(answer(true))
    .mockRejectedValueOnce(new Error('cleanup timeout'))
  const warn = jest.spyOn(common.logger, 'warn').mockImplementation(() => {})
  await expect(inspect(video)).resolves.toBe('At 0:05.')
  expect(warn).toHaveBeenCalledWith('recording.cleanup_failed')
})

test('cleans up after a failed read and skips expired requests', async () => {
  const calls = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ id: 'file-123' }))
    .mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ id: 'file-123', deleted: true }))
  await expect(inspect(video)).resolves.toBeUndefined()
  expect(calls.mock.calls[2][1]?.method).toBe('DELETE')
  await expect(inspect(video, Date.now() - 1)).resolves.toBeUndefined()
  expect(calls).toHaveBeenCalledTimes(3)
})

test('sends OGG directly as input_audio and falls back to transcription on failure', async () => {
  const transcribe = jest
    .spyOn(voice, 'transcribeVoice')
    .mockResolvedValue('fallback')
  const calls = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(answer())
    .mockResolvedValueOnce(new Response(null, { status: 400 }))
  await expect(inspect(audio)).resolves.toBe('At 0:05.')
  expect(transcribe).not.toHaveBeenCalled()
  const body = JSON.parse(String(calls.mock.calls[0][1]?.body))
  expect(body.input[0].content[0]).toEqual({
    type: 'input_audio',
    audio_url: `data:audio/ogg;base64,${audio.buffer.toString('base64')}`,
  })
  expect(body.tools).toBeUndefined()
  await expect(inspect(audio)).resolves.toBe('fallback')
  expect(transcribe).toHaveBeenCalledTimes(1)
  expect(calls).toHaveBeenCalledTimes(2)
})
