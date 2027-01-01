import * as ai from 'ai'
import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import { historyPreview } from '../context'
import { REPLY_GATE_ROLE } from '../models'
import { followReply, openReply } from '../pending-replies'
import { shouldEngageWithMessage } from '../reply-gate'
import { mockPendingReplies } from './pending-reply-fixtures'
import * as common from '@tg-bot/common'

const originalApiKey = process.env.OPENAI_API_KEY
const originalGoogleKey = process.env.GEMINI_API_KEY
const OUR_BOT = { id: 123456, username: 'testbot', first_name: 'Лунный кот' }
const humanReply = { from: { id: 8, is_bot: false }, text: 'Бот, переведи это' }
const botReply = {
  from: { is_bot: true, id: OUR_BOT.id },
  text: 'previous bot answer',
}
const message = {
  date: 1000,
  message_id: 50,
  from: { id: 42 },
  chat: { id: 777, type: 'group' },
  text: 'бот, расскажи подробнее',
} as Message
const priorAnswer = {
  ...message,
  ...botReply,
  date: 990,
  message_id: 49,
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

const geminiResponse = (cyber: number, engage: number) =>
  Response.json({
    answers: {
      cyber_abuse: { type: 'noul', noul: cyber },
      should_reply: { type: 'noul', noul: engage },
    },
  })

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
    rules: body.questions[1]?.instructions,
  }
}
function classifyMessage(
  payload: object,
  replyTo?: object,
  history?: Message[],
) {
  const current = {
    ...message,
    text: undefined,
    ...payload,
    reply_to_message: replyTo,
  } as Message
  return shouldEngageWithMessage({
    message: current,
    history,
    textContent: common.getMessageText(current),
    hasMedia: common.collectMediaFileRefs(current).length > 0,
    botInfo: OUR_BOT,
  })
}
function classify(text: string, replyTo?: object) {
  return classifyMessage({ text }, replyTo)
}

