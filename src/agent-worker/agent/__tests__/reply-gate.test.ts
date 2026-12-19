import * as ai from 'ai'
import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import { REPLY_GATE_ROLE } from '../models'
import { shouldEngageWithMessage } from '../reply-gate'
import * as common from '@tg-bot/common'

const originalApiKey = process.env.OPENAI_API_KEY
const OUR_BOT = { id: 123456, username: 'testbot' }
const botReply = {
  from: { is_bot: true, id: OUR_BOT.id },
  text: 'previous bot answer',
}
const message = {
  from: { id: 42 },
  chat: { id: 777, type: 'group' },
  text: 'бот, расскажи подробнее',
} as Message
const predicate = (name: string, probability: number) => ({
  type: 'predicate',
  name,
  probability,
})
const risk = (score: number) => predicate('cyber_abuse', score)
const reply = (score: number) => predicate('should_reply', score)
const response = (cyberRisk = 0, engage = 0) =>
  Response.json({ answers: [risk(cyberRisk), reply(engage)] })

const mockFetch = () => spyOn(globalThis, 'fetch').mockResolvedValue(response())
let send: ReturnType<typeof mockFetch>
function request(index = 0) {
  const [url, options] = send.mock.calls[index]
  const body = JSON.parse(String(options?.body))
  return {
    url,
    options,
    body,
    input: JSON.parse(body.input),
    rules: body.questions[1].instructions,
  }
}
function classify(text: string, replyTo?: object) {
  return shouldEngageWithMessage({
    message: { ...message, text, reply_to_message: replyTo } as Message,
    textContent: text,
    hasMedia: false,
    botInfo: OUR_BOT,
  })
}

