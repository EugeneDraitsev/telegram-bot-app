import { mock, spyOn } from 'bun:test'

import type { BotFullInfo, Message, Update } from 'grammy/types'
import type { Context } from 'grammy/web'

import { logger } from '../../logger'
import { formatHistoryForDisplay } from '../../upstash'
import { createBot } from '../bot.utils'
import * as queue from '../sqs.utils'

const botInfo: BotFullInfo = {
  id: 99,
  is_bot: true,
  first_name: 'Test bot',
  username: 'test_bot',
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
}
const update = {
  update_id: 1,
  message: {
    message_id: 10,
    date: 1_800_000_000,
    chat: { id: 123, type: 'private', first_name: 'User' },
    from: { id: 123, is_bot: false, first_name: 'User' },
    text: '/s',
    entities: [{ type: 'bot_command', offset: 0, length: 2 }],
  },
} satisfies Update

function sentMessage(fields: Partial<Message> = {}): Message {
  return {
    message_id: 11,
    date: 1_800_000_001,
    chat: update.message.chat,
    from: botInfo,
    ...fields,
  } as Message
}

function createTestBot(result: unknown, ok = true, saveHistory = true) {
  const fetchMock = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    Response.json(
      ok
        ? { ok, result }
        : { ok, error_code: 400, description: 'Bad Request: send failed' },
    )) as unknown as typeof fetch)
  const bot = createBot({ saveHistory })
  bot.botInfo = botInfo
  return { bot, fetchMock }
}

