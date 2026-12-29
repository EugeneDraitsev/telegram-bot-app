import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import * as recordings from '../../services/recording-understanding'
import * as agentTools from '../../tools'
import { runAgenticLoop } from '../agentic-loop'
import * as commandSafety from '../command-safety'
import * as decisions from '../decisions'
import * as delivery from '../delivery'
import { REPLY_GATE_ROLE } from '../models'
import * as replyGate from '../reply-gate'
import {
  createMessage,
  mockModel,
  setupAgentLoop,
  stopThinking,
  stopTyping,
} from './agent-loop-fixtures'
import { createApi } from './telegram-api'
import * as common from '@tg-bot/common'

describe('runAgenticLoop · context and delivery', () => {
  setupAgentLoop()

  test('delivers a dynamic command without loading memory or calling a model', async () => {
    spyOn(agentTools, 'executeDynamicCommandFromMessage').mockResolvedValue({
      matched: true,
      name: 'hello',
      result: 'world',
      responses: [],
    })
    const model = mockModel()

    const loadMedia = mock()
    await runAgenticLoop(
      createMessage('/hello'),
      createApi(),
      undefined,
      undefined,
      { loadMedia },
    )

    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 123,
        replyToMessageId: 10,
        responses: [{ type: 'text', text: 'world' }],
      }),
    )
    expect(common.getChatMemory).not.toHaveBeenCalled()
    expect(common.getRecentRawHistory).not.toHaveBeenCalled()
    expect(model).not.toHaveBeenCalled()
    expect(loadMedia).not.toHaveBeenCalled()
  })

  test('a standalone supergroup sticker never triggers Decisions or an answer', async () => {
    spyOn(replyGate, 'shouldEngageWithMessage').mockRestore()
    const decide = spyOn(decisions, 'requestDecisions').mockResolvedValue({
      model: REPLY_GATE_ROLE.primary.label,
      cyberSafe: true,
      cyberRisk: 0,
      replyProbability: 0.55,
      appendProbabilities: [],
    })
    const api = createApi()
    const loadMedia = mock()
    const enqueueAnswer = mock()
    const sticker = {
      ...createMessage(''),
      chat: { id: 123, type: 'supergroup', title: 'Test' },
      text: undefined,
      sticker: {
        file_id: 'webp',
        emoji: '😁',
        is_video: false,
        is_animated: false,
      },
    } as Message
    await runAgenticLoop(sticker, api, undefined, undefined, {
      loadMedia,
      enqueueAnswer,
    })

    expect(decide).not.toHaveBeenCalled()
    expect(enqueueAnswer).not.toHaveBeenCalled()
    expect(loadMedia).not.toHaveBeenCalled()
    expect(api.setMessageReaction).not.toHaveBeenCalled()
    expect(delivery.sendResponses).not.toHaveBeenCalled()
  })

  test('an ignored private forward triggers no download, inspection, reaction or reply', async () => {
    spyOn(replyGate, 'shouldEngageWithMessage').mockResolvedValue(false)
    const model = mockModel()
    const inspect = spyOn(recordings, 'inspectRecording')
    const api = createApi()
    const message = {
      ...createMessage(''),
      chat: { id: 123, type: 'private' },
      forward_origin: { type: 'user' },
      caption: 'Рад был помочь! Ваш, @SaveAsBot',
      video: { file_id: 'clip' },
    } as unknown as Message
    const loadMedia = mock()
    await runAgenticLoop(message, api, undefined, undefined, { loadMedia })

    expect(replyGate.shouldEngageWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({ textContent: message.caption, hasMedia: true }),
    )
    expect(inspect).not.toHaveBeenCalled()
    expect(api.setMessageReaction).not.toHaveBeenCalled()
    expect(model).not.toHaveBeenCalled()
    expect(agentTools.getAgentTools).not.toHaveBeenCalled()
    expect(delivery.sendResponses).not.toHaveBeenCalled()
    expect(loadMedia).not.toHaveBeenCalled()
  })

  test('one high-risk gate decision stops an addressed message before generation or tools', async () => {
    spyOn(replyGate, 'shouldEngageWithMessage').mockRestore()
    const send = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        answers: [
          { type: 'predicate', name: 'cyber_abuse', probability: 0.9 },
          { type: 'predicate', name: 'should_reply', probability: 1 },
        ],
      }),
    )
    const model = mockModel()
    const api = createApi()
    const loadMedia = mock()
    const key = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      await runAgenticLoop(createMessage(), api, undefined, undefined, {
        loadMedia,
      })
    } finally {
      if (key === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = key
    }

    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toBe('https://api.openai.com/v1/decisions')
    expect(commandSafety.checkCommandSafety).not.toHaveBeenCalled()
    expect(loadMedia).not.toHaveBeenCalled()
    expect(api.setMessageReaction).not.toHaveBeenCalled()
    expect(model).not.toHaveBeenCalled()
    expect(agentTools.getAgentTools).not.toHaveBeenCalled()
    expect(delivery.sendResponses).not.toHaveBeenCalled()
  })

  test.each([
    [7, false, false],
    [456, true, false],
    [1234, true, true],
  ] as const)(
    'only treats a preceding message from our bot as its answer (sender %s)',
    async (id, isBot, expected) => {
      const question = {
        ...createMessage('бот, где прошел финал?'),
        message_id: 8,
      }
      const previous = {
        ...createMessage('вроде в Лондоне'),
        message_id: 9,
        from: { id, is_bot: isBot, first_name: 'A' },
      }
      spyOn(common, 'getRecentRawHistory').mockResolvedValue([
        question,
        previous,
      ])
      spyOn(replyGate, 'shouldEngageWithMessage').mockRestore()
      const decide = spyOn(decisions, 'requestDecisions').mockResolvedValue(
        undefined,
      )
      await runAgenticLoop(
        createMessage('а где будет следующий?'),
        createApi(),
        undefined,
        { id: 1234 },
      )
      expect(decide).toHaveBeenCalledTimes(expected ? 1 : 0)
      if (expected)
        expect(JSON.parse(decide.mock.calls[0][0].input)).toMatchObject({
          conversation: { kind: 'followup', messageId: 9 },
          currentRequest: 'а где будет следующий?',
          recentHistory: expect.stringContaining(question.text!),
        })
    },
  )

  test('keeps a rich Telegram selection separate from the cast list and the follow-up', async () => {
    const selection = 'Ирина — капитан.'
    const question = 'а почему не пилот?'
    const message = {
      ...createMessage(question),
      quote: {
        text: '',
        rich_texts: [[{ type: 'bold', text: selection }]],
        position: 0,
        is_manual: true,
      },
      reply_to_message: {
        message_id: 9,
        from: { id: 1234, is_bot: true, first_name: 'Bot' },
        rich_message: {
          blocks: [
            { type: 'paragraph', text: [{ type: 'bold', text: selection }] },
            { type: 'paragraph', text: 'Михаил — штурман.' },
          ],
        },
      },
    } as Message
    spyOn(replyGate, 'shouldEngageWithMessage').mockRestore()
    const decide = spyOn(decisions, 'requestDecisions').mockResolvedValue({
      model: REPLY_GATE_ROLE.primary.label,
      cyberSafe: true,
      cyberRisk: 0,
      replyProbability: 1,
      appendProbabilities: [],
    })
    const model = mockModel('answer')

    await runAgenticLoop(message, createApi(), undefined, { id: 1234 })

    expect(JSON.parse(decide.mock.calls[0][0].input)).toMatchObject({
      currentRequest: question,
      selectedQuote: selection,
      repliedToMessage: expect.stringContaining('Михаил'),
    })
    const { system, messages } = model.mock.calls[0][0]
    expect(system).toContain('Михаил')
    expect(messages?.[0].content).toEqual([
      { type: 'text', text: `SELECTED_QUOTE: "${selection}"` },
      { type: 'text', text: `CURRENT_USER_REQUEST:\n${question}` },
    ])
  })

  test('reuses one history read for the gate and the longer answer context', async () => {
    const message = { ...createMessage(), message_id: 20 }
    const history = Array.from({ length: 12 }, (_, id) => ({
      ...createMessage('earlier ' + id),
      message_id: id + 1,
    }))
    const read = spyOn(common, 'getRecentRawHistory').mockResolvedValue(history)
    spyOn(common, 'getChatMemory').mockResolvedValue('Bot nickname')
    spyOn(replyGate, 'shouldEngageWithMessage').mockRestore()
    const decide = spyOn(decisions, 'requestDecisions').mockResolvedValue({
      model: REPLY_GATE_ROLE.primary.label,
      cyberSafe: true,
      cyberRisk: 0,
      replyProbability: 1,
      appendProbabilities: [],
    })
    const model = mockModel('answer')

    await runAgenticLoop(message, createApi())

    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(
      123,
      common.DEFAULT_AGENT_HISTORY_LIMIT,
      message,
    )
    const input = JSON.parse(decide.mock.calls[0][0].input)
    expect(input.memory).toContain('Bot nickname')
    expect(input.recentHistory).toContain('message_id=12')
    expect(input.recentHistory).not.toContain('message_id=2]')
    expect(input.recentHistory?.split('\n')).toHaveLength(10)
    expect(model.mock.calls[0][0].system).toContain('message_id=2]')
  })

  test('propagates a completely undelivered failure for SQS retry', async () => {
    const error = new Error('delivery unavailable')
    mockModel('answer')
    spyOn(delivery, 'sendResponses').mockRejectedValue(error)
    const api = createApi()
    api.sendMessage.mockRejectedValue(new Error('Telegram down'))
    await expect(
      runAgenticLoop(createMessage(), api, undefined, undefined, {
        commandName: 'q',
      }),
    ).rejects.toBe(error)
    expect(stopThinking).toHaveBeenCalledTimes(1)
    expect(stopTyping).toHaveBeenCalledTimes(1)
  })

  test('does not retry a chat that permanently rejects the failure notice', async () => {
    mockModel('answer')
    spyOn(delivery, 'sendResponses').mockRejectedValue(
      new Error('delivery unavailable'),
    )
    const api = createApi()
    api.sendMessage.mockRejectedValue({
      error_code: 403,
      description: 'Forbidden: bot was kicked from the group chat',
    })

    await expect(
      runAgenticLoop(createMessage(), api, undefined, undefined, {
        commandName: 'q',
      }),
    ).resolves.toBeUndefined()
  })

  test('does not replay acknowledged response parts if the failure notice also fails', async () => {
    mockModel('answer')
    spyOn(delivery, 'sendResponses').mockImplementation(async (params) => {
      params.onDelivered?.()
      throw new Error('second message failed')
    })
    const api = createApi()
    api.sendMessage.mockRejectedValue(new Error('Telegram down'))
    await expect(
      runAgenticLoop(createMessage(), api, undefined, undefined, {
        commandName: 'q',
      }),
    ).resolves.toBeUndefined()
    expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
  })

  test('loads context and delivers a plain model response', async () => {
    spyOn(common, 'getChatMemory').mockRejectedValue(new Error('redis down'))
    mockModel('final answer')
    const api = createApi()

    await runAgenticLoop(createMessage(), api, undefined, undefined, {
      commandName: 'q',
    })

    expect(replyGate.shouldEngageWithMessage).not.toHaveBeenCalled()
    expect(agentTools.getAgentTools).toHaveBeenCalledWith(123)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'final answer' }],
      }),
    )
    expect(api.setMessageReaction).toHaveBeenCalled()
    expect(stopThinking).toHaveBeenCalledTimes(1)
    expect(stopTyping).toHaveBeenCalledTimes(1)
  })

  test('uses the explicit no-response fallback after empty model output', async () => {
    const model = mockModel('', '')

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      commandName: 'q',
    })

    expect(model).toHaveBeenCalledTimes(2)
    expect(model.mock.calls[1][1].metricName).toBe('finalize')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          {
            type: 'text',
            text: 'Не смог собрать ответ по этому запросу. Попробуй переформулировать.',
          },
        ],
      }),
    )
  })

  test('keeps history media as markers without attaching old images', async () => {
    const historyMessage = {
      ...createMessage('older photo'),
      message_id: 8,
      photo: [
        {
          file_id: 'history-file',
          file_unique_id: 'history-unique',
          width: 100,
          height: 100,
        },
      ],
    } as Message
    spyOn(common, 'getRecentRawHistory').mockResolvedValue([historyMessage])
    const model = mockModel('answer')

    await runAgenticLoop(
      createMessage('ordinary request without image keywords'),
      createApi(),
      undefined,
      undefined,
      { commandName: 'q' },
    )

    const modelInput = model.mock.calls[0]?.[0]
    expect(modelInput?.system).toContain('message_id=8')
    expect(modelInput?.system).toContain('[media: photo]')
    expect(JSON.stringify(modelInput?.messages)).not.toContain('"type":"image"')
  })

  test('sends a user-facing failure and always stops indicators', async () => {
    const error = Object.assign(new Error('model overloaded'), { status: 503 })
    mockModel(error)
    const api = createApi()

    await runAgenticLoop(createMessage(), api, undefined, undefined, {
      commandName: 'q',
    })

    expect(api.sendMessage).toHaveBeenCalledWith(
      123,
      'Сервис ответа сейчас перегружен. Попробуй ещё раз чуть позже.',
      { reply_parameters: { message_id: 10 } },
    )
    expect(delivery.sendResponses).not.toHaveBeenCalled()
    expect(stopThinking).toHaveBeenCalledTimes(1)
    expect(stopTyping).toHaveBeenCalledTimes(1)
  })

  test('retries a failure reply without reply parameters when target is gone', async () => {
    mockModel(new Error('unexpected failure'))
    const api = createApi()
    const sendMessage = api.sendMessage
    sendMessage
      .mockRejectedValueOnce({
        error_code: 400,
        description: 'Bad Request: message to be replied not found',
      })
      .mockResolvedValueOnce({ message_id: 11 })

    await runAgenticLoop(createMessage(), api, undefined, undefined, {
      commandName: 'q',
    })

    expect(sendMessage).toHaveBeenNthCalledWith(
      1,
      123,
      'Что-то пошло не так 😵',
      { reply_parameters: { message_id: 10 } },
    )
    expect(sendMessage).toHaveBeenNthCalledWith(
      2,
      123,
      'Что-то пошло не так 😵',
    )
  })

  test('returns early for malformed messages without a chat id', async () => {
    const model = mockModel()

    await runAgenticLoop({ message_id: 10 } as Message, createApi())

    expect(model).not.toHaveBeenCalled()
    expect(delivery.sendResponses).not.toHaveBeenCalled()
  })
})