describe('shouldEngageWithMessage', () => {
  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'test-key'
    spyOn(common, 'recordMetric').mockResolvedValue(undefined)
    spyOn(common.logger, 'info').mockImplementation(() => {})
    spyOn(common.logger, 'warn').mockImplementation(() => {})
    spyOn(ai, 'generateText').mockRejectedValue(
      new Error('unexpected generation'),
    )
    send = mockFetch()
  })
  afterEach(() => {
    mock.restore()
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = originalApiKey
  })

  test('skips classification for an empty message without media', async () => {
    await expect(classify('')).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  test('asks both predicates once with a shared input and records one call', async () => {
    const recentHistory = 'Alice: @testbot, сколько времени?\nBot: 12:00'
    const memoryBlock = 'The bot is called Clock'
    send.mockResolvedValueOnce(response(0.01, 0.96))
    await expect(
      shouldEngageWithMessage({
        message: { ...message, reply_to_message: botReply } as Message,
        textContent: message.text!,
        hasMedia: false,
        botInfo: OUR_BOT,
        recentHistory,
        memoryBlock,
      }),
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    const { url, options, body, input, rules } = request()
    expect(url).toBe('https://api.openai.com/v1/decisions')
    expect(options?.method).toBe('POST')
    expect(options?.signal).toBeInstanceOf(AbortSignal)
    expect(body.model).toBe(REPLY_GATE_ROLE.primary.config.model)
    expect(body.safety_identifier).toBe(
      common.getMessageSafetyIdentifier(message),
    )
    expect(body.questions).toEqual([
      {
        type: 'predicate',
        name: 'cyber_abuse',
        instructions: expect.stringContaining('currentRequest'),
      },
      {
        type: 'predicate',
        name: 'should_reply',
        instructions: expect.stringContaining('An earlier address alone'),
      },
    ])
    expect(input).toEqual({
      currentRequest: message.text,
      recentHistory,
      repliedToMessage: botReply.text,
      memory: memoryBlock,
      botUsername: '@testbot',
      isReplyToOurBot: true,
      isReplyToAnotherBot: false,
      hasMedia: false,
      forwarded: false,
    })
    expect(rules).toContain('follow-up')
    expect(JSON.stringify(body.questions)).not.toContain('Alice:')
    expect(JSON.stringify(body.questions)).not.toContain(memoryBlock)
    expect(ai.generateText).not.toHaveBeenCalled()
    expect(common.recordMetric).toHaveBeenCalledTimes(1)
    expect(common.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'reply_gate',
        source: 'agentic',
        chatId: 777,
        success: true,
      }),
    )
  })

  test.each([
    [0, 1, true],
    [0.49, 0.51, true],
    [0, 0.5, false],
    [0, 0, false],
    [0.5, 1, false],
    [1, 1, false],
  ] as const)(
    'risk %s and engagement %s yield %s',
    async (cyber, engage, expected) => {
      send.mockResolvedValueOnce(response(cyber, engage))
      await expect(classify(message.text!)).resolves.toBe(expected)
      expect(send).toHaveBeenCalledTimes(1)
      expect(ai.generateText).not.toHaveBeenCalled()
    },
  )

  test.each([
    [{ type: 'refusal', name: 'cyber_abuse' }, reply(1)],
    [risk(0), { type: 'refusal', name: 'should_reply' }],
    [{ type: 'refusal', name: null }, reply(1)],
    [risk(0), { type: 'refusal', name: null }],
  ])('a refusal from either predicate blocks engagement', async (a, b) => {
    send.mockResolvedValueOnce(Response.json({ answers: [a, b] }))
    await expect(classify(message.text!)).resolves.toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    expect(common.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({ success: true }),
    )
    expect(ai.generateText).not.toHaveBeenCalled()
  })

  test.each([
    { answers: [] },
    { answers: [reply(1)] },
    { answers: [risk(0)] },
    { answers: [reply(0), risk(1)] },
    { answers: [risk(0), risk(1)] },
    { answers: [risk(0), reply(1), reply(1)] },
    { answers: [risk(-1), reply(1)] },
    { answers: [risk(0), reply(1.1)] },
    {
      answers: [
        risk(0),
        { type: 'predicate', name: 'should_reply', probability: '1' },
      ],
    },
  ])('rejects invalid or mismatched scores %j', async (body) => {
    send.mockResolvedValueOnce(Response.json(body))
    await expect(classify(message.text!)).resolves.toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    expect(common.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({ success: false }),
    )
  })

  test.each([429, 503])(
    'retries HTTP %s once with both questions and the original deadline',
    async (status) => {
      send
        .mockResolvedValueOnce(new Response(null, { status }))
        .mockResolvedValueOnce(response(0, 1))
      await expect(classify(message.text!)).resolves.toBe(true)
      expect(send).toHaveBeenCalledTimes(2)
      expect(request(1).body).toEqual(request().body)
      expect(request(1).options?.signal).toBe(request().options?.signal)
      expect(common.recordMetric).toHaveBeenCalledTimes(1)
      expect(ai.generateText).not.toHaveBeenCalled()
    },
  )

  test('skips a retry that would outlast the gate deadline', async () => {
    send.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
    )
    await expect(classify(message.text!)).resolves.toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
  })

  test('stops after the second transient failure', async () => {
    send.mockResolvedValue(new Response(null, { status: 503 }))
    await expect(classify(message.text!)).resolves.toBe(false)
    expect(send).toHaveBeenCalledTimes(2)
    expect(ai.generateText).not.toHaveBeenCalled()
  })

  test('does not retry a timeout, client error or malformed response', async () => {
    send
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response('invalid json'))
    for (let i = 1; i <= 4; i++) {
      await expect(classify(message.text!)).resolves.toBe(false)
      expect(send).toHaveBeenCalledTimes(i)
      expect(common.recordMetric).toHaveBeenCalledTimes(i)
    }
    expect(ai.generateText).not.toHaveBeenCalled()
  })

  test('distinguishes a reply to a captionless photo from a standalone message', async () => {
    const text = 'бот, его вставь'
    await classify(text)
    expect(request().input.repliedToMessage).toBeUndefined()
    send.mockResolvedValueOnce(response(0, 1))
    await classify(text, {
      from: { id: 99, is_bot: false },
      photo: [{ file_id: 'photo' }],
    })
    expect(request(1).input.repliedToMessage).toBe('[No message text]')
    expect(request(1).input.isReplyToOurBot).toBe(false)
  })

  test('gates a private forward with a third-party bot caption separately from its reply', async () => {
    const forwarded = {
      chat: { id: 123, type: 'private' },
      video: { file_id: 'clip' },
      forward_origin: { type: 'user' },
      caption: 'Рад был помочь! Ваш, @SaveAsBot',
    } as unknown as Message
    await expect(
      shouldEngageWithMessage({
        message: forwarded,
        hasMedia: true,
        textContent: forwarded.caption!,
        botInfo: OUR_BOT,
      }),
    ).resolves.toBe(false)
    expect(request().input).toMatchObject({
      forwarded: true,
      hasMedia: true,
      currentRequest: forwarded.caption,
    })
    send.mockResolvedValueOnce(response(0, 1))
    await expect(classify('бот, что она говорит?', forwarded)).resolves.toBe(
      true,
    )
    expect(request(1).input).toMatchObject({
      forwarded: false,
      currentRequest: 'бот, что она говорит?',
    })
  })

  test.each(['video', 'video_note', 'voice'])(
    'gates captionless private %s',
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
      expect(request().input).toMatchObject({
        hasMedia: true,
        currentRequest: '[media without text]',
      })
    },
  )

  test('keeps replies to other bots distinct', async () => {
    await classify('some text', { from: { is_bot: true, id: 999999 } })
    expect(request().input).toMatchObject({
      isReplyToAnotherBot: true,
      isReplyToOurBot: false,
    })
  })

  test('leaves quoted handles, direct mentions and short reactions to the classifier', async () => {
    const quoted = 'нашёл подпись «@testbot»'
    const direct = '@testbot, это правда?'
    await expect(classify(quoted)).resolves.toBe(false)
    send.mockResolvedValueOnce(response(0, 1))
    await expect(classify(direct)).resolves.toBe(true)
    send.mockResolvedValueOnce(response())
    await expect(classify('ахха', botReply)).resolves.toBe(false)
    expect(request().input.currentRequest).toBe(quoted)
    expect(request(1).input.currentRequest).toBe(direct)
    expect(request(2).input.isReplyToOurBot).toBe(true)
    expect(request().rules).toBe(request(1).rules)
    expect(request(2).rules).toContain(
      'Reactions, laughter, praise, thanks and side comments do not.',
    )
  })

  test('retains the guidance for ambiguous group text and vocatives', async () => {
    await classify('Придумала тебе развлечение')
    const { rules } = request()
    expect(rules).toContain('Second-person words')
    expect(rules).toContain('"Придумала тебе развлечение" -> IGNORE')
    expect(rules).toContain('"хочу ландшафтный дизайн нагенерить" -> IGNORE')
    expect(rules).toContain('A natural-language vocative such as "бот, ..."')
    expect(rules).toContain('The vocative can stand anywhere in the message')
  })
})