describe('bot reply history', () => {
  let enqueueMock: ReturnType<typeof mock>
  let loggerErrorMock: ReturnType<typeof mock>
  const originalToken = process.env.TOKEN

  beforeEach(() => {
    process.env.TOKEN = 'test-token'
    enqueueMock = spyOn(queue, 'enqueueActivityWorker').mockResolvedValue({
      $metadata: {},
    })
    loggerErrorMock = spyOn(logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    if (originalToken === undefined) delete process.env.TOKEN
    else process.env.TOKEN = originalToken
    spyOn(globalThis, 'fetch').mockRestore()
    enqueueMock.mockRestore()
    loggerErrorMock.mockRestore()
  })

  test('keeps the /s photo, caption and reply target in agent history', async () => {
    const message = sentMessage({
      caption: '24h chat statistics: https://example.com/chat/123',
      photo: [
        {
          file_id: 'stats-photo',
          file_unique_id: 'stats-photo-unique',
          width: 400,
          height: 200,
        },
      ],
      reply_to_message: { ...update.message, reply_to_message: undefined },
    })
    const { bot } = createTestBot(message)
    bot.command('s', async (ctx) => {
      await ctx.replyWithPhoto('stats-photo', {
        caption: message.caption,
        reply_parameters: { message_id: ctx.msg.message_id },
      })
    })

    await bot.handleUpdate(update)

    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledWith({ message, historyOnly: true })
    const saved = enqueueMock.mock.calls[0][0].message as Message
    expect(formatHistoryForDisplay([saved])).toContain(
      'Bot: 24h chat statistics: https://example.com/chat/123 [media: photo]',
    )
  })

  test.each<[string, (ctx: Context) => Promise<unknown>, Partial<Message>?]>([
    ['text reply', (ctx) => ctx.reply('hello')],
    ['direct API send', (ctx) => ctx.api.sendMessage(123, 'hello')],
    [
      'rich reply',
      (ctx) => ctx.api.sendRichMessage(123, { markdown: 'hello' }),
      {
        rich_message: { blocks: [{ type: 'paragraph', text: 'hello' }] },
      } as Partial<Message>,
    ],
    [
      'video reply',
      (ctx) => ctx.replyWithVideo('video-file'),
      {
        caption: 'video caption',
        video: {
          file_id: 'video-file',
          file_unique_id: 'video',
          width: 100,
          height: 100,
          duration: 5,
        },
      },
    ],
    [
      'audio reply',
      (ctx) => ctx.replyWithAudio('audio-file'),
      {
        audio: {
          file_id: 'audio-file',
          file_unique_id: 'audio',
          duration: 5,
          title: 'Generated music',
        },
      },
    ],
    [
      'animation reply',
      (ctx) => ctx.replyWithAnimation('animation-file'),
      {
        animation: {
          file_id: 'animation-file',
          file_unique_id: 'animation',
          width: 100,
          height: 100,
          duration: 5,
        },
      },
    ],
    [
      'video note reply',
      (ctx) => ctx.replyWithVideoNote('video-note-file'),
      {
        video_note: {
          file_id: 'video-note-file',
          file_unique_id: 'video-note',
          length: 100,
          duration: 5,
        },
      },
    ],
    [
      'document reply',
      (ctx) => ctx.replyWithDocument('document-file'),
      {
        caption: 'file caption',
        document: {
          file_id: 'document-file',
          file_unique_id: 'document',
          file_name: 'result.png',
          mime_type: 'image/png',
        },
      },
    ],
    [
      'voice reply',
      (ctx) => ctx.replyWithVoice('voice-file'),
      {
        voice: { file_id: 'voice-file', file_unique_id: 'voice', duration: 5 },
      },
    ],
    [
      'sticker reply',
      (ctx) => ctx.replyWithSticker('sticker-file'),
      {
        sticker: {
          file_id: 'sticker-file',
          file_unique_id: 'sticker',
          type: 'regular',
          width: 100,
          height: 100,
          is_animated: false,
          is_video: false,
        },
      },
    ],
    [
      'dice reply',
      (ctx) => ctx.replyWithDice('🎲'),
      { dice: { emoji: '🎲', value: 6 } },
    ],
    ['forwarded reply', (ctx) => ctx.api.forwardMessage(123, 456, 10)],
  ])('saves a %s exactly once per update', async (_label, send, fields) => {
    const message = sentMessage(fields ?? { text: 'hello' })
    const { bot } = createTestBot(message)
    bot.on('message', async (ctx) => {
      expect(await send(ctx)).toEqual<Message>(message)
    })

    await bot.handleUpdate(update)
    await bot.handleUpdate({ ...update, update_id: 2 })

    expect(enqueueMock).toHaveBeenCalledTimes(2)
    expect(enqueueMock).toHaveBeenNthCalledWith(1, {
      message,
      historyOnly: true,
    })
    expect(enqueueMock).toHaveBeenNthCalledWith(2, {
      message,
      historyOnly: true,
    })
  })

  test('saves every message in a media group', async () => {
    const messages = [
      sentMessage({ caption: 'first', media_group_id: 'album' }),
      sentMessage({ message_id: 12, media_group_id: 'album' }),
    ]
    const { bot } = createTestBot(messages)
    bot.on('message', async (ctx) => {
      expect(
        await ctx.replyWithMediaGroup([
          { type: 'photo', media: 'photo-1', caption: 'first' },
          { type: 'photo', media: 'photo-2' },
        ]),
      ).toEqual<Message[]>(messages)
    })

    await bot.handleUpdate(update)

    expect(enqueueMock).toHaveBeenCalledTimes(2)
    expect(enqueueMock).toHaveBeenCalledWith({
      message: messages[0],
      historyOnly: true,
    })
    expect(enqueueMock).toHaveBeenCalledWith({
      message: messages[1],
      historyOnly: true,
    })
  })

  test('saves sends without an update, including scheduler and agent notices', async () => {
    const message = sentMessage({ caption: 'scheduled rates' })
    const { bot, fetchMock } = createTestBot(message)
    await expect(
      bot.api.sendPhoto(123, 'rates-photo'),
    ).resolves.toEqual<Message>(message)

    const failureNotice = sentMessage({
      message_id: 12,
      text: 'Try again later',
    })
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, result: failureNotice }),
    )
    await bot.api.sendMessage(123, 'Try again later')

    expect(enqueueMock).toHaveBeenCalledTimes(2)
    expect(enqueueMock).toHaveBeenCalledWith({ message, historyOnly: true })
    expect(enqueueMock).toHaveBeenCalledWith({
      message: failureNotice,
      historyOnly: true,
    })
  })

  test('preserves the complete Telegram text and metadata without cleaning', async () => {
    const text = `USER: 42 (example): literal text <b>kept</b> ${'long '.repeat(100)}`
    const message = sentMessage({
      text,
      entities: [{ type: 'bold', offset: 0, length: 4 }],
    })
    const { bot } = createTestBot(message)

    await expect(bot.api.sendMessage(123, text)).resolves.toEqual<Message>(
      message,
    )

    expect(enqueueMock).toHaveBeenCalledWith({ message, historyOnly: true })
  })

  test('ingress does not persist history', async () => {
    const { bot } = createTestBot(sentMessage({ text: 'hello' }), true, false)
    bot.on('message', (ctx) => ctx.reply('hello'))

    await bot.handleUpdate(update)

    expect(enqueueMock).not.toHaveBeenCalled()
  })

  test('does not save unsuccessful sends', async () => {
    const { bot } = createTestBot(undefined, false)
    bot.on('message', (ctx) => ctx.replyWithPhoto('photo-file'))

    await expect(bot.handleUpdate(update)).rejects.toThrow('send failed')

    expect(enqueueMock).not.toHaveBeenCalled()
  })

  test('ignores typing acknowledgements and message edits', async () => {
    const { bot, fetchMock } = createTestBot(true)
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, result: sentMessage({ text: 'edited' }) }),
    )
    bot.on('message', async (ctx) => {
      await ctx.api.editMessageText(123, 11, 'edited')
      await ctx.replyWithChatAction('typing')
    })

    await bot.handleUpdate(update)

    expect(enqueueMock).not.toHaveBeenCalled()
  })

  test.each(['rejected', 'synchronous'])(
    'logs %s enqueue failure without resending a delivered reply',
    async (failure) => {
      const error = new Error('SQS unavailable')
      if (failure === 'synchronous') {
        enqueueMock.mockImplementationOnce(() => {
          throw error
        })
      } else {
        enqueueMock.mockRejectedValueOnce(error)
      }
      const message = sentMessage({ caption: 'stats' })
      const { bot, fetchMock } = createTestBot(message)
      bot.on('message', async (ctx) => {
        expect(await ctx.replyWithPhoto('photo-file')).toEqual<Message>(message)
      })

      await bot.handleUpdate(update)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(loggerErrorMock).toHaveBeenCalledWith(
        { err: error, chatId: 123, messageId: 11 },
        'bot_history.enqueue_failed',
      )
    },
  )
})
