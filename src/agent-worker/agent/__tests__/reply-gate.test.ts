import * as ai from 'ai'
import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import { REPLY_GATE_ROLE } from '../models'
import { shouldEngageWithMessage } from '../reply-gate'
import * as common from '@tg-bot/common'

const OUR_BOT = { id: 123456, username: 'testbot' }
const aiSdkResponse = (decision: 'engage' | 'ignore') => ({
  output: { decision },
})

const mockGenerateText = mock()
const botReply = {
  from: { is_bot: true, id: OUR_BOT.id },
  text: 'previous bot answer',
}

function classify(text: string, reply?: object) {
  return shouldEngageWithMessage({
    message: {
      text,
      chat: { id: 777, type: 'group' },
      reply_to_message: reply,
    } as Message,
    textContent: text,
    hasMedia: false,
    botInfo: OUR_BOT,
  })
}

describe('shouldEngageWithMessage', () => {
  beforeEach(() => {
    spyOn(common, 'getAiSdkLanguageModel').mockImplementation(
      ({ model }) => model,
    )
    spyOn(common, 'recordMetric').mockResolvedValue(undefined)
    spyOn(ai, 'generateText').mockImplementation(mockGenerateText)
    mockGenerateText.mockReset().mockResolvedValue(aiSdkResponse('ignore'))
  })
  afterEach(() => mock.restore())

  test('skips classification for an empty message without media', async () => {
    await expect(classify('')).resolves.toBe(false)
    expect(mockGenerateText).not.toHaveBeenCalled()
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

  test.each([
    '@otherbot can you help?',
    'can you help?',
    'я хочу снять видос как заставка сериала друзья, где мы все бежим и по очереди садимся на диван',
  ])('passes %s to the model for a decision', async (text) => {
    await expect(classify(text)).resolves.toBe(false)
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: text }),
    )
  })

  test.each([
    'Придумала тебе развлечение',
    'хочу ландшафтный дизайн нагенерить',
  ])('includes an example for ambiguous group text %s', async (text) => {
    await expect(classify(text)).resolves.toBe(false)
    const { system } = mockGenerateText.mock.calls[0][0]
    expect(system).toContain('Second-person words')
    expect(system).toContain(`- "${text}" -> IGNORE`)
    expect(system).toContain('Is reply to OUR bot: false')
    expect(system).toContain("This bot's username: @testbot")
  })

  test('lets the model interpret identical handles in different contexts', async () => {
    mockGenerateText
      .mockResolvedValueOnce(aiSdkResponse('ignore'))
      .mockResolvedValueOnce(aiSdkResponse('engage'))
    await expect(classify('нашёл подпись «@testbot»')).resolves.toBe(false)
    await expect(classify('@testbot, это правда?')).resolves.toBe(true)
    const [quoted, direct] = mockGenerateText.mock.calls
    expect(quoted[0].system).toBe(direct[0].system)
    expect(quoted[0].system).not.toContain('Mentions OUR bot')
    expect(quoted[0].prompt).toContain('«@testbot»')
    expect(direct[0].prompt).toBe('@testbot, это правда?')
  })

  test('can engage with a standalone question', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))
    await expect(classify('какой курс биткоина ща челик?')).resolves.toBe(true)
    expect(mockGenerateText).toHaveBeenCalledTimes(1)
  })

  test.each([
    [
      'бот, нарисуй схему в svg',
      'A natural-language vocative such as "бот, ..."',
    ],
    [
      'а форест еще за нипов катает бот?',
      'The vocative can stand anywhere in the message',
    ],
  ])('provides guidance on addressing the bot in %s', async (text, signal) => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))
    await expect(classify(text)).resolves.toBe(true)
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        system: expect.stringContaining(signal),
        prompt: text,
      }),
    )
  })

  test('identifies replies to another bot', async () => {
    await expect(
      classify('some text', { from: { is_bot: true, id: 999999 } }),
    ).resolves.toBe(false)
    expect(mockGenerateText.mock.calls[0][0].system).toContain(
      'Is reply to ANOTHER bot: true',
    )
  })

  test.each([
    ['@otheruser rank', 'ignore'],
    ['почему?', 'engage'],
    ['@otheruser rank and bot too', 'engage'],
  ] as const)(
    'uses the model decision for a reply to our bot – %s',
    async (text, decision) => {
      mockGenerateText.mockResolvedValueOnce(aiSdkResponse(decision))
      await expect(classify(text, botReply)).resolves.toBe(
        decision === 'engage',
      )
      expect(mockGenerateText.mock.calls[0][0].system).toContain(
        'Is reply to OUR bot: true',
      )
    },
  )

  test('gives the model context for a low-signal reaction', async () => {
    await expect(classify('ахха', botReply)).resolves.toBe(false)
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Current message: ахха'),
        system: expect.stringContaining(
          'Reactions, laughter, praise, thanks and side comments do not.',
        ),
      }),
    )
  })

  test('keeps earlier requests separate from the current message on both attempts', async () => {
    mockGenerateText.mockRejectedValueOnce(new Error('timeout'))
    const recentHistory = 'Alice: @testbot, сколько времени?'
    await shouldEngageWithMessage({
      message: { chat: { id: 777, type: 'group' } } as Message,
      textContent: 'спасибо',
      hasMedia: false,
      recentHistory,
    })
    expect(mockGenerateText).toHaveBeenCalledTimes(2)
    for (const [call] of mockGenerateText.mock.calls) {
      expect(call.system).not.toContain(recentHistory)
      expect(call.system).toContain('An earlier address alone')
      expect(call.prompt).toContain(recentHistory)
      expect(call.prompt).toContain('Current message: спасибо')
    }
  })

  test('uses the fallback model after a timeout', async () => {
    mockGenerateText
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(aiSdkResponse('engage'))
    await expect(classify('бот кто такой плешивый пыня?')).resolves.toBe(true)
    expect(mockGenerateText).toHaveBeenCalledTimes(2)
    expect(mockGenerateText).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: REPLY_GATE_ROLE.fallback?.config.model,
        providerOptions: { google: { serviceTier: 'priority' } },
        temperature: 0,
      }),
    )
  })

  test('respects a fallback decision to ignore a reaction', async () => {
    mockGenerateText.mockRejectedValueOnce(new Error('timeout'))
    await expect(classify('ахха', botReply)).resolves.toBe(false)
    expect(mockGenerateText).toHaveBeenCalledTimes(2)
  })

  test('fails closed when both models fail', async () => {
    mockGenerateText
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('fallback timeout'))
    await expect(classify('бот кто такой плешивый пыня?')).resolves.toBe(false)
    expect(mockGenerateText).toHaveBeenCalledTimes(2)
  })

  test('passes the quoted text and structured output options to the primary model', async () => {
    mockGenerateText.mockResolvedValueOnce(aiSdkResponse('engage'))
    await expect(
      classify('бот что тут в кратце ИМЕННО в этом сообщении', {
        message_id: 55,
        text: 'article text to summarize',
      }),
    ).resolves.toBe(true)
    const [call] = mockGenerateText.mock.calls[0]
    expect(call).toMatchObject({
      model: REPLY_GATE_ROLE.primary.config.model,
      output: expect.anything(),
      providerOptions: { openai: { reasoningEffort: 'none', store: false } },
      timeout: REPLY_GATE_ROLE.timeoutMs + 1000,
      maxRetries: 0,
    })
    expect(call.system + '\n' + call.prompt).toContain(
      'article text to summarize',
    )
    expect(call).not.toHaveProperty('temperature')
  })
})
