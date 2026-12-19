import { mock, spyOn } from 'bun:test'

import type { TelegramApi } from '../../types'
import * as common from '@tg-bot/common'

type TestTelegramApi = TelegramApi & {
  sendMessage: ReturnType<typeof mock>
  sendPhoto: ReturnType<typeof mock>
  sendAudio: ReturnType<typeof mock>
  sendDocument: ReturnType<typeof mock>
  sendVoice: ReturnType<typeof mock>
  sendVideo: ReturnType<typeof mock>
  sendAnimation: ReturnType<typeof mock>
  sendSticker: ReturnType<typeof mock>
  sendDice: ReturnType<typeof mock>
  sendChatAction: ReturnType<typeof mock>
  sendRichMessage: ReturnType<typeof mock>
  sendRichMessageDraft: ReturnType<typeof mock>
}

const mockSendRichMessageWithFallback = spyOn(
  common,
  'sendRichMessageWithFallback',
)
const mockLogger = {
  info: spyOn(common.logger, 'info').mockImplementation(() => {}),
  warn: spyOn(common.logger, 'warn').mockImplementation(() => {}),
  error: spyOn(common.logger, 'error').mockImplementation(() => {}),
}

afterAll(() => {
  mockSendRichMessageWithFallback.mockRestore()
  for (const mock of Object.values(mockLogger)) mock.mockRestore()
})

import { sendResponses } from '../delivery'

function createApi(): TestTelegramApi {
  return {
    getChatMember: mock(),
    getFile: mock(),
    sendMessage: mock().mockResolvedValue({ message_id: 1 }),
    sendRichMessage: mock().mockResolvedValue({ message_id: 8 }),
    sendRichMessageDraft: mock().mockResolvedValue(true),
    sendPhoto: mock().mockResolvedValue({ message_id: 2 }),
    sendAudio: mock().mockResolvedValue({ message_id: 9 }),
    sendDocument: mock().mockResolvedValue({ message_id: 10 }),
    sendVoice: mock().mockResolvedValue({ message_id: 3 }),
    sendVideo: mock().mockResolvedValue({ message_id: 4 }),
    sendAnimation: mock().mockResolvedValue({ message_id: 5 }),
    sendSticker: mock().mockResolvedValue({ message_id: 6 }),
    sendDice: mock().mockResolvedValue({ message_id: 7 }),
    sendChatAction: mock(),
  }
}

function createMissingReplyError() {
  return Object.assign(new Error('missing reply'), {
    error_code: 400,
    description: 'Bad Request: message to be replied not found',
  })
}

