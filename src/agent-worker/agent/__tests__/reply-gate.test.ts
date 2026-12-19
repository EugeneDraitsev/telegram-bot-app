import { mock } from 'bun:test'

import type { Message } from 'grammy/types'

const mockGenerateText = mock()

void mock.module('ai', () => ({
  generateText: (...args: unknown[]) => mockGenerateText(...args),
  Output: {
    object: (config: unknown) => config,
  },
}))

import { shouldEngageWithMessage } from '../reply-gate'

const OUR_BOT = { id: 123456, username: 'testbot' }
const aiSdkResponse = (decision: 'engage' | 'ignore') => ({
  output: { decision },
})

describe('shouldEngageWithMessage', () => {
  beforeAll(() => {
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-key'
    process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key'
  })

  beforeEach(() => {
    mockGenerateText.mockReset()
    mockGenerateText.mockResolvedValue(aiSdkResponse('ignore'))
  })

  test('returns false for empty message without media', async () => {
    const message = { text: '' } as Message

    expect(
      await shouldEngageWithMessage({
        message,
        textContent: '',
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).toEqual(false)
  })

  test('gates a private forward with a third-party bot caption like any other media', async () => {
    const message = {
      chat: { id: 123, type: 'private' },
      video: { file_id: 'clip' },
      forward_origin: { type: 'user' },
      caption: 'Рад был помочь! Ваш, @SaveAsBot',
    } as unknown as Message
    const params = {
      message,
      hasMedia: true,
      textContent: message.caption ?? '',
      botInfo: OUR_BOT,
    }
    await expect(shouldEngageWithMessage(params)).resolves.toBe(false)
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining('Forwarded: true'),
        prompt: message.caption,
      }),
    )
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))
    await expect(
      shouldEngageWithMessage({
        ...params,
        message: { chat: message.chat, reply_to_message: message } as Message,
        textContent: 'бот, что она говорит?',
      }),
    ).resolves.toBe(true)
    expect(mockGenerateText).toHaveBeenCalledTimes(2)
    expect(mockGenerateText.mock.calls[1][0].system).toContain(
      'Forwarded: false',
    )
  })

  test.each(['video', 'video_note', 'voice'])(
    'does not auto-engage on captionless private %s',
    async (kind) => {
      await expect(
        shouldEngageWithMessage({
          message: {
            chat: { id: 123, type: 'private' },
            [kind]: { file_id: 'file' },
          } as unknown as Message,
          hasMedia: true,
          textContent: '',
          botInfo: OUR_BOT,
        }),
      ).resolves.toBe(false)
      expect(mockGenerateText).toHaveBeenCalledTimes(1)
    },
  )

  test('lets the model ignore a mention of another account', async () => {
    const message = { text: '@otherbot can you help?' } as Message

    expect(
      await shouldEngageWithMessage({
        message,
        textContent: '@otherbot can you help?',
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).toEqual(false)
    expect(mockGenerateText).toHaveBeenCalled()
  })

  test('lets the model decide a non-addressed request', async () => {
    const message = { text: 'can you help?' } as Message

    expect(
      await shouldEngageWithMessage({
        message,
        textContent: 'can you help?',
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).toEqual(false)

    expect(mockGenerateText).toHaveBeenCalled()
  })

  test.each([
    'Придумала тебе развлечение',
    'хочу ландшафтный дизайн нагенерить',
  ])(
    'teaches the model to ignore ambiguous group statement: %s',
    async (text) => {
      const message = {
        text,
        chat: { id: 777, type: 'group' },
      } as Message

      await expect(
        shouldEngageWithMessage({
          message,
          textContent: text,
          hasMedia: false,
          botInfo: OUR_BOT,
        }),
      ).resolves.toBe(false)

      const [modelCall] = mockGenerateText.mock.calls.at(-1) ?? []
      const system = String(modelCall.system ?? '')
      expect(system).toContain(
        'Second-person words such as "ты", "тебе", "тебя", or "you" do NOT mean the message is addressed to THIS bot.',
      )
      expect(system).toContain(`- "${text}" -> IGNORE`)
      expect(system).toContain('Is reply to OUR bot: false')
      expect(system).toContain("This bot's username: @testbot")
    },
  )

  test('lets the model interpret identical handles in different contexts', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('ignore'))
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))
    const classify = (text: string) =>
      shouldEngageWithMessage({
        message: { text } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      })
    await expect(classify('нашёл подпись «@testbot»')).resolves.toBe(false)
    await expect(classify('@testbot, это правда?')).resolves.toBe(true)
    const [quoted, direct] = mockGenerateText.mock.calls
    expect(quoted[0].system).toBe(direct[0].system)
    expect(quoted[0].system).not.toContain('Mentions OUR bot')
    expect(quoted[0].prompt).toContain('«@testbot»')
    expect(direct[0].prompt).toBe('@testbot, это правда?')
  })

  test('can engage with standalone questions without bot address words', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))

    const text = 'какой курс биткоина ща челик?'
    const message = {
      text,
      chat: { id: 1305082, type: 'group' },
      from: { id: 1305082 },
    } as Message

    await expect(
      shouldEngageWithMessage({
        message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(true)

    expect(mockGenerateText).toHaveBeenCalled()
  })

  test('treats a natural bot vocative as a strong model-level address signal', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))

    const text = 'бот, нарисуй схему в svg'

    await expect(
      shouldEngageWithMessage({
        message: { text, chat: { id: 777 } } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(true)

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining(
          'A natural-language vocative such as "бот, ..."',
        ),
        prompt: text,
      }),
    )
  })

  test('treats a bot vocative anywhere in the message as an address', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))

    const text = 'а форест еще за нипов катает бот?'

    await expect(
      shouldEngageWithMessage({
        message: { text, chat: { id: 777 } } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(true)

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining(
          'The vocative can stand anywhere in the message',
        ),
        prompt: text,
      }),
    )
  })

  test('lets the model ignore standalone project planning chat messages', async () => {
    const text =
      'я хочу снять видос как заставка сериала друзья, где мы все бежим и по очереди садимся на диван'

    await expect(
      shouldEngageWithMessage({
        message: { text, chat: { id: 777 } } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(false)

    expect(mockGenerateText).toHaveBeenCalled()
  })

  test('lets the model ignore a reply to another bot', async () => {
    const message = {
      text: 'some text',
      reply_to_message: { from: { is_bot: true, id: 999999 } },
    } as Message

    expect(
      await shouldEngageWithMessage({
        message,
        textContent: 'some text',
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).toEqual(false)
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining('Is reply to ANOTHER bot: true'),
      }),
    )
  })

  test('lets the model ignore a reply to our bot that addresses another account', async () => {
    const message = {
      text: '@otheruser rank',
      reply_to_message: {
        from: { is_bot: true, id: OUR_BOT.id },
      },
    } as Message

    expect(
      await shouldEngageWithMessage({
        message,
        textContent: '@otheruser rank',
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).toEqual(false)

    expect(mockGenerateText).toHaveBeenCalled()
  })

  test('lets reply gate model ignore low-signal reaction reply to our bot', async () => {
    const reactionText = 'ахха'
    const message = {
      text: reactionText,
      chat: { id: 777 },
      reply_to_message: {
        from: { is_bot: true, id: OUR_BOT.id },
        text: 'previous bot answer',
      },
    } as Message

    expect(
      await shouldEngageWithMessage({
        message,
        textContent: reactionText,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).toEqual(false)

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining(`Current message: ${reactionText}`),
        system: expect.stringContaining(
          'Reactions, laughter, praise, thanks and side comments do not.',
        ),
      }),
    )
  })

  test('uses structured reply gate for reply to our bot with response intent', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))

    const questionText = 'почему?'
    const message = {
      text: questionText,
      chat: { id: 777 },
      reply_to_message: {
        from: { is_bot: true, id: OUR_BOT.id },
        text: 'previous bot answer',
      },
    } as Message

    await expect(
      shouldEngageWithMessage({
        message,
        textContent: questionText,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(true)

    expect(mockGenerateText).toHaveBeenCalled()
  })

  test('uses structured reply gate when reply mentions another account and the bot', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))

    const message = {
      text: '@otheruser rank and bot too',
      chat: { id: 777 },
      reply_to_message: {
        from: { is_bot: true, id: OUR_BOT.id },
      },
    } as Message

    await expect(
      shouldEngageWithMessage({
        message,
        textContent: '@otheruser rank and bot too',
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(true)

    expect(mockGenerateText).toHaveBeenCalled()
  })

  test('uses fallback model on reply gate failure for bot-addressed messages', async () => {
    mockGenerateText.mockRejectedValueOnce(new Error('reply gate timeout'))
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))

    const text = 'бот кто такой плешивый пыня?'

    await expect(
      shouldEngageWithMessage({
        message: { text, chat: { id: 1305082 } } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(true)

    expect(mockGenerateText).toHaveBeenCalledTimes(2)
    expect(mockGenerateText).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        providerOptions: { google: { serviceTier: 'priority' } },
        temperature: 0,
      }),
    )
  })

  test('does not fail open for reply-only reactions', async () => {
    mockGenerateText.mockRejectedValueOnce(new Error('reply gate timeout'))

    const text = 'ахха'
    const message = {
      text,
      chat: { id: 777 },
      reply_to_message: {
        from: { is_bot: true, id: OUR_BOT.id },
        text: 'previous bot answer',
      },
    } as Message

    await expect(
      shouldEngageWithMessage({
        message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(false)

    expect(mockGenerateText).toHaveBeenCalledTimes(2)
  })

  test('fails closed when both reply gate models fail', async () => {
    mockGenerateText.mockRejectedValueOnce(new Error('reply gate timeout'))
    mockGenerateText.mockRejectedValueOnce(new Error('fallback timeout'))

    const text = 'бот кто такой плешивый пыня?'

    await expect(
      shouldEngageWithMessage({
        message: { text, chat: { id: 1305082 } } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(false)

    expect(mockGenerateText).toHaveBeenCalledTimes(2)
  })

  test('uses AI SDK structured output for addressed reply gate decisions', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))

    const text = 'бот что тут в кратце ИМЕННО в этом сообщении'
    const message = {
      text,
      chat: { id: 777 },
      reply_to_message: { message_id: 55, text: 'article text to summarize' },
    } as Message

    await expect(
      shouldEngageWithMessage({
        message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(true)

    const [modelCall] = mockGenerateText.mock.calls.at(-1) ?? []
    expect(modelCall).toEqual(
      expect.objectContaining({
        output: expect.anything(),
        providerOptions: expect.objectContaining({
          openai: expect.objectContaining({
            reasoningEffort: 'none',
            store: false,
          }),
        }),
        timeout: 16_000,
        maxRetries: 0,
      }),
    )
    expect(`${modelCall.system ?? ''}\n${modelCall.prompt ?? ''}`).toContain(
      'article text to summarize',
    )
    expect(modelCall).not.toHaveProperty('temperature')
  })
})
