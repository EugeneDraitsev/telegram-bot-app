import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import * as tools from '../../tools'
import { marketQuoteTool } from '../../tools/market-quote.tool'
import { runAgenticLoop } from '../agentic-loop'
import * as commandSafety from '../command-safety'
import * as decisions from '../decisions'
import * as delivery from '../delivery'
import { CHAT_ROLE } from '../models'
import {
  appendUpdate,
  findPendingReplies,
  followReply,
  openReply,
} from '../pending-replies'
import * as gate from '../reply-gate'
import {
  createMessage,
  createModelResult,
  mockModel,
  setupAgentLoop,
  tool,
  toolCall,
} from './agent-loop-fixtures'
import { mockPendingReplies } from './pending-reply-fixtures'
import { createApi } from './telegram-api'
import * as common from '@tg-bot/common'

const player = createMessage('Бот во скок Майоров подписал контракт и с кем')
const rate = { ...createMessage('Бот какой курс биткоина'), message_id: 12 }
function other(text: string, id = 13) {
  return {
    ...createMessage(text),
    message_id: id,
    from: { id: 99, first_name: 'B', is_bot: false },
  }
}
const accepted = { rawHistory: [], chatMemory: '', memoryBlock: '' }
const generate = (message: Message) =>
  runAgenticLoop(message, createApi(), undefined, undefined, { accepted })
const classify = (message: Message, editUpdateId?: number) =>
  gate.shouldEngageWithMessage({
    message,
    textContent: message.text!,
    hasMedia: false,
    editUpdateId,
  })
function scores(
  replyProbability: number,
  appendProbabilities: (number | null)[],
  cyberSafe = true,
) {
  return {
    replyProbability,
    appendProbabilities,
    cyberRisk: cyberSafe ? 0 : 1,
    cyberSafe,
    model: 'test',
  }
}