describe('sendResponses', () => {
  test('reports an acknowledged media send before a later delivery fails', async () => {
    const api = createApi()
    const onDelivered = mock()
    api.sendVoice.mockRejectedValue(new Error('voice unavailable'))
    await expect(
      sendResponses({
        api,
        chatId: 123,
        onDelivered,
        responses: [
          { type: 'image', buffer: Buffer.from('image') },
          { type: 'voice', buffer: Buffer.from('voice') },
        ],
      }),
    ).rejects.toThrow('voice unavailable')
    expect(onDelivered).toHaveBeenCalledTimes(1)
    expect(api.sendPhoto).toHaveBeenCalledTimes(1)
  })

  test('does not resend acknowledged media when a later reply target disappears', async () => {
    const api = createApi()
    api.sendVoice.mockRejectedValue(createMissingReplyError())
    await expect(
      sendResponses({
        api,
        chatId: 123,
        replyToMessageId: 10,
        responses: [
          { type: 'image', buffer: Buffer.from('image') },
          { type: 'voice', buffer: Buffer.from('voice') },
        ],
      }),
    ).rejects.toThrow('missing reply')
    expect(api.sendPhoto).toHaveBeenCalledTimes(1)
  })

  test('does not report delivery when all attempts fail', async () => {
    const api = createApi()
    const onDelivered = mock()
    api.sendRichMessage.mockRejectedValue(new Error('unavailable'))
    api.sendMessage.mockRejectedValue(new Error('unavailable'))
    await expect(
      sendResponses({
        api,
        chatId: 123,
        onDelivered,
        responses: [{ type: 'text', text: 'hello' }],
      }),
    ).rejects.toThrow('unavailable')
    expect(onDelivered).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    mockLogger.info.mockClear()
    mockLogger.warn.mockClear()
    mockLogger.error.mockClear()
    mockSendRichMessageWithFallback.mockClear()
  })

  test('uses rich delivery for text-only responses', async () => {
    const api = createApi()
    api.sendRichMessage.mockResolvedValueOnce({ message_id: 9 })

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [{ type: 'text', text: '# hello\n\n| A | B |' }],
    })

    expect(api.sendRichMessage).toHaveBeenCalledTimes(1)
    expect(api.sendRichMessage).toHaveBeenCalledWith(
      123,
      { markdown: '# hello\n\n| A | B |' },
      { reply_parameters: { message_id: 456 } },
      undefined,
    )
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  test('splits long text into chained messages instead of truncating it', async () => {
    const api = createApi()
    api.sendRichMessage
      .mockResolvedValueOnce({ message_id: 11 })
      .mockResolvedValueOnce({ message_id: 12 })
      .mockResolvedValueOnce({ message_id: 13 })
    const paragraph = 'word '.repeat(300).trim()
    const text = Array.from({ length: 6 }, () => paragraph).join('\n\n')

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [{ type: 'text', text }],
    })

    const calls = api.sendRichMessage.mock.calls
    expect(calls).toHaveLength(3)
    expect(calls.map((call) => call[1].markdown).join('\n\n')).toBe(text)
    expect(calls.every((call) => call[1].markdown.length <= 4096)).toBe(true)
    expect(calls.map((call) => call[2])).toEqual([
      { reply_parameters: { message_id: 456 } },
      { reply_parameters: { message_id: 11 } },
      { reply_parameters: { message_id: 12 } },
    ])
  })

  test('keeps text within the Telegram limit in one message', async () => {
    const api = createApi()
    const text = 'word '.repeat(800).trim()

    await sendResponses({
      api,
      chatId: 123,
      responses: [{ type: 'text', text }],
    })

    expect(api.sendRichMessage).toHaveBeenCalledTimes(1)
    expect(api.sendRichMessage.mock.calls[0]?.[1].markdown).toBe(text)
  })

  test('keeps code indentation and emoji intact across split points', async () => {
    const api = createApi()
    const code = Array.from({ length: 400 }, (_, i) => `    line ${i}`).join(
      '\n',
    )
    const emoji = `${'a'.repeat(3499)}😀${'b'.repeat(1000)}`

    await sendResponses({
      api,
      chatId: 123,
      responses: [{ type: 'text', text: code }],
    })
    await sendResponses({
      api,
      chatId: 123,
      responses: [{ type: 'text', text: emoji }],
    })

    const parts = api.sendRichMessage.mock.calls.map((call) => call[1].markdown)
    expect(parts).toHaveLength(4)
    expect(parts[1]).toMatch(/^ {4}line \d+\n/)
    expect(`${parts[0]}\n${parts[1]}`).toBe(code.trim())
    expect(parts[2]).toBe('a'.repeat(3499))
    expect(parts[3]).toBe(`😀${'b'.repeat(1000)}`)
  })

  test('sends bullet lines as a Markdown list instead of one rich paragraph', async () => {
    const api = createApi()
    await sendResponses({
      api,
      chatId: 123,
      responses: [
        { type: 'text', text: '**Вывод**\n\n• Первый пункт\n• Второй пункт' },
      ],
    })
    expect(api.sendRichMessage).toHaveBeenCalledWith(
      123,
      { markdown: '**Вывод**\n\n- Первый пункт\n- Второй пункт' },
      {},
      undefined,
    )
  })

  test('sends rich responses directly with plain text fallback', async () => {
    const api = createApi()
    api.sendRichMessage.mockResolvedValueOnce({ message_id: 10 })

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'rich',
          richMessage: {
            html: '<tg-math-block>x^2</tg-math-block>',
            skip_entity_detection: true,
          },
          fallbackText: 'x^2',
        },
      ],
    })

    expect(mockSendRichMessageWithFallback).toHaveBeenCalledWith({
      api,
      chatId: 123,
      richMessage: {
        html: '<tg-math-block>x^2</tg-math-block>',
        skip_entity_detection: true,
      },
      fallbackText: 'x^2',
      richOptions: { reply_parameters: { message_id: 456 } },
      fallbackOptions: { reply_parameters: { message_id: 456 } },
    })
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  test('sends voice with text as a single captioned message', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        { type: 'text', text: 'hello there' },
        { type: 'voice', buffer: Buffer.from('voice') },
      ],
    })

    expect(api.sendVoice).toHaveBeenCalledTimes(1)
    expect(api.sendVoice).toHaveBeenCalledWith(
      123,
      expect.anything(),
      expect.objectContaining({
        caption: 'hello there\n',
        parse_mode: 'MarkdownV2',
        reply_parameters: { message_id: 456 },
      }),
    )
    expect(api.sendRichMessage).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(api.sendPhoto).not.toHaveBeenCalled()
  })

  test('uploads generated video buffers through Telegram', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'video',
          buffer: Buffer.from('video'),
          mimeType: 'video/webm',
          fileName: 'omni.mp4',
          caption: 'Omni with audio',
        },
        { type: 'text', text: 'Generic generation status' },
      ],
    })

    expect(api.sendVideo).toHaveBeenCalledTimes(1)
    expect(api.sendVideo).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'omni.webm' }),
      {
        caption: 'Omni with audio\n',
        parse_mode: 'MarkdownV2',
        supports_streaming: true,
        reply_parameters: { message_id: 456 },
      },
    )
    expect(api.sendRichMessage).toHaveBeenCalledWith(
      123,
      { markdown: 'Generic generation status' },
      { reply_parameters: { message_id: 4 } },
      undefined,
    )
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  test('preserves generated video as a document when Telegram rejects video', async () => {
    const api = createApi()
    const videoError = new Error('unsupported video')
    api.sendVideo.mockRejectedValueOnce(videoError)

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'video',
          buffer: Buffer.from('video'),
          mimeType: 'video/webm',
          caption: 'A running fox',
        },
      ],
    })

    expect(api.sendDocument).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'generated-video.webm' }),
      {
        caption: 'A running fox\n',
        parse_mode: 'MarkdownV2',
        reply_parameters: { message_id: 456 },
      },
    )
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { chatId: 123, error: videoError, mimeType: 'video/webm' },
      'delivery.video_failed_document_fallback',
    )
  })

  test('does not duplicate a video caption as a separate message', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'video',
          buffer: Buffer.from('video'),
          caption: 'A running fox',
        },
        { type: 'text', text: 'A running fox' },
      ],
    })

    expect(api.sendVideo).toHaveBeenCalledTimes(1)
    expect(api.sendRichMessage).not.toHaveBeenCalled()
  })

  test('does not repeat fallback video caption as a separate message', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'video',
          buffer: Buffer.from('video'),
        },
        { type: 'text', text: 'Generated video is ready' },
      ],
    })

    expect(api.sendVideo).toHaveBeenCalledWith(
      123,
      expect.anything(),
      expect.objectContaining({ caption: 'Generated video is ready\n' }),
    )
    expect(api.sendRichMessage).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  test('keeps a generated video buffer over a search video URL', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        {
          type: 'video',
          buffer: Buffer.from('generated-video'),
          mimeType: 'video/mp4',
          caption: 'Generated result',
        },
        { type: 'video', url: 'https://example.com/search.mp4' },
      ],
    })

    expect(api.sendVideo).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'generated-video.mp4' }),
      expect.objectContaining({ caption: 'Generated result\n' }),
    )
    expect(api.sendRichMessage).not.toHaveBeenCalled()
    expect(mockLogger.warn).toHaveBeenCalledWith(
      {
        chatId: 123,
        deliveredResponseType: 'video',
        droppedResponseTypes: ['video'],
      },
      'delivery.media_dropped',
    )
  })

  test('uploads generated music as voice and sends requested lyrics separately', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('music'),
          mimeType: 'audio/mpeg',
          fileName: 'lyria.mp3',
          title: 'Midnight Cats',
          caption: 'An emo song about two cats',
          delivery: 'voice',
        },
        { type: 'text', text: '[Verse]\nhello' },
      ],
    })

    expect(api.sendVoice).toHaveBeenCalledTimes(1)
    expect(api.sendVoice).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'lyria.mp3' }),
      {
        caption: 'Midnight Cats\nAn emo song about two cats\n',
        parse_mode: 'MarkdownV2',
        reply_parameters: { message_id: 456 },
      },
    )
    expect(api.sendAudio).not.toHaveBeenCalled()
    expect(api.sendDocument).not.toHaveBeenCalled()
    expect(api.sendRichMessage).toHaveBeenCalledWith(
      123,
      { markdown: '[Verse]\nhello' },
      { reply_parameters: { message_id: 3 } },
      undefined,
    )
  })

  test('uploads full-length music as audio with its track title', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('full-song'),
          mimeType: 'audio/mpeg',
          fileName: 'lyria-song.mp3',
          title: 'Midnight Cats',
          caption: 'A full-length emo song',
          delivery: 'audio',
        },
      ],
    })

    expect(api.sendVoice).not.toHaveBeenCalled()
    expect(api.sendAudio).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'lyria-song.mp3' }),
      {
        title: 'Midnight Cats',
        caption: 'A full\\-length emo song\n',
        parse_mode: 'MarkdownV2',
        reply_parameters: { message_id: 456 },
      },
    )
    expect(api.sendDocument).not.toHaveBeenCalled()
  })

  test('retries Lyria Clip once without a missing reply target', async () => {
    const api = createApi()
    api.sendVoice.mockRejectedValueOnce(createMissingReplyError())

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 900001,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('clip'),
          mimeType: 'audio/mpeg',
          delivery: 'voice',
        },
      ],
    })

    expect(api.sendVoice).toHaveBeenCalledTimes(2)
    expect(api.sendVoice).toHaveBeenNthCalledWith(
      1,
      123,
      expect.anything(),
      expect.objectContaining({
        reply_parameters: { message_id: 900001 },
      }),
    )
    expect(api.sendVoice).toHaveBeenNthCalledWith(
      2,
      123,
      expect.anything(),
      expect.not.objectContaining({ reply_parameters: expect.anything() }),
    )
    expect(api.sendAudio).not.toHaveBeenCalled()
    expect(api.sendDocument).not.toHaveBeenCalled()
  })

  test('retries Lyria Pro once without a missing reply target', async () => {
    const api = createApi()
    api.sendAudio.mockRejectedValueOnce(createMissingReplyError())

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 900001,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('full-song'),
          mimeType: 'audio/mpeg',
          delivery: 'audio',
        },
      ],
    })

    expect(api.sendAudio).toHaveBeenCalledTimes(2)
    expect(api.sendAudio).toHaveBeenNthCalledWith(
      1,
      123,
      expect.anything(),
      expect.objectContaining({
        reply_parameters: { message_id: 900001 },
      }),
    )
    expect(api.sendAudio).toHaveBeenNthCalledWith(
      2,
      123,
      expect.anything(),
      expect.not.objectContaining({ reply_parameters: expect.anything() }),
    )
    expect(api.sendDocument).not.toHaveBeenCalled()
  })

  test('does not duplicate generated audio metadata as a text message', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('full-song'),
          mimeType: 'audio/mpeg',
          title: 'Midnight Cats',
          caption: 'A full-length emo song',
          delivery: 'audio',
        },
        { type: 'text', text: 'A full-length emo song' },
      ],
    })

    expect(api.sendAudio).toHaveBeenCalledTimes(1)
    expect(api.sendRichMessage).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  test('falls back to audio when Telegram forbids voice messages', async () => {
    const api = createApi()
    const voiceError = Object.assign(new Error('voice forbidden'), {
      error_code: 403,
      description: 'Forbidden: VOICE_MESSAGES_FORBIDDEN',
    })
    api.sendVoice.mockRejectedValueOnce(voiceError)

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('music'),
          fileName: 'lyria.mp3',
          title: 'Midnight Cats',
          caption: 'An emo song about two cats',
        },
        { type: 'text', text: '[Verse]\nhello' },
      ],
    })

    expect(api.sendAudio).toHaveBeenCalledTimes(1)
    expect(api.sendAudio).toHaveBeenCalledWith(123, expect.anything(), {
      title: 'Midnight Cats',
      caption: 'An emo song about two cats\n',
      parse_mode: 'MarkdownV2',
      reply_parameters: { message_id: 456 },
    })
    expect(api.sendRichMessage).toHaveBeenCalledWith(
      123,
      { markdown: '[Verse]\nhello' },
      { reply_parameters: { message_id: 9 } },
      undefined,
    )
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { chatId: 123, error: voiceError },
      'delivery.voice_forbidden_fallback',
    )
  })

  test('falls back to audio after any voice delivery error', async () => {
    const api = createApi()
    const voiceError = new Error('voice upload failed')
    api.sendVoice.mockRejectedValueOnce(voiceError)

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('music'),
          mimeType: 'audio/mpeg',
          title: 'Night Run',
        },
      ],
    })

    expect(api.sendAudio).toHaveBeenCalledTimes(1)
    expect(api.sendDocument).not.toHaveBeenCalled()
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { chatId: 123, error: voiceError },
      'delivery.voice_failed_fallback',
    )
  })

  test('sends formats unsupported by Telegram players as documents', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('music'),
          mimeType: 'audio/wav',
          fileName: 'lyria.mp3',
          title: 'Night Run',
          caption: 'A cinematic track',
        },
      ],
    })

    expect(api.sendVoice).not.toHaveBeenCalled()
    expect(api.sendAudio).not.toHaveBeenCalled()
    expect(api.sendDocument).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'lyria.wav' }),
      {
        caption: 'Night Run\nA cinematic track\n',
        parse_mode: 'MarkdownV2',
        reply_parameters: { message_id: 456 },
      },
    )
  })

  test('preserves generated audio as a document when both players reject it', async () => {
    const api = createApi()
    const audioError = new Error('audio upload failed')
    api.sendVoice.mockRejectedValueOnce(new Error('voice upload failed'))
    api.sendAudio.mockRejectedValueOnce(audioError)

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        {
          type: 'audio',
          buffer: Buffer.from('music'),
          mimeType: 'audio/mpeg',
          title: 'Night Run',
        },
      ],
    })

    expect(api.sendDocument).toHaveBeenCalledTimes(1)
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { chatId: 123, error: audioError, mimeType: 'audio/mpeg' },
      'delivery.audio_failed_document_fallback',
    )
  })

  test('prioritizes a generated audio buffer over a search image URL', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        { type: 'image', url: 'https://example.com/image.png' },
        { type: 'audio', buffer: Buffer.from('music') },
      ],
    })

    expect(api.sendPhoto).not.toHaveBeenCalled()
    expect(api.sendVoice).toHaveBeenCalledTimes(1)
    expect(api.sendAudio).not.toHaveBeenCalled()
    expect(api.sendDocument).not.toHaveBeenCalled()
    expect(mockLogger.warn).toHaveBeenCalledWith(
      {
        chatId: 123,
        deliveredResponseType: 'audio',
        droppedResponseTypes: ['image'],
      },
      'delivery.media_dropped',
    )
  })

  test('prioritizes a generated media buffer over a rich response', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        {
          type: 'rich',
          richMessage: { html: '<b>search result</b>' },
          fallbackText: 'search result',
        },
        {
          type: 'audio',
          buffer: Buffer.from('generated-audio'),
          mimeType: 'audio/mpeg',
          delivery: 'audio',
        },
      ],
    })

    expect(api.sendAudio).toHaveBeenCalledTimes(1)
    expect(api.sendRichMessage).not.toHaveBeenCalled()
    expect(mockLogger.warn).toHaveBeenCalledWith(
      {
        chatId: 123,
        deliveredResponseType: 'audio',
        droppedResponseTypes: ['rich'],
      },
      'delivery.media_dropped',
    )
  })

  test('preserves generated images as documents when Telegram rejects photos', async () => {
    const api = createApi()
    const imageError = new Error('unsupported photo')
    api.sendPhoto.mockRejectedValueOnce(imageError)

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'image',
          buffer: Buffer.from('image'),
          caption: 'Generated image',
        },
      ],
    })

    expect(api.sendDocument).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'generated-image.png' }),
      {
        caption: 'Generated image\n',
        parse_mode: 'MarkdownV2',
        reply_parameters: { message_id: 456 },
      },
    )
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { chatId: 123, error: imageError },
      'delivery.image_failed_document_fallback',
    )
  })

  test('keeps sibling image when voice has no text', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        { type: 'image', url: 'https://example.com/image.png' },
        { type: 'voice', buffer: Buffer.from('voice') },
      ],
    })

    expect(api.sendPhoto).toHaveBeenCalledTimes(1)
    expect(api.sendPhoto).toHaveBeenCalledWith(
      123,
      'https://example.com/image.png',
      expect.objectContaining({
        reply_parameters: { message_id: 456 },
      }),
    )
    expect(api.sendVoice).toHaveBeenCalledTimes(1)
    expect(api.sendVoice).toHaveBeenCalledWith(123, expect.anything(), {
      reply_parameters: { message_id: 456 },
    })
  })

  test('keeps sibling dice when voice has no text', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        { type: 'dice', emoji: 'dice' },
        { type: 'voice', buffer: Buffer.from('voice') },
      ],
    })

    expect(api.sendDice).toHaveBeenCalledTimes(1)
    expect(api.sendDice).toHaveBeenCalledWith(123, 'dice', {
      reply_parameters: { message_id: 456 },
    })
    expect(api.sendVoice).toHaveBeenCalledTimes(1)
  })

  test('still sends text when sticker delivery fails', async () => {
    const api = createApi()
    api.sendSticker.mockRejectedValueOnce(new Error('bad sticker'))

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        { type: 'text', text: 'hello there' },
        { type: 'sticker', fileId: 'broken-file-id' },
      ],
    })

    expect(api.sendSticker).toHaveBeenCalledTimes(1)
    expect(api.sendRichMessage).toHaveBeenCalledTimes(1)
    expect(api.sendRichMessage).toHaveBeenCalledWith(
      123,
      { markdown: 'hello there' },
      { reply_parameters: { message_id: 456 } },
      undefined,
    )
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  test('sends mention batches through plain messages', async () => {
    const api = createApi()
    api.sendMessage
      .mockResolvedValueOnce({ message_id: 1 })
      .mockResolvedValueOnce({ message_id: 2 })

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'text',
          text: 'Team call @user01 @user02 @user03 @user04 @user05 @user06 @user07',
        },
      ],
    })

    expect(api.sendMessage).toHaveBeenCalledTimes(2)
    expect(api.sendMessage).toHaveBeenNthCalledWith(
      1,
      123,
      'Team call\n@user01 @user02 @user03 @user04 @user05',
      { reply_parameters: { message_id: 456 } },
    )
    expect(api.sendMessage).toHaveBeenNthCalledWith(2, 123, '@user06 @user07', {
      reply_parameters: { message_id: 1 },
    })
    expect(api.sendRichMessage).not.toHaveBeenCalled()
  })

  test('uploads a generated GIF ahead of a GIF link or rendered image', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        { type: 'text', text: 'Here it is' },
        { type: 'animation', buffer: Buffer.from('GIF89a') },
        { type: 'animation', url: 'https://example.com/other.gif' },
        { type: 'image', buffer: Buffer.from('png') },
      ],
    })

    expect(api.sendAnimation).toHaveBeenCalledTimes(1)
    expect(api.sendAnimation).toHaveBeenCalledWith(
      123,
      expect.objectContaining({ filename: 'generated.gif' }),
      expect.objectContaining({
        caption: expect.stringContaining('Here it is'),
        reply_parameters: { message_id: 456 },
      }),
    )
    expect(api.sendPhoto).not.toHaveBeenCalled()
    expect(mockLogger.warn).toHaveBeenCalledWith(
      {
        chatId: 123,
        deliveredResponseType: 'animation',
        droppedResponseTypes: ['image'],
      },
      'delivery.media_dropped',
    )
  })

  test('does not paste a generated GIF into fallback text', async () => {
    const api = createApi()
    api.sendAnimation.mockRejectedValueOnce(new Error('upload failed'))

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        { type: 'text', text: 'Here it is' },
        { type: 'animation', buffer: Buffer.from('GIF89a') },
      ],
    })

    expect(api.sendRichMessage.mock.calls[0]?.slice(0, 2)).toEqual([
      123,
      { markdown: 'Here it is' },
    ])
  })

  test('captions a GIF file_id with short mention text', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        { type: 'text', text: 'Go @user01 @user02' },
        { type: 'animation', url: 'gif-file-id' },
      ],
    })

    expect(api.sendAnimation).toHaveBeenCalledWith(123, 'gif-file-id', {
      caption: expect.stringContaining('@user01 @user02'),
      parse_mode: 'MarkdownV2',
      reply_parameters: { message_id: 456 },
    })
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(api.sendRichMessage).not.toHaveBeenCalled()
  })

  test('sends mention batches after a GIF instead of in its caption', async () => {
    const api = createApi()

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        {
          type: 'text',
          text: 'Team call @user01 @user02 @user03 @user04 @user05 @user06',
        },
        { type: 'animation', url: 'gif-file-id' },
      ],
    })

    expect(api.sendAnimation).toHaveBeenCalledWith(123, 'gif-file-id', {
      caption: undefined,
      parse_mode: undefined,
      reply_parameters: { message_id: 456 },
    })
    expect(api.sendMessage).toHaveBeenCalledTimes(2)
    expect(api.sendMessage).toHaveBeenNthCalledWith(
      1,
      123,
      'Team call\n@user01 @user02 @user03 @user04 @user05',
      { reply_parameters: { message_id: 5 } },
    )
  })

  test('does not paste a GIF file_id into fallback text', async () => {
    const api = createApi()
    api.sendAnimation.mockRejectedValueOnce(new Error('bad animation'))

    await sendResponses({
      api,
      chatId: 123,
      responses: [
        { type: 'text', text: 'hello there' },
        { type: 'animation', url: 'gif-file-id' },
      ],
    })

    expect(api.sendRichMessage).toHaveBeenCalledWith(
      123,
      { markdown: 'hello there' },
      {},
      undefined,
    )
  })

  test('rethrows a GIF file_id failure when there is no fallback text', async () => {
    const api = createApi()
    api.sendAnimation.mockRejectedValueOnce(new Error('bad animation'))

    await expect(
      sendResponses({
        api,
        chatId: 123,
        responses: [{ type: 'animation', url: 'gif-file-id' }],
      }),
    ).rejects.toThrow('bad animation')
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(api.sendRichMessage).not.toHaveBeenCalled()
  })

  test('resends a GIF without a missing reply target', async () => {
    const api = createApi()
    api.sendAnimation.mockRejectedValueOnce(createMissingReplyError())

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [
        { type: 'text', text: 'hello there' },
        { type: 'animation', url: 'gif-file-id' },
      ],
    })

    expect(api.sendAnimation).toHaveBeenCalledTimes(2)
    expect(api.sendAnimation).toHaveBeenLastCalledWith(
      123,
      'gif-file-id',
      expect.not.objectContaining({ reply_parameters: expect.anything() }),
    )
    expect(api.sendRichMessage).not.toHaveBeenCalled()
  })

  test('falls back to plain text when rich and MarkdownV2 delivery fail', async () => {
    const api = createApi()
    api.sendRichMessage.mockRejectedValue(new Error('rich unavailable'))
    api.sendMessage
      .mockRejectedValueOnce(new Error('markdown unavailable'))
      .mockResolvedValueOnce({ message_id: 12 })

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 456,
      responses: [{ type: 'text', text: 'hello there' }],
    })

    expect(api.sendMessage).toHaveBeenCalledTimes(2)
    expect(api.sendMessage).toHaveBeenNthCalledWith(1, 123, 'hello there\n', {
      parse_mode: 'MarkdownV2',
      reply_parameters: { message_id: 456 },
    })
    expect(api.sendMessage).toHaveBeenNthCalledWith(2, 123, 'hello there', {
      reply_parameters: { message_id: 456 },
    })
  })

  test('retries without reply parameters when the reply target is missing', async () => {
    const api = createApi()
    const missingReplyError = createMissingReplyError()
    api.sendRichMessage
      .mockRejectedValueOnce(missingReplyError)
      .mockResolvedValueOnce({ message_id: 13 })
    api.sendMessage.mockRejectedValue(missingReplyError)

    await sendResponses({
      api,
      chatId: 123,
      replyToMessageId: 900001,
      responses: [{ type: 'text', text: 'hello there' }],
    })

    expect(api.sendRichMessage).toHaveBeenCalledTimes(2)
    expect(api.sendRichMessage).toHaveBeenNthCalledWith(
      1,
      123,
      { markdown: 'hello there' },
      { reply_parameters: { message_id: 900001 } },
      undefined,
    )
    expect(api.sendRichMessage).toHaveBeenNthCalledWith(
      2,
      123,
      { markdown: 'hello there' },
      {},
      undefined,
    )
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { chatId: 123, replyToMessageId: 900001 },
      'delivery.reply_target_missing',
    )
  })

  test('does not swallow text delivery failure', async () => {
    const api = createApi()
    api.sendRichMessage.mockRejectedValue(new Error('rich unavailable'))
    api.sendMessage.mockRejectedValue(new Error('telegram unavailable'))

    await expect(
      sendResponses({
        api,
        chatId: 123,
        replyToMessageId: 456,
        responses: [{ type: 'text', text: 'hello there' }],
      }),
    ).rejects.toThrow('telegram unavailable')

    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 123 }),
      'delivery.primary_failed',
    )
  })
})