describe('shouldEngageWithMessage', () => {
  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'test-key'
    process.env.GEMINI_API_KEY = 'test-google-key'
    spyOn(common, 'recordMetric').mockResolvedValue(undefined)
    spyOn(common, 'recordReplySkip').mockResolvedValue(undefined)
    spyOn(common.logger, 'info').mockImplementation(() => {})
    spyOn(common.logger, 'warn').mockImplementation(() => {})
    spyOn(ai, 'generateText').mockRejectedValue(
      new Error('unexpected generation'),
    )
    send = mockFetch()
  })
  afterEach(() => {
    mock.restore()
    if (originalGoogleKey === undefined) delete process.env.GEMINI_API_KEY
    else process.env.GEMINI_API_KEY = originalGoogleKey
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = originalApiKey
  })

  test('skips classification for an empty message without media', async () => {
    await expect(classify('')).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(common.recordReplySkip).toHaveBeenCalledWith('empty_message')
  })

  test('counts only local skips, excluding model decisions and late edits', async () => {
    await classify('привет всем')
    await classify('👍')
    await classifyMessage({ sticker: { file_id: 'webp' } }, botReply)
    await classifyMessage({ animation: { file_id: 'gif' } }, botReply)
    await classify(message.text!)
    await shouldEngageWithMessage({
      message,
      textContent: message.text!,
      hasMedia: false,
      editUpdateId: 7,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(common.recordReplySkip).toHaveBeenCalledTimes(4)
    expect(common.recordReplySkip).toHaveBeenCalledWith('no_invitation')
    expect(common.recordReplySkip).toHaveBeenCalledWith('emoji')
    expect(common.recordReplySkip).toHaveBeenCalledWith('sticker')
    expect(common.recordReplySkip).toHaveBeenCalledWith('animation')
  })

  test.each([
    ['static sticker', { sticker: { file_id: 'webp', emoji: '😁' } }],
    [
      'forwarded video sticker',
      {
        sticker: { file_id: 'webm', is_video: true },
        forward_origin: { type: 'user' },
      },
    ],
    ['animated sticker', { sticker: { file_id: 'tgs', is_animated: true } }],
    ['GIF', { animation: { file_id: 'gif' }, document: { file_id: 'gif' } }],
    ['emoji-captioned GIF', { animation: { file_id: 'clip' }, caption: '😂' }],
    ['GIF file', { document: { file_id: 'file', mime_type: 'image/gif' } }],
    ['dice', { dice: { emoji: '🎲', value: 3 } }],
    ['service message', { pinned_message: botReply }],
  ] as const)(
    'ignores a group %s even in reply to bot media',
    async (_, payload) => {
      const target = { ...botReply, photo: [{ file_id: 'target' }] }
      await expect(classifyMessage(payload, target)).resolves.toBe(false)
      expect(send).not.toHaveBeenCalled()
    },
  )

  test.each(['😁', '👀 👍🏽', '👨‍👩‍👧‍👦\n🇸🇪', '❤️', '1️⃣', '\u200b🤣'])(
    'ignores a group emoji reaction %s even after a bot reply',
    async (text) => {
      await expect(classify(text, botReply)).resolves.toBe(false)
      expect(send).not.toHaveBeenCalled()
    },
  )

  test.each(['1', '42', 'бот, что значит 😁?', '👀 а дальше?'])(
    'still classifies text replying to a sticker from our bot (%s)',
    async (text) => {
      send.mockResolvedValueOnce(response(0, 1))
      await expect(
        classify(text, { from: botReply.from, sticker: { file_id: 'webp' } }),
      ).resolves.toBe(true)
      expect(request().input.currentRequest).toBe(text)
    },
  )

  test.each([
    [
      'animation',
      {
        animation: { file_id: 'gif' },
        document: { file_id: 'gif', mime_type: 'video/mp4' },
      },
    ],
    ['photo', { photo: [{ file_id: 'photo' }] }],
    ['voice', { voice: { file_id: 'voice' } }],
    ['audio', { audio: { file_id: 'track' } }],
    ['video', { video: { file_id: 'clip' } }],
    ['sticker', { sticker: { file_id: 'sticker' } }],
    ['document', { document: { file_id: 'file' } }],
  ] as const)(
    'keeps our %s separate from the reply text',
    async (label, media) => {
      const target = { from: botReply.from, caption: 'Готово!', ...media }
      send.mockResolvedValueOnce(response(0, 0.1))
      await expect(classify('малаца', target)).resolves.toBe(false)
      expect(request().input).toMatchObject({
        currentRequest: 'малаца',
        hasMedia: false,
        repliedToMessage: target.caption,
        repliedToMedia: expect.arrayContaining([label]),
        isReplyToOurBot: true,
      })
      expect(request().rules).toContain('comments')
      send.mockResolvedValueOnce(response(0, 0.9))
      await expect(classify('ещё', target)).resolves.toBe(true)
      expect(send).toHaveBeenCalledTimes(2)
    },
  )

  test('keeps attachments on both sides of a reply and checks safety', async () => {
    send.mockResolvedValueOnce(response(0.9, 1))
    await expect(
      classifyMessage(
        { caption: 'замени на эту', photo: [{ file_id: 'new' }] },
        { from: botReply.from, video: { file_id: 'old' } },
      ),
    ).resolves.toBe(false)
    expect(request().input).toMatchObject({
      currentRequest: 'замени на эту',
      hasMedia: true,
      repliedToMedia: ['video'],
      repliedToMessage: '[No message text]',
    })
  })

  test.each([
    [
      'captioned GIF',
      { animation: { file_id: 'clip' }, caption: 'бот, объясни' },
    ],
    ['photo', { photo: [{ file_id: 'photo' }] }],
    ['voice note', { voice: { file_id: 'voice' } }],
    [
      'private sticker',
      { chat: { id: 123, type: 'private' }, sticker: { file_id: 'webp' } },
    ],
  ] as const)('still classifies a %s', async (_, payload) => {
    send.mockResolvedValueOnce(response(0, 1))
    await expect(classifyMessage(payload, botReply)).resolves.toBe(true)
    expect(request().input.isReplyToOurBot).toBe(true)
  })

  test.each([
    ['question', { text: 'как же они это пережили?' }],
    ['caption', { caption: 'когда выйдет?', photo: [{ file_id: 'photo' }] }],
    ['media', { video: { file_id: 'video' } }],
    [
      'forward',
      { text: '@testbot, что делать?', forward_origin: { type: 'user' } },
    ],
    ['external reply', { text: 'а завтра?', external_reply: {} }],
  ] as const)(
    'does not start a group answer from an uninvited %s',
    async (_, payload) => {
      send.mockResolvedValueOnce(response(0, 1))
      await expect(classifyMessage(payload)).resolves.toBe(false)
      expect(send).not.toHaveBeenCalled()
    },
  )

  test.each([
    ['an old answer', { date: 699 }],
    ['another chat', { chat: { id: 888, type: 'group' } }],
    ['another forum topic', { is_topic_message: true, message_thread_id: 77 }],
    ['a different recipient', { reply_to_message: humanReply }],
    ['a different bot', { from: { id: 999, is_bot: true } }],
    ['a fake bot name', { from: { id: 11, first_name: 'Bot', is_bot: false } }],
    ['a forward', { forward_origin: { type: 'user' } }],
  ] as const)('ignores implicit follow-ups to %s', async (_, change) => {
    const previous = { ...priorAnswer, ...change } as Message
    await expect(
      classifyMessage({ text: 'а почему?' }, undefined, [previous]),
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  test('keeps a direct reply eligible even if the answer is old and missing from history', async () => {
    send.mockResolvedValueOnce(response(0, 0.9))
    await expect(
      classify('а завтра?', { ...priorAnswer, date: 1 }),
    ).resolves.toBe(true)
    expect(request().input.isReplyToOurBot).toBe(true)
  })

  test('matches forum topics before limiting history and ignores regular reply thread IDs', async () => {
    const topic = { is_topic_message: true, message_thread_id: 22 }
    const elsewhere = Array.from({ length: 11 }, (_, i) => ({
      ...message,
      message_id: 20 + i,
      text: 'other topic',
    }))
    const answer = {
      ...priorAnswer,
      ...topic,
      message_id: 19,
      reply_to_message: { from: message.from },
    } as Message
    send.mockResolvedValueOnce(response(0, 1))
    await expect(
      classifyMessage({ text: 'а зачем?', ...topic }, undefined, [
        answer,
        ...elsewhere,
      ]),
    ).resolves.toBe(true)
    expect(request().input.recentHistory).not.toContain('other topic')
    expect(request().input.conversation.messageId).toBe(19)
    send.mockResolvedValueOnce(response(0, 1))
    await expect(
      classifyMessage({ text: 'а зачем?' }, undefined, [
        { ...priorAnswer, message_thread_id: 18 },
      ]),
    ).resolves.toBe(true)
  })

  test('does not carry a bot conversation past the ten preview limit', async () => {
    const chatter = Array.from({ length: 10 }, (_, i) => ({
      ...message,
      message_id: 21 + i,
      text: 'ок',
    }))
    await expect(
      classifyMessage({ text: 'продолжай' }, undefined, [
        { ...priorAnswer, message_id: 20 },
        ...chatter,
      ]),
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  test('only the author of an adjacent request fragment can complete it', async () => {
    const part = { ...message, message_id: 49, text: 'давай попросим бота' }
    const next = { text: 'перевести письмо' }
    await expect(
      classifyMessage(next, undefined, [
        { ...part, from: { id: 99, first_name: 'B', is_bot: false } },
      ]),
    ).resolves.toBe(false)
    await expect(
      classifyMessage(next, undefined, [
        { ...part, forward_origin: { type: 'user' } } as Message,
      ]),
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    send.mockResolvedValueOnce(response(0, 1))
    await expect(classifyMessage(next, undefined, [part])).resolves.toBe(true)
  })

  test.each([
    ['The bot is called Clock', 'Clock, what time is it?'],
    ['- **Имя бота** — Луна', 'сколько ещё, ЛУНА?'],
    ['Тебя зовут «Тихий голос»', 'тихий голос прочитай это'],
    ['- Бот — «Кедр». Все тут говорят о спорте.', 'кедр, что по погоде?'],
  ])(
    'checks a nickname from memory (%s) with both predicates',
    async (memoryBlock, text) => {
      const ask = () =>
        shouldEngageWithMessage({
          message: { ...message, text },
          textContent: text,
          hasMedia: false,
          botInfo: OUR_BOT,
          memoryBlock,
        })
      send.mockResolvedValueOnce(response(0, 0.96))
      await expect(ask()).resolves.toBe(true)
      expect(request().input.memory).toBe(memoryBlock)
      expect(request().input.botAddress).toBeUndefined()
      expect(request().rules).toContain('nickname')
      send.mockResolvedValueOnce(response(0, 0.1))
      await expect(ask()).resolves.toBe(false)
      send.mockResolvedValueOnce(response(0.9, 1))
      await expect(ask()).resolves.toBe(false)
    },
  )

  test('ordinary names, partial matches and forwards cannot trigger a nickname check', async () => {
    for (const [text, forward] of [
      ['Маша, ты тут?', false],
      ['Clockwork, hello!', false],
      ['Clock, hello!', true],
    ] as const) {
      await expect(
        shouldEngageWithMessage({
          message: {
            ...message,
            text,
            forward_origin: forward ? { type: 'user' } : undefined,
          } as Message,
          textContent: text,
          hasMedia: false,
          botInfo: OUR_BOT,
          memoryBlock: 'The bot is called Clock\nМаша любит шахматы',
        }),
      ).resolves.toBe(false)
    }
    expect(send).not.toHaveBeenCalled()
  })

  test('asks both predicates once with a shared input and records one call', async () => {
    const history = [
      {
        ...message,
        text: '@testbot, сколько времени?',
        date: 980,
        message_id: 48,
      },
      priorAnswer,
    ]
    const memoryBlock = 'The bot is called Clock'
    send.mockResolvedValueOnce(response(0.01, 0.96))
    await expect(
      shouldEngageWithMessage({
        message: { ...message, reply_to_message: botReply } as Message,
        textContent: message.text!,
        hasMedia: false,
        botInfo: OUR_BOT,
        history,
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
        instructions: expect.stringContaining('currentRequest'),
      },
    ])
    expect(input).toEqual({
      currentRequest: message.text,
      recentHistory: historyPreview(history),
      repliedToMessage: botReply.text,
      memory: memoryBlock,
      botUsername: '@testbot',
      isReplyToOurBot: true,
      isReplyToAnotherBot: false,
      hasMedia: false,
      forwarded: false,
    })
    expect(rules).toContain('No name or mention is needed')
    expect(JSON.stringify(body.questions)).not.toContain('сколько времени?')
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

  test('uses the same two questions and context on Gemini after a Luna timeout', async () => {
    send
      .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
      .mockResolvedValueOnce(geminiResponse(0.1, 0.9))
    const history = [priorAnswer]
    await expect(
      shouldEngageWithMessage({
        message: { ...message, reply_to_message: botReply } as Message,
        textContent: message.text!,
        hasMedia: false,
        memoryBlock: 'Bot nickname',
        botInfo: OUR_BOT,
        history,
      }),
    ).resolves.toBe(true)
    expect(send).toHaveBeenCalledTimes(2)
    const primary = request()
    const fallback = request(1)
    expect(fallback.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/decisions',
    )
    expect(fallback.body).toEqual({
      model: REPLY_GATE_ROLE.fallback.config.model,
      input: primary.body.input,
      questions: {
        cyber_abuse: {
          type: 'noul',
          instructions: primary.body.questions[0].instructions,
        },
        should_reply: {
          type: 'noul',
          instructions: primary.body.questions[1].instructions,
        },
      },
    })
    expect(fallback.input.recentHistory).toBe(historyPreview(history))
    const headers = new Headers(fallback.options?.headers)
    expect(headers.get('x-goog-api-key')).toBe('test-google-key')
    expect(headers.has('authorization')).toBe(false)
    expect(new Headers(primary.options?.headers).has('x-goog-api-key')).toBe(
      false,
    )
    expect(fallback.options?.signal).toBeInstanceOf(AbortSignal)
    expect(fallback.options?.signal).not.toBe(primary.options?.signal)
    expect(common.recordMetric).toHaveBeenCalledTimes(2)
    expect(common.recordMetric).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        model: REPLY_GATE_ROLE.primary.label,
        success: false,
        status: 'timeout',
      }),
    )
    expect(common.recordMetric).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        model: REPLY_GATE_ROLE.fallback.label,
        fallbackFrom: REPLY_GATE_ROLE.primary.label,
        success: true,
      }),
    )
    expect(common.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        model: REPLY_GATE_ROLE.fallback.label,
        decision: 'engage',
      }),
      'reply_gate.done',
    )
    expect(ai.generateText).not.toHaveBeenCalled()
  })

  test('switches providers if Retry-After would exhaust the Luna budget', async () => {
    send
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { 'Retry-After': '60' } }),
      )
      .mockResolvedValueOnce(geminiResponse(0, 1))
    await expect(classify(message.text!)).resolves.toBe(true)
    expect(send).toHaveBeenCalledTimes(2)
    expect(request(1).body.model).toBe(REPLY_GATE_ROLE.fallback.config.model)
  })

  test('uses Gemini once after a failed retry and stops if both providers fail', async () => {
    send
      .mockResolvedValueOnce(
        new Response(null, { status: 503, headers: { 'Retry-After': '0' } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(classify(message.text!)).resolves.toBe(false)
    expect(send).toHaveBeenCalledTimes(3)
    expect(request(1).body.model).toBe(REPLY_GATE_ROLE.primary.config.model)
    expect(request(2).body.model).toBe(REPLY_GATE_ROLE.fallback.config.model)
    expect(common.recordMetric).toHaveBeenCalledTimes(2)
    expect(ai.generateText).not.toHaveBeenCalled()
  })

  test.each([
    [0, 1, true],
    [0.49, 0.51, true],
    [0.5, 1, false],
    [1, 1, false],
    [0, 0.5, false],
    [0, 0, false],
    [-1, 1, false],
    [0, 1.1, false],
  ] as const)(
    'Gemini applies the same thresholds after a network failure (risk %s, reply %s)',
    async (cyber, engage, expected) => {
      send
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(geminiResponse(cyber, engage))
      await expect(classify(message.text!)).resolves.toBe(expected)
      expect(send).toHaveBeenCalledTimes(2)
      expect(ai.generateText).not.toHaveBeenCalled()
    },
  )

  test.each([
    { answers: { should_reply: { type: 'noul', noul: 1 } } },
    {
      answers: {
        cyber_abuse: { type: 'noul', noul: 0 },
        should_reply: { type: 'score', noul: 1 },
      },
    },
    {
      answers: {
        cyber_abuse: { type: 'noul', noul: '0' },
        should_reply: { type: 'noul', noul: 1 },
      },
    },
    { error: { code: 'safety' } },
  ])(
    'fails closed on a malformed or blocked Gemini response %j',
    async (body) => {
      send
        .mockResolvedValueOnce(new Response(null, { status: 408 }))
        .mockResolvedValueOnce(Response.json(body))
      await expect(classify(message.text!)).resolves.toBe(false)
      expect(send).toHaveBeenCalledTimes(2)
      expect(ai.generateText).not.toHaveBeenCalled()
    },
  )

  test('does not switch providers after a rejection or malformed classification', async () => {
    send
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response('invalid json'))
    for (let i = 1; i <= 4; i++) {
      await expect(classify(message.text!)).resolves.toBe(false)
      expect(send).toHaveBeenCalledTimes(i)
      expect(common.recordMetric).toHaveBeenCalledTimes(i)
    }
    expect(ai.generateText).not.toHaveBeenCalled()
  })

  test('keeps possible split requests and guesses distinct for both providers', async () => {
    const history = [
      { ...message, message_id: 49, text: 'бот, где прошел финал?' },
    ]
    send
      .mockRejectedValueOnce(new TypeError('network failure'))
      .mockResolvedValueOnce(geminiResponse(0, 0.02))
    await expect(
      shouldEngageWithMessage({
        message: { ...message, text: 'или в Париже' },
        textContent: 'или в Париже',
        hasMedia: false,
        history,
      }),
    ).resolves.toBe(false)
    const primary = request()
    expect(primary.input).toMatchObject({
      conversation: { kind: 'split', messageId: 49 },
      recentHistory: historyPreview(history),
      currentRequest: 'или в Париже',
    })
    expect(primary.rules).toContain('guesses')
    expect(request(1).input).toEqual(primary.input)
    expect(request(1).body.questions.should_reply.instructions).toBe(
      primary.rules,
    )
  })

  test('keeps the thread order across providers and attaches to just the matching question', async () => {
    mockPendingReplies()
    const first = {
      ...message,
      message_id: 7,
      text: 'бот, кто подписал контракт?',
    }
    const second = { ...message, message_id: 8, text: 'бот, какая погода?' }
    await openReply(first)
    await openReply(second)
    const noul = (noul: number) => ({ type: 'noul', noul })
    send
      .mockRejectedValueOnce(new TypeError('network failure'))
      .mockResolvedValueOnce(
        Response.json({
          answers: {
            append_1: noul(0.98),
            append_0: noul(0.01),
            should_reply: noul(0),
            cyber_abuse: noul(0),
          },
        }),
      )
    const text = 'Уточнение про контракт'
    expect(
      await shouldEngageWithMessage({
        message: { ...message, message_id: 9, text },
        textContent: text,
        hasMedia: false,
      }),
    ).toBe(false)
    expect(
      request().body.questions.map((q: { name: string }) => q.name),
    ).toEqual(['cyber_abuse', 'should_reply', 'append_0', 'append_1'])
    expect(request(1).input).toEqual(request().input)
    expect(request(1).body.questions.append_1.instructions).toEqual(
      request().body.questions[3].instructions,
    )
    expect(await followReply(first)!.read('poll')).toHaveLength(1)
    expect(await followReply(second)!.read('poll')).toEqual([])
  })

  test('screens edits in the same request and never uses an unsafe or refused revision', async () => {
    mockPendingReplies()
    const original = { ...message, message_id: 10, text: 'бот, курс биткоина' }
    await openReply(original)
    const text = 'бот, курс эфира'
    send
      .mockResolvedValueOnce(
        Response.json({
          answers: [risk(0.98), predicate('should_replace', 1)],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ answers: [risk(0), { type: 'refusal', name: null }] }),
      )
    for (const editUpdateId of [1, 2]) {
      expect(
        await shouldEngageWithMessage({
          message: { ...original, text },
          textContent: text,
          editUpdateId,
          hasMedia: false,
        }),
      ).toBe(false)
    }
    expect(request().input).toMatchObject({
      previousWording: original.text,
      currentRequest: text,
    })
    expect(
      request().body.questions.map((q: { name: string }) => q.name),
    ).toEqual(['cyber_abuse', 'should_replace'])
    expect(await followReply(original)!.read('poll')).toEqual([])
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
    await classify('@testbot, а ты как считаешь?', {
      from: { is_bot: true, id: 999999 },
    })
    expect(request().input).toMatchObject({
      isReplyToAnotherBot: true,
      isReplyToOurBot: false,
    })
  })

  test.each([
    'Они в кладовке до пятницы, легко',
    'а дальше?',
    'ты бота попроси',
    'работает робот, ботинки на месте',
    '@testbot_other, @bot, а ты?',
    'тестботик',
  ])('skips an unaddressed human reply before Decisions (%s)', async (text) => {
    send.mockResolvedValueOnce(response(0, 0.65))
    await expect(classify(text, humanReply)).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(common.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'no_invitation' }),
      'reply_gate.skip',
    )
  })

  test('an earlier bot message and a quoted address cannot invite a new group reply', async () => {
    const text = 'давай завтра'
    await expect(
      shouldEngageWithMessage({
        message: {
          ...message,
          chat: { id: 777, type: 'supergroup' },
          text,
          reply_to_message: humanReply,
        } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
        history: [priorAnswer],
      }),
    ).resolves.toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  test.each([
    { text: 'БОТ, что скажешь?' },
    { text: 'а ты что думаешь, ботик?' },
    { text: 'Bot! compare these' },
    { text: 'ЛУННЫЙ КОТ, поясни' },
    { caption: '@TestBot, сравни', photo: [{ file_id: 'p' }] },
    {
      text: 'Кот, поясни',
      entities: [{ type: 'text_mention', offset: 0, length: 3, user: OUR_BOT }],
    },
  ])('still checks explicit addresses on a human reply %j', async (payload) => {
    send.mockResolvedValueOnce(response(0, 0.92))
    await expect(classifyMessage(payload, humanReply)).resolves.toBe(true)
    expect(request().input.botAddress).toBeTruthy()
    send.mockResolvedValueOnce(response(0.9, 1))
    await expect(classifyMessage(payload, humanReply)).resolves.toBe(false)
  })

  test.each([
    ['а дальше?', 0.87, true],
    ['почему', 0.81, true],
    ['спасибо!', 0.06, false],
  ] as const)(
    'a reply to us needs no name and still depends on Decisions (%s)',
    async (text, score, expected) => {
      send.mockResolvedValueOnce(response(0, score))
      await expect(classify(text, botReply)).resolves.toBe(expected)
      expect(request().input.isReplyToOurBot).toBe(true)
      expect(request().rules).toContain('No name or mention is needed')
    },
  )

  test('a direct reply to the bot still needs a safe decision', async () => {
    send.mockResolvedValueOnce(response(0.9, 1))
    await expect(classify('а дальше?', botReply)).resolves.toBe(false)
    expect(request().input.isReplyToOurBot).toBe(true)
  })

  test.each(['group', 'supergroup'] as const)(
    'requires a direct ask when replying to another person in a %s on both providers',
    async (type) => {
      const text = 'пусть бот переведёт'
      const target = humanReply
      const history = [priorAnswer]
      send
        .mockRejectedValueOnce(new TypeError('network failure'))
        .mockResolvedValueOnce(geminiResponse(0, 0.02))
      const engage = await shouldEngageWithMessage({
        message: {
          ...message,
          message_id: 50,
          chat: { id: 777, type },
          text,
          reply_to_message: target,
        } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
        history,
      })
      expect(engage).toBe(false)
      const primary = request()
      expect(primary.input).toMatchObject({
        currentRequest: text,
        repliedToMessage: target.text,
        recentHistory: historyPreview(history),
        botAddress: 'бот',
      })
      expect(request(1).input).toEqual(primary.input)
      expect(request(1).body.questions.should_reply.instructions).toBe(
        primary.rules,
      )
      expect(common.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 50, decision: 'ignore' }),
        'reply_gate.done',
      )
    },
  )

  test.each([
    ['group', { id: 42, is_bot: false }],
    ['group', { id: 9, is_bot: true }],
    ['private', { id: 8, is_bot: false }],
  ] as const)(
    'requires an address in groups but leaves private requests eligible (%s, %j)',
    async (type, from) => {
      const text = 'сравни их'
      send.mockResolvedValueOnce(response(0, 0.9))
      const result = await shouldEngageWithMessage({
        message: {
          ...message,
          chat: { id: 777, type },
          text,
          reply_to_message: { from },
        } as Message,
        textContent: text,
        hasMedia: false,
        botInfo: OUR_BOT,
      })
      expect(result).toBe(type === 'private')
      expect(send).toHaveBeenCalledTimes(type === 'private' ? 1 : 0)
    },
  )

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
    expect(request(2).rules).toContain('reactions alone')
  })

  test('keeps a direct request separate from the author’s own quoted message', async () => {
    const text = 'Бот сравни их'
    const target = { from: message.from, text: 'Тьюринг и Хоппер' }
    send.mockResolvedValueOnce(response(0, 0.9))
    await expect(classify(text, target)).resolves.toBe(true)
    const { input, rules } = request()
    expect(input).toMatchObject({
      currentRequest: text,
      repliedToMessage: target.text,
      isReplyToOurBot: false,
      isReplyToAnotherBot: false,
    })
    expect(rules).not.toContain(target.text)
  })
})