describe('pending Telegram replies', () => {
  setupAgentLoop()
  beforeEach(() => {
    mockPendingReplies()
    spyOn(gate, 'shouldEngageWithMessage').mockRestore()
    spyOn(decisions, 'requestDecisions').mockResolvedValue(undefined)
  })

  test('keeps parallel replies separate when another participant clarifies one and the author edits the other', async () => {
    await openReply(player)
    await openReply(rate)
    const decide = spyOn(decisions, 'requestDecisions')
      .mockResolvedValueOnce(scores(0.98, [0.01, 0.98]))
      .mockResolvedValueOnce(scores(0.99, []))
    const detail = other(
      'Уточнение про Майорова: это Алексей, его первый контракт с академией',
    )
    expect(await classify(detail)).toBe(false)
    expect(await classify({ ...rate, text: 'Бот какой курс эфира' }, 91)).toBe(
      false,
    )
    expect(
      JSON.parse(decide.mock.calls[0][0].input).pendingReplies.map(
        (r: { request: string }) => r.request,
      ),
    ).toEqual([rate.text, player.text])
    expect(decide.mock.calls[1][0]).toMatchObject({ editing: true })
    const both = Promise.withResolvers<void>()
    const inputs: string[] = []
    mockModel().mockImplementation(async ({ messages }) => {
      const text = JSON.stringify(messages)
      inputs.push(text)
      if (inputs.length === 2) both.resolve()
      await both.promise
      return createModelResult({
        text: text.includes('Майоров') ? 'player' : 'rate',
      })
    })
    await Promise.all([generate(player), generate(rate)])
    expect(inputs).toHaveLength(2)
    expect(inputs.find((t) => t.includes('Майоров'))).toContain('академией')
    expect(inputs.find((t) => t.includes('Майоров'))).not.toContain('эфира')
    expect(inputs.find((t) => t.includes('биткоина'))).toContain('эфира')
    expect(inputs.find((t) => t.includes('биткоина'))).not.toContain(
      'академией',
    )
    expect(delivery.sendResponses).toHaveBeenCalledTimes(2)
    for (const [replyToMessageId, text] of [
      [10, 'player'],
      [12, 'rate'],
    ]) {
      expect(delivery.sendResponses).toHaveBeenCalledWith(
        expect.objectContaining({
          replyToMessageId,
          responses: [{ type: 'text', text }],
        }),
      )
    }
    expect(await findPendingReplies(detail)).toEqual([])
  })

  test('rechecks the draft before sending and uses the latest edit only once', async () => {
    await openReply(rate)
    const updated = { ...rate, text: 'Бот какой курс эфира' }
    const decide = spyOn(decisions, 'requestDecisions').mockResolvedValue(
      scores(1, []),
    )
    const model = mockModel()
      .mockImplementationOnce(async () => {
        await classify(updated, 89)
        await classify(updated, 89)
        return createModelResult({ text: 'BTC' })
      })
      .mockResolvedValueOnce(createModelResult({ text: 'ETH' }))
    await generate(rate)
    expect(model).toHaveBeenCalledTimes(2)
    expect(decide).toHaveBeenCalledTimes(1)
    expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        replyToMessageId: 12,
        responses: [{ type: 'text', text: 'ETH' }],
      }),
    )
    expect(await classify({ ...rate, text: 'next edit' }, 90)).toBe(false)
    expect(decide).toHaveBeenCalledTimes(1)
  })

  test('an edit during ETH lookup can get a fresh ADA quote in the same reply', async () => {
    const request = { ...rate, text: 'Бот какой курс эфира' }
    const edit = { ...rate, text: 'Бот какой курс кардано щас?' }
    await openReply(request)
    spyOn(decisions, 'requestDecisions').mockResolvedValue(scores(1, []))
    spyOn(tools, 'getAgentTools').mockResolvedValue([marketQuoteTool])
    const ticker = (instId: string, last: string) =>
      Response.json({
        code: '0',
        data: [{ instId, last, ts: String(Date.now()) }],
      })
    const fetch = spyOn(globalThis, 'fetch')
      .mockImplementationOnce(
        Object.assign(
          async () => {
            await classify(edit, 91)
            return ticker('ETH-USDT', '1560')
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      )
      .mockResolvedValueOnce(ticker('ADA-USDT', '0.1326'))
    const model = mockModel(
      {
        toolCalls: [
          toolCall('1', 'get_market_quote', { kind: 'crypto', symbol: 'ETH' }),
        ],
      },
      {
        toolCalls: [
          toolCall('2', 'get_market_quote', { kind: 'crypto', symbol: 'ADA' }),
        ],
      },
      'ADA/USDT 0.1326',
    )
    await generate(request)
    expect(
      fetch.mock.calls.map(([url]) =>
        new URL(String(url)).searchParams.get('instId'),
      ),
    ).toEqual(['ETH-USDT', 'ADA-USDT'])
    expect(JSON.stringify(model.mock.calls[1][0].messages)).toContain(edit.text)
    const context = JSON.stringify(model.mock.calls[2][0].messages)
    expect(context).toContain('ADA/USDT')
    expect(context).toContain('0.1326')
    expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        replyToMessageId: request.message_id,
        responses: [{ type: 'text', text: 'ADA/USDT 0.1326' }],
      }),
    )
  })

  test('the model sees the original request, each replacement and the source of a clarification', async () => {
    await openReply(rate)
    spyOn(decisions, 'requestDecisions')
      .mockResolvedValueOnce(scores(1, []))
      .mockResolvedValueOnce(scores(0, [1]))
    const text = 'Бот какой курс эфира'
    await classify({ ...rate, text }, 101)
    await classify(other('Речь про цену в долларах'))
    const model = mockModel('ETH')
    await generate(rate)
    const turns = model.mock.calls[0][0].messages ?? []
    const updates = turns
      .slice(1)
      .map((turn) =>
        JSON.parse(String(turn.content).replace('REQUEST_UPDATE:\n', '')),
      )
    expect(JSON.stringify(turns[0])).toContain(rate.text!)
    expect(updates).toEqual([
      {
        kind: 'edit',
        targetMessageId: 12,
        originalRequest: rate.text,
        previousWording: rate.text,
        currentRequest: text,
        sameAuthor: true,
        sender: rate.from!.first_name,
      },
      {
        kind: 'clarification',
        targetMessageId: 12,
        sourceMessageId: 13,
        originalRequest: rate.text,
        currentRequest: text,
        addedText: 'Речь про цену в долларах',
        sameAuthor: false,
        sender: 'B',
      },
    ])
  })

  test.each(['time', 'iterations', 'model failure'])(
    'closes before forced synthesis after exhausting %s and incorporates any unread edits',
    async (reason) => {
      let now = Date.now()
      spyOn(Date, 'now').mockImplementation(() => now)
      await openReply(rate)
      const [late] = await findPendingReplies(other('цена в долларах'))
      const text = 'Бот какой курс эфира'
      const edit = async () => {
        const [candidate] = await findPendingReplies({ ...rate, text }, 101)
        return appendUpdate(candidate)
      }
      const execute = mock(async () => {
        if (reason === 'time') {
          now += CHAT_ROLE.toolLoopBudgetMs
          await edit()
        }
        return 'data'
      })
      spyOn(tools, 'getAgentTools').mockResolvedValue([tool('lookup', execute)])
      const rounds = reason === 'iterations' ? CHAT_ROLE.maxToolIterations : 1
      const model = mockModel(
        ...Array.from({ length: rounds }, (_, i) => ({
          toolCalls: [toolCall(String(i), 'lookup')],
        })),
      )
      if (reason === 'model failure')
        model.mockImplementationOnce(async () => {
          await edit()
          throw new Error('model unavailable')
        })
      let lateAccepted: boolean | undefined
      model.mockImplementationOnce(async () => {
        lateAccepted = await appendUpdate(late)
        return createModelResult({ text: 'final' })
      })
      await generate(rate)
      const [params, options] = model.mock.calls.at(-1)!
      expect(options.metricName).toBe('finalize')
      expect(params.toolChoice).toBe('none')
      expect(execute).toHaveBeenCalledTimes(rounds)
      if (reason !== 'iterations')
        expect(JSON.stringify(params.messages)).toContain(text)
      expect(lateAccepted).toBe(false)
      expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
    },
  )

  test('a nonterminal search result closes the reply before writing the caption', async () => {
    await openReply(player)
    const [late] = await findPendingReplies(other('уточнение'))
    const search = mock(async () => ({
      result: 'image',
      responses: [
        { type: 'image' as const, url: 'https://example.com/image.jpg' },
      ],
    }))
    spyOn(tools, 'getAgentTools').mockResolvedValue([
      tool('search_image', search),
    ])
    let lateAccepted: boolean | undefined
    mockModel({
      toolCalls: [toolCall('1', 'search_image')],
    }).mockImplementationOnce(async () => {
      lateAccepted = await appendUpdate(late)
      return createModelResult({ text: 'caption' })
    })
    await generate(player)
    expect(search).toHaveBeenCalledTimes(1)
    expect(lateAccepted).toBe(false)
    expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
  })

  test.each([true, false])(
    'keeps edits on queued commands and closes them after the safety decision (allowed=%s)',
    async (allowed) => {
      await openReply(rate, 'q')
      const text = 'Какой курс эфира'
      spyOn(decisions, 'requestDecisions').mockResolvedValue(scores(1, []))
      expect(await classify({ ...rate, text: '/q ' + text }, 101)).toBe(false)
      const safety = spyOn(
        commandSafety,
        'checkCommandSafety',
      ).mockResolvedValue(
        allowed
          ? { allowed, cyberRisk: 0, reason: 'safe' }
          : { allowed, cyberRisk: 1, reason: 'cyber_abuse' },
      )
      const model = mockModel('ETH')
      await runAgenticLoop(rate, createApi(), undefined, undefined, {
        commandName: 'q',
      })
      expect(safety).toHaveBeenCalledTimes(1)
      expect(model).toHaveBeenCalledTimes(allowed ? 1 : 0)
      if (allowed)
        expect(JSON.stringify(model.mock.calls[0][0].messages)).toContain(text)
      expect(await findPendingReplies(other('detail'))).toEqual([])
    },
  )

  test('a late decision cannot recreate a closed task or start a second reply', async () => {
    await openReply(player)
    spyOn(decisions, 'requestDecisions').mockImplementation(async () => {
      await followReply(player)!.read('close-if-current')
      return scores(0.98, [0.99])
    })
    expect(await classify(other('или барса'))).toBe(false)
    expect(await findPendingReplies(other('или барса'))).toEqual([])
  })
  test('ignores guesses during two searches and after delivery, while a direct question remains independent', async () => {
    await openReply(player)
    const decide = spyOn(decisions, 'requestDecisions')
      .mockResolvedValueOnce(scores(0, [0.05]))
      .mockResolvedValueOnce(scores(0.03, [0.15]))
      .mockResolvedValueOnce(scores(0.01, [0.1]))
      .mockResolvedValueOnce(scores(0.99, [0.03]))
    const results: boolean[] = []
    const search = mock(async () => {
      if (!results.length) {
        results.push(
          await classify(other('рм вроде тоже')),
          await classify(other('или барса', 14)),
        )
      } else {
        results.push(
          await classify(other('не помню', 15)),
          await classify(other('Бот сколько ему сейчас лет?', 16)),
        )
      }
      return 'data'
    })
    spyOn(tools, 'getAgentTools').mockResolvedValue([
      tool('web_search', search),
    ])
    mockModel(
      { toolCalls: [toolCall('1', 'web_search')] },
      { toolCalls: [toolCall('2', 'web_search')] },
      'Ответ',
    )
    await generate(player)
    results.push(await classify(other('или в барсе', 17)))
    expect(search).toHaveBeenCalledTimes(2)
    expect(results).toEqual([false, false, false, true, false])
    expect(decide).toHaveBeenCalledTimes(4)
    expect(JSON.parse(decide.mock.calls.at(-1)![0].input).botAddress).toBe(
      'бот',
    )
    expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
  })
  test('a guess after an already accepted question cannot become a split request', async () => {
    await openReply(player)
    const decide = spyOn(decisions, 'requestDecisions').mockResolvedValue(
      scores(1, [0.01]),
    )
    const text = 'или в 2019'
    expect(
      await gate.shouldEngageWithMessage({
        message: { ...player, message_id: 11, text },
        textContent: text,
        hasMedia: false,
        history: [player],
      }),
    ).toBe(false)
    expect(
      JSON.parse(decide.mock.calls[0][0].input).pendingReplies,
    ).toHaveLength(1)
    expect(await followReply(player)!.read('poll')).toEqual([])
  })

  test('a reply to another participant can clarify their pending request but cannot start a second answer without addressing us', async () => {
    await openReply(player)
    const detail = {
      ...other('за прошлый год'),
      reply_to_message: { ...player, reply_to_message: undefined },
    }
    spyOn(decisions, 'requestDecisions')
      .mockResolvedValueOnce(scores(0.99, [0.01]))
      .mockResolvedValueOnce(scores(0.01, [0.98]))
    expect(await classify(detail)).toBe(false)
    expect(await followReply(player)!.read('poll')).toEqual([])
    expect(await classify({ ...detail, message_id: 14 })).toBe(false)
    expect(await followReply(player)!.read('poll')).toEqual([
      expect.objectContaining({ sourceMessageId: 14, addedText: detail.text }),
    ])
  })

  test('drops ambiguous, refused and unsafe updates, respects explicit targets and topics', async () => {
    await openReply(player)
    await openReply(rate)
    const detail = other('за прошлый год')
    const decide = spyOn(decisions, 'requestDecisions')
      .mockResolvedValueOnce(scores(0.9, [0.91, 0.85]))
      .mockResolvedValueOnce(scores(0, [0.78, 0.1]))
      .mockResolvedValueOnce(scores(0, [null, 0.95]))
      .mockResolvedValueOnce(scores(0, [0, 1], false))
      .mockResolvedValueOnce(scores(0, [0.99]))
    for (let id = 13; id < 17; id++)
      expect(await classify({ ...detail, message_id: id })).toBe(false)
    expect(
      await findPendingReplies({
        ...detail,
        is_topic_message: true,
        message_thread_id: 2,
      }),
    ).toEqual([])
    expect(
      await findPendingReplies({
        ...detail,
        chat: { ...detail.chat, id: 321 },
      }),
    ).toEqual([])
    expect(
      await findPendingReplies({ ...detail, message_id: 10 }, 101),
    ).toEqual([])
    expect(await findPendingReplies(other('/q new'))).toEqual([])
    await classify({
      ...detail,
      message_id: 17,
      reply_to_message: { ...player, reply_to_message: undefined },
    })
    expect(
      JSON.parse(decide.mock.calls[4][0].input).pendingReplies,
    ).toHaveLength(1)
    expect(await followReply(player)!.read('poll')).toEqual([
      expect.objectContaining({
        sourceMessageId: 17,
        addedText: detail.text!,
        sameAuthor: false,
        kind: 'clarification',
      }),
    ])
    expect(await followReply(rate)!.read('poll')).toEqual([])
  })
  test.each([1, 2, 3])(
    'adds two rounds per accepted update and at most four for %i attempts',
    async (count) => {
      await openReply(player)
      let n = 0
      const search = mock(async () => {
        if (n < count) {
          const [candidate] = await findPendingReplies(
            other('detail ' + n, 13 + n++),
          )
          await appendUpdate(candidate)
        }
        return 'result'
      })
      spyOn(tools, 'getAgentTools').mockResolvedValue([tool('search', search)])
      const limit = CHAT_ROLE.maxToolIterations + 2 * Math.min(count, 2)
      const model = mockModel(
        ...Array.from({ length: limit }, (_, i) => ({
          toolCalls: [toolCall(String(i), 'search')],
        })),
        'final',
      )
      await generate(player)
      expect(search).toHaveBeenCalledTimes(limit)
      expect(model.mock.calls.at(-1)![0].toolChoice).toBe('none')
      expect(
        JSON.stringify(model.mock.calls.at(-1)![0].messages),
      ).not.toContain('detail 2')
    },
  )
  test('passes the approved context to generation without a second gate, history read or dynamic command', async () => {
    spyOn(decisions, 'requestDecisions').mockResolvedValue(scores(1, []))
    const enqueueAnswer = mock(async () => {})
    const model = mockModel('done')
    await runAgenticLoop(player, createApi(), undefined, undefined, {
      enqueueAnswer,
    })
    expect(enqueueAnswer).toHaveBeenCalledTimes(1)
    expect(model).not.toHaveBeenCalled()
    await generate(player)
    expect(common.getRecentRawHistory).toHaveBeenCalledTimes(1)
    expect(decisions.requestDecisions).toHaveBeenCalledTimes(1)
    expect(tools.executeDynamicCommandFromMessage).toHaveBeenCalledTimes(1)
    expect(model).toHaveBeenCalledTimes(1)
  })
})
