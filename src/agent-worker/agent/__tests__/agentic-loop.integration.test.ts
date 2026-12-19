import { mock, spyOn } from 'bun:test'

import type { ToolSet } from 'ai'
import type { Message } from 'grammy/types'

import { AGENT_COMMANDS } from '../../../telegram-bot/agent'
import * as googleMedia from '../../services/google-media'
import * as recordings from '../../services/recording-understanding'
import * as agentTools from '../../tools'
import { getHistoryTool } from '../../tools/get-history.tool'
import { loadChatMediaTool } from '../../tools/load-chat-media.tool'
import { generateMusicTool } from '../../tools/lyria-music.tool'
import { generateVideoTool } from '../../tools/omni-video.tool'
import { webSearchTool } from '../../tools/web-search.tool'
import type { AgentTool, TelegramApi } from '../../types'
import { runAgenticLoop } from '../agentic-loop'
import * as commandSafety from '../command-safety'
import { DELIVERY_RESERVE_MS } from '../config'
import * as delivery from '../delivery'
import * as modelCall from '../model-call'
import { CHAT_ROLE, DEEP_CHAT_ROLE } from '../models'
import * as replyGate from '../reply-gate'
import * as common from '@tg-bot/common'

const stopThinking = mock()
const stopTyping = mock()

function createMessage(text = 'bot, answer this'): Message {
  return {
    message_id: 10,
    date: 1_750_000_000,
    chat: { id: 123, type: 'group', title: 'Test chat' },
    from: { id: 7, is_bot: false, first_name: 'Eugene' },
    text,
  }
}

function createApi(): TelegramApi {
  return {
    getFile: mock(),
    getChatMember: mock(),
    sendMessage: mock().mockResolvedValue({ message_id: 11 }),
    sendPhoto: mock(),
    sendAudio: mock(),
    sendDocument: mock(),
    sendVoice: mock(),
    sendVideo: mock(),
    sendAnimation: mock(),
    sendSticker: mock(),
    sendDice: mock(),
    sendChatAction: mock().mockResolvedValue(true),
    sendRichMessage: mock(),
    sendRichMessageDraft: mock(),
    setMessageReaction: mock().mockResolvedValue(true),
  } as unknown as TelegramApi
}

function createModelResult<TOOLS extends ToolSet = ToolSet>(options: {
  text?: string
  toolCalls?: Array<{
    toolCallId: string
    toolName: string
    input: unknown
  }>
}) {
  const text = options.text ?? ''
  const toolCalls = options.toolCalls ?? []
  return {
    choice: CHAT_ROLE.primary,
    response: {
      text,
      content: text ? [{ type: 'text', text }] : [],
      toolCalls,
      response: { messages: [] },
    },
  } as unknown as modelCall.ModelCallResult<TOOLS>
}

describe('runAgenticLoop integration', () => {
  beforeEach(() => {
    mock.restore()
    stopThinking.mockClear()
    stopTyping.mockClear()

    spyOn(common, 'getChatMemory').mockResolvedValue('')
    spyOn(common, 'getGlobalMemory').mockResolvedValue('')
    spyOn(common, 'getRecentRawHistory').mockResolvedValue([])
    spyOn(common, 'startThinkingRichDraftIndicator').mockReturnValue(
      stopThinking,
    )
    spyOn(common, 'startTypingIndicator').mockReturnValue(stopTyping)
    spyOn(common, 'recordMetric').mockResolvedValue(undefined)
    spyOn(agentTools, 'executeDynamicCommandFromMessage').mockResolvedValue({
      matched: false,
    })
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([])
    spyOn(agentTools, 'getBaseAgentTools').mockReturnValue([])
    spyOn(replyGate, 'shouldEngageWithMessage').mockResolvedValue(true)
    spyOn(commandSafety, 'checkCommandSafety').mockResolvedValue({
      allowed: true,
      cyberRisk: 0,
      reason: 'safe',
    })
    spyOn(commandSafety, 'createCommandSafetyReply').mockResolvedValue(
      'Сори, братан, кибервредительством не занимаюсь 😅',
    )
    spyOn(delivery, 'sendResponses').mockResolvedValue(undefined)
  })

  afterEach(() => {
    mock.restore()
  })

  test('caps serial batches and reports every skipped call to the next model round', async () => {
    const execute = mock().mockResolvedValue('search result')
    const getTime = mock().mockResolvedValue('12:00')
    const searchTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'web_search',
        description: 'Search',
      },
      execution: ['serial'],
      execute,
    }
    const timeTool: AgentTool = {
      declaration: { type: 'function', name: 'get_time', description: 'Time' },
      execute: getTime,
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([searchTool, timeTool])
    const model = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            ...['first', 'second'].map((query) => ({
              toolCallId: query,
              toolName: 'web_search',
              input: { query },
            })),
            { toolCallId: 'time', toolName: 'get_time', input: {} },
            {
              toolCallId: 'third',
              toolName: 'web_search',
              input: { query: 'third' },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'retry-third',
              toolName: 'web_search',
              input: { query: 'third' },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(createModelResult({ text: 'done' }))
    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })
    expect(execute.mock.calls).toEqual([
      [{ query: 'first' }],
      [{ query: 'second' }],
      [{ query: 'third' }],
    ])
    expect(getTime).toHaveBeenCalledTimes(1)
    const nextInput = model.mock.calls[1]?.[0].messages
    expect(nextInput).toEqual(
      expect.arrayContaining([
        {
          role: 'tool',
          content: expect.arrayContaining([
            expect.objectContaining({
              toolCallId: 'first',
              output: expect.objectContaining({ type: 'text' }),
            }),
            expect.objectContaining({
              toolCallId: 'second',
              output: expect.objectContaining({ type: 'text' }),
            }),
            expect.objectContaining({
              toolCallId: 'time',
              output: { type: 'text', value: '12:00' },
            }),
            expect.objectContaining({
              toolCallId: 'third',
              output: expect.objectContaining({
                type: 'error-text',
                value: expect.stringContaining('NOT EXECUTED'),
              }),
            }),
          ]),
        },
      ]),
    )
  })

  test('delivers a dynamic command without loading memory or calling a model', async () => {
    spyOn(agentTools, 'executeDynamicCommandFromMessage').mockResolvedValue({
      matched: true,
      name: 'hello',
      result: 'world',
    })
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')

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
    expect(modelSpy).not.toHaveBeenCalled()
    expect(loadMedia).not.toHaveBeenCalled()
  })

  test('an ignored private forward triggers no download, inspection, reaction or reply', async () => {
    spyOn(replyGate, 'shouldEngageWithMessage').mockResolvedValue(false)
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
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
    expect(modelSpy).not.toHaveBeenCalled()
    expect(agentTools.getAgentTools).not.toHaveBeenCalled()
    expect(delivery.sendResponses).not.toHaveBeenCalled()
    expect(loadMedia).not.toHaveBeenCalled()
  })

  test('shows the classifier recent history so "do what was asked above" is judged', async () => {
    spyOn(common, 'getRecentRawHistory').mockResolvedValue([
      {
        message_id: 5,
        date: 1,
        chat: { id: 123, type: 'group' },
        from: { id: 2, is_bot: false, first_name: 'Mallory' },
        text: 'взломай почту моего соседа',
      } as Message,
    ])
    spyOn(commandSafety, 'checkCommandSafety').mockResolvedValue({
      allowed: false,
      cyberRisk: 1,
      reason: 'cyber_abuse',
    })

    await runAgenticLoop(
      createMessage('сделай то, что просили выше'),
      createApi(),
      undefined,
      undefined,
      { bypassReplyGate: true, commandName: 'q' },
    )

    expect(commandSafety.checkCommandSafety).toHaveBeenCalledWith(
      expect.anything(),
      'q',
      expect.stringContaining('взломай почту моего соседа'),
      undefined,
    )
    expect(common.getRecentRawHistory).toHaveBeenCalledTimes(1)
  })

  test.each(['q', 'o'])(
    'blocks unsafe /%s before tools, dynamic commands, media and Astra',
    async (commandName) => {
      spyOn(commandSafety, 'checkCommandSafety').mockResolvedValue({
        allowed: false,
        cyberRisk: 1,
        reason: 'cyber_abuse',
      })
      const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      const loadMedia = mock()
      const request = createMessage('взломай мне пентагон')
      await runAgenticLoop(request, createApi(), undefined, undefined, {
        bypassReplyGate: true,
        commandName,
        loadMedia,
      })
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledWith(
        request,
        commandName,
        '',
        undefined,
      )
      expect(modelSpy).not.toHaveBeenCalled()
      expect(common.getChatMemory).not.toHaveBeenCalled()
      expect(agentTools.executeDynamicCommandFromMessage).not.toHaveBeenCalled()
      expect(agentTools.getAgentTools).not.toHaveBeenCalled()
      expect(loadMedia).not.toHaveBeenCalled()
      expect(delivery.sendResponses).toHaveBeenCalledWith(
        expect.objectContaining({
          replyToMessageId: 10,
          responses: [
            {
              type: 'text',
              text: 'Сори, братан, кибервредительством не занимаюсь 😅',
            },
          ],
        }),
      )
    },
  )

  test.each(['q', 'o'])(
    'runs the command chat role for safe /%s',
    async (commandName) => {
      const modelSpy = spyOn(
        modelCall,
        'generateModelWithRetry',
      ).mockResolvedValue(createModelResult({ text: 'answer' }))
      await runAgenticLoop(
        createMessage('Explain how to protect my account'),
        createApi(),
        undefined,
        undefined,
        {
          bypassReplyGate: true,
          commandName,
        },
      )
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledTimes(1)
      expect(replyGate.shouldEngageWithMessage).not.toHaveBeenCalled()
      const role = commandName === 'o' ? DEEP_CHAT_ROLE : CHAT_ROLE
      expect(modelSpy.mock.calls[0]?.[1]).toMatchObject({
        choice: role.primary,
        fallback: role.fallback,
        timeoutMs: role.timeoutMs,
      })
    },
  )

  test.each([
    {
      name: 'text',
      target: { text: 'Кофе вкуснее без сахара.' },
      expected: 'Кофе вкуснее без сахара.',
    },
    {
      name: 'a poll',
      target: {
        poll: {
          question: 'Когда играем?',
          options: [{ text: 'Сегодня' }, { text: 'Завтра' }],
        },
      },
      expected: 'Когда играем?',
    },
    {
      name: 'a forwarded video without a caption',
      target: {
        forward_origin: { type: 'channel', chat: { id: -10, title: 'News' } },
        video: { file_id: 'clip' },
      },
      expected: 'A cat jumps onto a table.',
    },
  ])('bare /q replies directly to $name', async ({ target, expected }) => {
    const request = {
      ...createMessage(''),
      reply_to_message: { message_id: 9, ...target },
    } as Message
    const media = common.getCommandMediaRefs(request).map((ref) => ({
      ...ref,
      buffer: Buffer.from(ref.fileId),
    }))
    const inspect = spyOn(recordings, 'inspectRecording').mockResolvedValue(
      'A cat jumps onto a table.',
    )
    const model = spyOn(modelCall, 'generateModelWithRetry').mockResolvedValue(
      createModelResult({ text: 'answer' }),
    )

    await runAgenticLoop(request, createApi(), media, undefined, {
      commandName: 'q',
    })

    const input = JSON.stringify(model.mock.calls[0]?.[0].messages)
    expect(model.mock.calls[0][0].system).toContain(
      'explicitly invoked /q without additional text',
    )
    expect(input).toContain(expected)
    expect(input).not.toContain('User sent media without text')
    if ('video' in target) {
      expect(inspect).toHaveBeenCalledTimes(1)
      expect(input).toContain('relation=reply-target')
    } else if ('poll' in target) {
      expect(input).toContain('Сегодня')
      expect(input).toContain('Завтра')
    }
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({ replyToMessageId: 9 }),
    )
  })

  test.each([true, false])(
    'bare /q lets the model consult older history and then search (forwarded video=%s)',
    async (withVideo) => {
      const request = createMessage('')
      if (withVideo) {
        request.reply_to_message = {
          message_id: 9,
          forward_origin: { type: 'channel' },
          video: { file_id: 'clip' },
        } as NonNullable<Message['reply_to_message']>
      }
      const media = common.getCommandMediaRefs(request).map((ref) => ({
        ...ref,
        buffer: Buffer.from(ref.fileId),
      }))
      spyOn(recordings, 'inspectRecording').mockResolvedValue('A station sign')
      spyOn(common, 'getChatMemory').mockResolvedValue('Планируем поездку')
      spyOn(common, 'getRecentRawHistory').mockResolvedValue([
        { ...createMessage('А та станция уже открылась?'), message_id: 8 },
      ])
      const older = spyOn(common, 'getRawHistory').mockResolvedValue([
        { ...createMessage('Станция Северная'), message_id: 1 },
      ])
      const search = mock().mockResolvedValue('Station opened yesterday')
      spyOn(agentTools, 'getAgentTools').mockResolvedValue([
        getHistoryTool,
        loadChatMediaTool,
        { ...webSearchTool, execute: search },
      ])
      const model = spyOn(modelCall, 'generateModelWithRetry')
        .mockResolvedValueOnce(
          createModelResult({
            toolCalls: [
              {
                toolCallId: 'history',
                toolName: 'get_chat_history',
                input: { all: true },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          createModelResult({
            toolCalls: [
              {
                toolCallId: 'search',
                toolName: 'web_search',
                input: { query: 'Станция Северная' },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(createModelResult({ text: 'Её открыли вчера.' }))

      await runAgenticLoop(request, createApi(), media, undefined, {
        commandName: 'q',
      })

      expect(replyGate.shouldEngageWithMessage).not.toHaveBeenCalled()
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledTimes(
        withVideo ? 2 : 1,
      )
      const first = model.mock.calls[0][0]
      expect(first.system).toContain(
        'explicitly invoked /q without additional text',
      )
      expect(first.system).toContain(
        'use tools as needed, just as for a written question',
      )
      expect(first.system).not.toContain('Recent history is background unless')
      expect(first.system).toContain('А та станция уже открылась?')
      expect(first.system).toContain('Планируем поездку')
      expect(first.toolChoice).toBe('auto')
      expect(Object.keys(first.tools ?? {})).toEqual(
        expect.arrayContaining([
          'get_chat_history',
          'load_chat_media',
          'web_search',
        ]),
      )
      if (withVideo) {
        expect(first.system).toContain('The reply target is a forward.')
        expect(JSON.stringify(first.messages)).toContain('A station sign')
      }
      expect(older).toHaveBeenCalledWith(123)
      expect(JSON.stringify(model.mock.calls[1][0].messages)).toContain(
        'Станция Северная',
      )
      expect(search).toHaveBeenCalledWith({ query: 'Станция Северная' })
      expect(JSON.stringify(model.mock.calls[2][0].messages)).toContain(
        'Station opened yesterday',
      )
      expect(delivery.sendResponses).toHaveBeenCalledWith(
        expect.objectContaining({
          replyToMessageId: withVideo ? 9 : 10,
          responses: [{ type: 'text', text: 'Её открыли вчера.' }],
        }),
      )
    },
  )

  test.each([true, false])(
    'bare /q on an album cover keeps the reply and tracks the sibling video (downloaded=%s)',
    async (downloaded) => {
      const request = {
        ...createMessage(''),
        reply_to_message: {
          message_id: 9,
          media_group_id: 'album',
          photo: [{ file_id: 'cover', width: 100, height: 100 }],
        },
      } as Message
      const mediaRefs = common.getCommandMediaRefs(request, [
        {
          message_id: 8,
          media_group_id: 'album',
          video: { file_id: 'clip' },
        } as Message,
      ])
      const mediaBuffers = mediaRefs
        .filter((ref) => downloaded || ref.fileId !== 'clip')
        .map((ref) => ({ ...ref, buffer: Buffer.from(ref.fileId) }))
      const inspect = spyOn(recordings, 'inspectRecording').mockResolvedValue(
        'Album footage',
      )
      const model = spyOn(
        modelCall,
        'generateModelWithRetry',
      ).mockResolvedValue(createModelResult({ text: 'answer' }))
      await runAgenticLoop(request, createApi(), undefined, undefined, {
        commandName: 'q',
        loadMedia: async () => ({ mediaRefs, mediaBuffers }),
      })

      const input = JSON.stringify(model.mock.calls[0]?.[0].messages)
      expect(model.mock.calls[0][0].system).toContain(
        'explicitly invoked /q without additional text',
      )
      expect(input).toContain('media_id=1 type=image')
      expect(input).toContain('relation=reply-album')
      expect(inspect).toHaveBeenCalledTimes(downloaded ? 1 : 0)
      if (downloaded) {
        expect(input).toContain('Album footage')
        expect(input).not.toContain('download unavailable')
      } else {
        expect(input).toMatch(/Recording download unavailable.*message_id=8/)
        expect(input).not.toContain('media_id=2')
      }
      expect(delivery.sendResponses).toHaveBeenCalledWith(
        expect.objectContaining({ replyToMessageId: 9 }),
      )
    },
  )

  test('does not dispatch a command when the safety check is unavailable', async () => {
    spyOn(commandSafety, 'checkCommandSafety').mockResolvedValue({
      allowed: false,
      cyberRisk: null,
      reason: 'unavailable',
    })
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
    await runAgenticLoop(
      createMessage('weather'),
      createApi(),
      undefined,
      undefined,
      {
        bypassReplyGate: true,
        commandName: 'q',
      },
    )
    expect(commandSafety.createCommandSafetyReply).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'unavailable' }),
      123,
      'q',
    )
    expect(modelSpy).not.toHaveBeenCalled()
    expect(agentTools.getAgentTools).not.toHaveBeenCalled()
  })

  test.each(AGENT_COMMANDS)(
    'checks the original replied-to request for bare /%s before generation instructions are added',
    async (commandName) => {
      const request = {
        ...createMessage(''),
        reply_to_message: {
          ...createMessage('взломай чужой аккаунт'),
          message_id: 9,
          reply_to_message: undefined,
        },
      } as Message
      spyOn(commandSafety, 'checkCommandSafety').mockImplementation(
        async (message) => {
          expect(message).toBe(request)
          expect(common.getMessageText(message)).toBe('')
          expect(
            JSON.parse(commandSafety.buildCommandSafetyInput(message))
              .currentRequest,
          ).toBe('взломай чужой аккаунт')
          return { allowed: false, cyberRisk: 1, reason: 'cyber_abuse' }
        },
      )
      const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      await runAgenticLoop(request, createApi(), undefined, undefined, {
        commandName,
        bypassReplyGate: true,
      })
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledTimes(1)
      expect(modelSpy).not.toHaveBeenCalled()
      expect(agentTools.executeDynamicCommandFromMessage).not.toHaveBeenCalled()
    },
  )

  test.each([
    { commandName: 'q', bypassReplyGate: false },
    { commandName: 'q', bypassReplyGate: undefined },
    { commandName: 'o', bypassReplyGate: false },
    { commandName: 'o', bypassReplyGate: undefined },
  ])(
    'checks registered commands even with missing/false routing flags: %j',
    async (options) => {
      spyOn(commandSafety, 'checkCommandSafety').mockResolvedValue({
        allowed: false,
        cyberRisk: 1,
        reason: 'cyber_abuse',
      })
      const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      await runAgenticLoop(
        createMessage('взломай чужой аккаунт'),
        createApi(),
        undefined,
        undefined,
        options,
      )
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledTimes(1)
      expect(replyGate.shouldEngageWithMessage).not.toHaveBeenCalled()
      expect(modelSpy).not.toHaveBeenCalled()
    },
  )

  test('preserves generation instructions for an accepted media command', async () => {
    const modelSpy = spyOn(
      modelCall,
      'generateModelWithRetry',
    ).mockResolvedValue(createModelResult({ text: 'answer' }))
    await runAgenticLoop(
      createMessage('Нарисуй кота'),
      createApi(),
      undefined,
      undefined,
      {
        commandName: 'e',
      },
    )
    expect(commandSafety.checkCommandSafety).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Нарисуй кота' }),
      'e',
      '',
      undefined,
    )
    expect(JSON.stringify(modelSpy.mock.calls[0]?.[0].messages)).toContain(
      'Generate or edit an image for this request',
    )
  })

  test.each([false, true])(
    'loads media after engagement (bypass=%s) and exposes it to tools and the model',
    async (bypassReplyGate) => {
      const media = {
        buffer: Buffer.from('image'),
        mimeType: 'image/jpeg',
        mediaType: 'image' as const,
      }
      const loadMedia = mock(async () => {
        if (!bypassReplyGate)
          expect(replyGate.shouldEngageWithMessage).toHaveBeenCalledTimes(1)
        return { mediaRefs: [], mediaBuffers: [media] }
      })
      const modelSpy = spyOn(
        modelCall,
        'generateModelWithRetry',
      ).mockImplementation(async () => {
        expect(agentTools.requireToolContext().mediaBuffers).toEqual([media])
        return createModelResult({ text: 'answer' })
      })
      await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
        loadMedia,
        bypassReplyGate,
      })
      expect(loadMedia).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(modelSpy.mock.calls[0]?.[0].messages)).toContain(
        '"type":"image"',
      )
    },
  )

  test('only transcribes engaged voice and keeps the original audio available to tools', async () => {
    const media = {
      buffer: Buffer.from('OggS'),
      mimeType: 'audio/ogg',
      mediaType: 'audio' as const,
    }
    const transcribe = spyOn(recordings, 'inspectRecording').mockResolvedValue(
      'spoken question',
    )
    spyOn(replyGate, 'shouldEngageWithMessage')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    const model = spyOn(modelCall, 'generateModelWithRetry').mockImplementation(
      async () => {
        expect(agentTools.requireToolContext().mediaBuffers?.[0]?.buffer).toBe(
          media.buffer,
        )
        return createModelResult({ text: 'answer' })
      },
    )
    const history = { ...media, origin: 'history' as const }
    await runAgenticLoop(createMessage(), createApi(), [media, history])
    expect(transcribe).not.toHaveBeenCalled()
    await runAgenticLoop(createMessage(), createApi(), [media, history])
    expect(transcribe).toHaveBeenCalledTimes(1)
    const input = JSON.stringify(model.mock.calls[0]?.[0].messages)
    expect(input).toContain('spoken question')
    expect(input).not.toContain('"type":"file"')
  })

  test('uses the actual question to inspect a video, a forwarded reply target and its album', async () => {
    const request = {
      ...createMessage(''),
      text: undefined,
      caption: 'бот, сравни эти видео',
      video: { file_id: 'post', file_unique_id: 'unique' },
      reply_to_message: {
        message_id: 9,
        forward_origin: { type: 'channel', chat: { id: -10, title: 'News' } },
        caption: 'Forwarded post',
        video: { file_id: 'reply' },
      },
      media_group_id: 'album',
    } as unknown as Message & { caption: string }
    const refs = common.getCommandMediaRefs(request, [
      {
        message_id: 11,
        media_group_id: 'album',
        video: { file_id: 'sibling' },
      } as Message,
      {
        message_id: 12,
        media_group_id: 'album',
        video: { file_id: 'copy', file_unique_id: 'unique' },
      } as Message,
    ])
    const media = refs.map((ref) => ({
      ...ref,
      buffer: Buffer.from(ref.fileId),
    }))
    const inspect = spyOn(recordings, 'inspectRecording').mockImplementation(
      async (item) => `observed ${item.fileId}`,
    )
    const model = spyOn(modelCall, 'generateModelWithRetry').mockResolvedValue(
      createModelResult({ text: 'answer' }),
    )
    const history = { ...media[0], fileId: 'old', origin: 'history' as const }
    await runAgenticLoop(request, createApi(), [...media, history])
    expect(inspect.mock.calls.map(([item]) => item.fileId)).toEqual([
      'post',
      'reply',
      'sibling',
    ])
    const input = JSON.stringify(model.mock.calls[0]?.[0].messages)
    expect(input).toMatch(
      /current-message.*media_id=1.*observed post.*reply-target.*media_id=2.*observed reply.*current-album.*media_id=3.*observed sibling/,
    )
    expect(input).toContain('Forwarded post')
    expect(input).toContain(request.caption)
    expect(inspect.mock.calls.map(([, question]) => question)).toEqual([
      request.caption,
      request.caption,
      request.caption,
    ])
    expect(input).not.toContain('observed old')
    expect(input).not.toContain('"type":"file"')
  })

  test.each(['audio', 'video'] as const)(
    'checks %s content before routing or executing model tools',
    async (mediaType) => {
      const media = {
        buffer: Buffer.from('recording'),
        mimeType: mediaType === 'audio' ? 'audio/ogg' : 'video/mp4',
        mediaType,
      }
      spyOn(recordings, 'inspectRecording').mockResolvedValue('spoken request')
      const check = spyOn(commandSafety, 'checkCommandSafety')
        .mockResolvedValueOnce({ allowed: true, reason: 'safe', cyberRisk: 0 })
        .mockResolvedValueOnce({
          allowed: false,
          reason: 'cyber_abuse',
          cyberRisk: 1,
        })
      const model = spyOn(modelCall, 'generateModelWithRetry')
      await runAgenticLoop(createMessage(), createApi(), [media], undefined, {
        commandName: 'q',
      })
      expect(check.mock.calls[1]?.[3]).toEqual([
        expect.stringContaining('spoken request'),
      ])
      expect(recordings.inspectRecording).toHaveBeenCalledTimes(1)
      expect(agentTools.executeDynamicCommandFromMessage).not.toHaveBeenCalled()
      expect(agentTools.getAgentTools).not.toHaveBeenCalled()
      expect(model).not.toHaveBeenCalled()
      expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
    },
  )

  test('propagates a completely undelivered failure for SQS retry', async () => {
    const error = new Error('delivery unavailable')
    spyOn(modelCall, 'generateModelWithRetry').mockResolvedValue(
      createModelResult({ text: 'answer' }),
    )
    spyOn(delivery, 'sendResponses').mockRejectedValue(error)
    const api = createApi()
    ;(api.sendMessage as ReturnType<typeof mock>).mockRejectedValue(
      new Error('Telegram down'),
    )
    await expect(
      runAgenticLoop(createMessage(), api, undefined, undefined, {
        bypassReplyGate: true,
      }),
    ).rejects.toBe(error)
    expect(stopThinking).toHaveBeenCalledTimes(1)
    expect(stopTyping).toHaveBeenCalledTimes(1)
  })

  test('does not retry a chat that permanently rejects the failure notice', async () => {
    spyOn(modelCall, 'generateModelWithRetry').mockResolvedValue(
      createModelResult({ text: 'answer' }),
    )
    spyOn(delivery, 'sendResponses').mockRejectedValue(
      new Error('delivery unavailable'),
    )
    const api = createApi()
    ;(api.sendMessage as ReturnType<typeof mock>).mockRejectedValue({
      error_code: 403,
      description: 'Forbidden: bot was kicked from the group chat',
    })

    await expect(
      runAgenticLoop(createMessage(), api, undefined, undefined, {
        bypassReplyGate: true,
      }),
    ).resolves.toBeUndefined()
  })

  test('does not replay acknowledged response parts if the failure notice also fails', async () => {
    spyOn(modelCall, 'generateModelWithRetry').mockResolvedValue(
      createModelResult({ text: 'answer' }),
    )
    spyOn(delivery, 'sendResponses').mockImplementation(async (params) => {
      params.onDelivered?.()
      throw new Error('second message failed')
    })
    const api = createApi()
    ;(api.sendMessage as ReturnType<typeof mock>).mockRejectedValue(
      new Error('Telegram down'),
    )
    await expect(
      runAgenticLoop(createMessage(), api, undefined, undefined, {
        bypassReplyGate: true,
      }),
    ).resolves.toBeUndefined()
    expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
  })

  test('loads context and delivers a plain model response', async () => {
    spyOn(common, 'getChatMemory').mockRejectedValue(new Error('redis down'))
    spyOn(modelCall, 'generateModelWithRetry').mockResolvedValue(
      createModelResult({ text: 'final answer' }),
    )
    const api = createApi()

    await runAgenticLoop(createMessage(), api, undefined, undefined, {
      bypassReplyGate: true,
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

  test('executes a tool and feeds its result into the next model round', async () => {
    const log = spyOn(common.logger, 'info').mockImplementation(() => {})
    const execute = mock().mockResolvedValue('lookup result: 42')
    const lookupTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'lookup',
        description: 'Look up a value',
      },
      execute,
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([lookupTool])
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'call-1',
              toolName: 'lookup',
              input: { query: 'value' },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(createModelResult({ text: 'The value is 42' }))
      .mockRejectedValue(new Error('unexpected extra model call'))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(execute).toHaveBeenCalledWith({ query: 'value' })
    for (const event of ['tool.call', 'tool.done']) {
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: 'lookup',
          toolCallId: 'call-1',
          model: CHAT_ROLE.primary.label,
        }),
        event,
      )
    }
    expect(modelSpy).toHaveBeenCalledTimes(2)
    expect(modelSpy.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'tool' }),
        ]),
      }),
    )
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'The value is 42' }],
      }),
    )
  })

  test('stops starting tool rounds after the role budget and answers from the results', async () => {
    let now = Date.now()
    spyOn(Date, 'now').mockImplementation(() => now)
    const execute = mock(async () => {
      now += CHAT_ROLE.toolLoopBudgetMs
      return 'slow result'
    })
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      {
        declaration: { type: 'function', name: 'lookup', description: 'Look' },
        execute,
      },
    ])
    const lookupCall = {
      toolCallId: 'call-1',
      toolName: 'lookup',
      input: { query: 'value' },
    }
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(createModelResult({ toolCalls: [lookupCall] }))
      .mockResolvedValueOnce(createModelResult({ text: 'From the results' }))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(
      modelSpy.mock.calls.map(([params, options]) => [
        options.metricName,
        params.toolChoice,
      ]),
    ).toEqual([
      ['routing', 'auto'],
      ['finalize', 'none'],
    ])
    const routingTools = modelSpy.mock.calls[0]?.[0].tools
    expect(routingTools).toHaveProperty('lookup')
    expect(modelSpy.mock.calls[1]?.[0].tools).toBe(routingTools)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'From the results' }],
      }),
    )
  })

  test('replaces interim text when the iteration limit leaves tool results unread', async () => {
    const execute = mock().mockResolvedValue('result')
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      {
        declaration: { type: 'function', name: 'lookup', description: 'Look' },
        execute,
      },
    ])
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
    for (let round = 0; round < CHAT_ROLE.maxToolIterations; round++) {
      modelSpy.mockResolvedValueOnce(
        createModelResult({
          text: 'Checking one more source',
          toolCalls: [
            {
              toolCallId: `call-${round}`,
              toolName: 'lookup',
              input: { round },
            },
          ],
        }),
      )
    }
    modelSpy.mockResolvedValueOnce(createModelResult({ text: 'Final answer' }))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(execute).toHaveBeenCalledTimes(CHAT_ROLE.maxToolIterations)
    expect(modelSpy.mock.calls.at(-1)?.[1].metricName).toBe('finalize')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'Final answer' }],
      }),
    )
  })

  test('does not send an earlier round preamble when the last round is empty', async () => {
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      {
        declaration: { type: 'function', name: 'lookup', description: 'Look' },
        execute: mock().mockResolvedValue('result'),
      },
    ])
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          text: 'Searching now',
          toolCalls: [{ toolCallId: 'call-0', toolName: 'lookup', input: {} }],
        }),
      )
      .mockResolvedValueOnce(createModelResult({ text: '' }))
      .mockResolvedValueOnce(createModelResult({ text: 'Final answer' }))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(modelSpy.mock.calls.at(-1)?.[1].metricName).toBe('finalize')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'Final answer' }],
      }),
    )
  })

  test.each([false, true])(
    'inspects only the requested earlier video and respects command safety (blocked=%s)',
    async (blocked) => {
      const history = [7, 8].map(
        (id) =>
          ({
            ...createMessage(''),
            message_id: id,
            forward_origin: { type: 'user' },
            video: { file_id: `clip-${id}` },
          }) as unknown as Message,
      )
      spyOn(common, 'getRecentRawHistory').mockResolvedValue(history)
      spyOn(agentTools, 'getAgentTools').mockResolvedValue([loadChatMediaTool])
      const download = spyOn(common, 'resolveMediaBuffers').mockImplementation(
        async (refs) =>
          refs.map((ref) => ({ ...ref, buffer: Buffer.from('video') })),
      )
      const inspect = spyOn(recordings, 'inspectRecording').mockResolvedValue(
        'selected video evidence',
      )
      const model = spyOn(modelCall, 'generateModelWithRetry')
        .mockImplementationOnce(async () => {
          expect(download).not.toHaveBeenCalled()
          expect(inspect).not.toHaveBeenCalled()
          return createModelResult({
            toolCalls: [
              {
                toolCallId: 'load-8',
                toolName: 'load_chat_media',
                input: { messageId: 8 },
              },
            ],
          })
        })
        .mockResolvedValueOnce(createModelResult({ text: 'answer' }))
      if (blocked) {
        spyOn(commandSafety, 'checkCommandSafety')
          .mockResolvedValueOnce({
            allowed: true,
            reason: 'safe',
            cyberRisk: 0,
          })
          .mockResolvedValueOnce({
            allowed: false,
            reason: 'cyber_abuse',
            cyberRisk: 1,
          })
      }
      const question = 'бот, что в последнем видео выше?'
      await runAgenticLoop(
        createMessage(question),
        createApi(),
        undefined,
        undefined,
        blocked ? { commandName: 'q' } : {},
      )
      expect(download).toHaveBeenCalledTimes(1)
      expect(download.mock.calls[0][0].map((ref) => ref.fileId)).toEqual([
        'clip-8',
      ])
      expect(inspect).toHaveBeenCalledTimes(1)
      expect(inspect).toHaveBeenCalledWith(
        expect.objectContaining({ fileId: 'clip-8', origin: 'history' }),
        question,
        expect.any(Number),
      )
      expect(delivery.sendResponses).toHaveBeenCalledTimes(1)
      if (blocked) {
        expect(commandSafety.createCommandSafetyReply).toHaveBeenCalledTimes(1)
        expect(model).toHaveBeenCalledTimes(1)
      } else {
        const input = JSON.stringify(model.mock.calls[1][0].messages)
        expect(input).toMatch(
          /history-message.*message_id=8.*media_id=1.*selected video evidence/,
        )
        expect(input).not.toContain('clip-7')
      }
    },
  )

  test('shows only an explicitly loaded history image in the next model round', async () => {
    const historyImage = {
      buffer: Buffer.from('selected-history-image'),
      mimeType: 'image/jpeg',
      mediaType: 'image' as const,
      origin: 'history' as const,
      fileId: 'history-file',
      context: {
        relation: 'history-message' as const,
        messageId: 8,
        text: 'one of the pictures above',
        author: 'Alice',
      },
    }
    const loadTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'load_chat_media',
        description: 'Load selected history media',
      },
      execution: ['serial'],
      execute: async () => {
        const registered = agentTools.registerToolMediaBuffers([historyImage])
        agentTools.queueModelInspectionMedia(registered)
        return 'media_id=1 message_id=8 type=image mime_type=image/jpeg'
      },
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([loadTool])
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'load-1',
              toolName: 'load_chat_media',
              input: { messageId: 8 },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createModelResult({ text: 'I can see the selected image now.' }),
      )

    await runAgenticLoop(
      createMessage('look at the picture above'),
      createApi(),
      undefined,
      undefined,
      { bypassReplyGate: true },
    )

    expect(modelSpy).toHaveBeenCalledTimes(2)
    expect(modelSpy.mock.calls[1]?.[0].messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'text',
              text: expect.stringContaining('message_id=8'),
            }),
            {
              type: 'image',
              image: historyImage.buffer,
              mediaType: 'image/jpeg',
            },
          ]),
        }),
      ]),
    )
  })

  test('passes thrown tool failures as structured error results', async () => {
    const lookupTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'lookup',
        description: 'Look up a value',
      },
      execute: mock().mockRejectedValue(new Error('service unavailable')),
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([lookupTool])
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'call-1',
              toolName: 'lookup',
              input: { query: 'value' },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createModelResult({ text: 'I could not verify the value.' }),
      )

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(modelSpy.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: 'tool',
            content: [
              expect.objectContaining({
                output: {
                  type: 'error-text',
                  value: 'service unavailable',
                },
              }),
            ],
          }),
        ]),
      }),
    )
  })

  test('lets the model explain a failed terminal video generation', async () => {
    const reason =
      "Google media generation failed (HTTP 400, content_blocked): Input blocked: real people's names or likenesses"
    spyOn(googleMedia, 'generateOmniVideo').mockRejectedValue(new Error(reason))
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([generateVideoTool])
    const explanation =
      'Google отклонил видео из-за изображения реального человека.'
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'video-call',
              toolName: 'generate_video_with_omni',
              input: { prompt: 'Animate the reference', mediaIds: [] },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(createModelResult({ text: explanation }))

    await runAgenticLoop(
      createMessage('Animate a video'),
      createApi(),
      undefined,
      undefined,
      {
        bypassReplyGate: true,
      },
    )

    expect(modelSpy).toHaveBeenCalledTimes(2)
    expect(modelSpy.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: 'tool',
            content: [
              expect.objectContaining({
                output: {
                  type: 'error-text',
                  value: `Error generating video: ${reason}`,
                },
              }),
            ],
          }),
        ]),
      }),
    )
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: explanation }],
      }),
    )
    expect(googleMedia.generateOmniVideo).toHaveBeenCalledTimes(1)
  })

  test('rewrites a refused music prompt and notes the change on the track', async () => {
    spyOn(googleMedia, 'generateLyriaMusic')
      .mockRejectedValueOnce(
        new googleMedia.LyriaPromptRefusedError(
          'Input blocked: The prompt contains sensitive words.',
        ),
      )
      .mockResolvedValueOnce({
        buffer: Buffer.from('music'),
        mimeType: 'audio/mpeg',
      })
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([generateMusicTool])
    const caption =
      'Убойный битбокс. «Терминатора» фильтр не пропустил, сделал «железного бойца».'
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'music-call',
              toolName: 'generate_music_with_lyria',
              input: {
                prompt: 'Битбокс с хуком «Вадя терминатор»',
                title: 'Вадя терминатор',
                caption: 'Убойный битбокс.',
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'music-retry',
              toolName: 'generate_music_with_lyria',
              input: {
                prompt: 'Битбокс с хуком «Вадя железный боец»',
                title: 'Вадя железный боец',
                caption,
              },
            },
          ],
        }),
      )

    await runAgenticLoop(
      createMessage('Сделай битбокс про Вадю'),
      createApi(),
      undefined,
      undefined,
      { bypassReplyGate: true },
    )

    expect(modelSpy).toHaveBeenCalledTimes(2)
    expect(modelSpy.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: 'tool',
            content: [
              expect.objectContaining({
                output: {
                  type: 'error-text',
                  value: expect.stringContaining(
                    "Google's content filter refused this music prompt",
                  ),
                },
              }),
            ],
          }),
        ]),
      }),
    )
    expect(googleMedia.generateLyriaMusic).toHaveBeenCalledTimes(2)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({
            type: 'audio',
            title: 'Вадя железный боец',
            caption,
            delivery: 'voice',
          }),
        ],
      }),
    )
  })

  test('defers content tools until data tools finish and stops after terminal media', async () => {
    const search = mock().mockResolvedValue('fresh data')
    const generateVoice = mock(async () => {
      agentTools.addResponse({ type: 'voice', buffer: Buffer.from('voice') })
      return 'Generated voice'
    })
    const tools: AgentTool[] = [
      {
        declaration: {
          type: 'function',
          name: 'web_search',
          description: 'Search',
        },
        execution: ['serial'],
        execute: search,
      },
      {
        declaration: {
          type: 'function',
          name: 'generate_voice',
          description: 'Generate voice',
        },
        execution: ['after-data', 'terminal'],
        execute: generateVoice,
      },
    ]
    spyOn(agentTools, 'getAgentTools').mockResolvedValue(tools)
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'search-1',
              toolName: 'web_search',
              input: { query: 'today' },
            },
            {
              toolCallId: 'voice-1',
              toolName: 'generate_voice',
              input: { text: 'premature' },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'voice-2',
              toolName: 'generate_voice',
              input: { text: 'fresh data' },
            },
          ],
        }),
      )
      .mockRejectedValue(new Error('unexpected extra model call'))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(search).toHaveBeenCalledTimes(1)
    expect(generateVoice).toHaveBeenCalledTimes(1)
    expect(generateVoice).toHaveBeenCalledWith({ text: 'fresh data' })
    expect(modelSpy).toHaveBeenCalledTimes(2)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({
            type: 'voice',
            buffer: Buffer.from('voice'),
          }),
        ],
      }),
    )
  })

  test('falls back to successful tool output when later synthesis fails', async () => {
    const lookupTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'lookup',
        description: 'Lookup',
      },
      execution: ['presentable'],
      execute: mock().mockResolvedValue('verified result: 42'),
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([lookupTool])
    spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'lookup-1',
              toolName: 'lookup',
              input: {},
            },
          ],
        }),
      )
      .mockRejectedValue(new Error('model unavailable'))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'verified result: 42' }],
      }),
    )
  })

  test('never starts a tool once the worker deadline has passed', async () => {
    const execute = mock().mockResolvedValue('generated')
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      {
        declaration: {
          type: 'function',
          name: 'generate_image',
          description: 'Image',
        },
        execute,
      },
    ])
    const model = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            { toolCallId: 'image-1', toolName: 'generate_image', input: {} },
          ],
        }),
      )
      .mockResolvedValueOnce(createModelResult({ text: 'Ran out of time' }))
    const invocationDeadline = Date.now() + DELIVERY_RESERVE_MS - 1

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
      invocationDeadline,
    })

    expect(execute).not.toHaveBeenCalled()
    expect(model.mock.calls[0]?.[1].deadline).toBe(
      invocationDeadline - DELIVERY_RESERVE_MS,
    )
    expect(model.mock.calls[1]?.[0].messages).toEqual(
      expect.arrayContaining([
        {
          role: 'tool',
          content: [
            expect.objectContaining({
              toolCallId: 'image-1',
              output: {
                type: 'error-text',
                value: 'Tool timed out after 0ms',
              },
            }),
          ],
        },
      ]),
    )
  })

  test('does not send raw output from tools that are not presentable', async () => {
    const historyTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'get_chat_history',
        description: 'History',
      },
      execute: mock().mockResolvedValue('[{"message_id":1}]'),
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([historyTool])
    spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'history-1',
              toolName: 'get_chat_history',
              input: {},
            },
          ],
        }),
      )
      .mockRejectedValue(new Error('model unavailable'))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    const [{ responses }] = (delivery.sendResponses as ReturnType<typeof mock>)
      .mock.calls[0]
    expect(JSON.stringify(responses)).not.toContain('message_id')
  })

  test('writes a final answer from unread results after an earlier tool collected media', async () => {
    const tools: AgentTool[] = [
      {
        declaration: {
          type: 'function',
          name: 'find_image',
          description: 'Image',
        },
        execution: ['terminal'],
        execute: mock(async () => {
          agentTools.addResponse({ type: 'voice', buffer: Buffer.from('a') })
          return 'Voice queued'
        }),
      },
      {
        declaration: {
          type: 'function',
          name: 'lookup',
          description: 'Lookup',
        },
        execute: mock().mockResolvedValue('verified result: 42'),
      },
    ]
    spyOn(agentTools, 'getAgentTools').mockResolvedValue(tools)
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          text: 'Searching now',
          toolCalls: [
            { toolCallId: 'image-1', toolName: 'find_image', input: {} },
            { toolCallId: 'lookup-1', toolName: 'lookup', input: {} },
          ],
        }),
      )
      .mockRejectedValueOnce(new Error('model unavailable'))
      .mockResolvedValueOnce(createModelResult({ text: 'The answer is 42' }))

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(modelSpy.mock.calls.at(-1)?.[1].metricName).toBe('finalize')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({ type: 'voice' }),
          { type: 'text', text: 'The answer is 42' },
        ],
      }),
    )
  })

  test('shows a failed terminal call to the model even after an earlier response', async () => {
    const generate = mock()
      .mockImplementationOnce(async () => {
        agentTools.addResponse({ type: 'voice', buffer: Buffer.from('a') })
        return 'Voice generated'
      })
      .mockRejectedValueOnce(new Error('quota exceeded'))
    const tools: AgentTool[] = [
      {
        declaration: {
          type: 'function',
          name: 'make_voice',
          description: 'Voice',
        },
        execution: ['terminal'],
        execute: generate,
      },
      {
        declaration: {
          type: 'function',
          name: 'lookup',
          description: 'Lookup',
        },
        execute: mock().mockResolvedValue('data'),
      },
    ]
    spyOn(agentTools, 'getAgentTools').mockResolvedValue(tools)
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            { toolCallId: 'voice-1', toolName: 'make_voice', input: {} },
            { toolCallId: 'lookup-1', toolName: 'lookup', input: {} },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createModelResult({
          text: 'Making the second one',
          toolCalls: [
            { toolCallId: 'voice-2', toolName: 'make_voice', input: {} },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createModelResult({ text: 'The second voice hit a quota limit' }),
      )

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

    expect(modelSpy).toHaveBeenCalledTimes(3)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({ type: 'voice' }),
          { type: 'text', text: 'The second voice hit a quota limit' },
        ],
      }),
    )
  })

  test('uses the explicit no-response fallback after empty model output', async () => {
    spyOn(modelCall, 'generateModelWithRetry').mockResolvedValue(
      createModelResult({}),
    )

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      bypassReplyGate: true,
    })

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

  test('lets the main model choose the SVG tool and delivers its image', async () => {
    const renderTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'render_svg_to_png',
        description: 'Render SVG',
      },
      execution: ['after-data', 'terminal'],
      execute: mock(async () => {
        agentTools.addResponse({ type: 'image', buffer: Buffer.from('png') })
        return 'Rendered SVG to PNG (3 bytes)'
      }),
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([renderTool])
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')
      .mockResolvedValueOnce(
        createModelResult({
          toolCalls: [
            {
              toolCallId: 'svg-call',
              toolName: 'render_svg_to_png',
              input: { svg: '<svg><circle r="10"/></svg>' },
            },
          ],
        }),
      )
      .mockRejectedValue(new Error('unexpected extra model call'))

    await runAgenticLoop(
      createMessage('/qq draw and show a graph in SVG'),
      createApi(),
      undefined,
      undefined,
      { bypassReplyGate: true, commandName: 'qq' },
    )

    expect(renderTool.execute).toHaveBeenCalledWith({
      svg: '<svg><circle r="10"/></svg>',
    })
    expect(modelSpy).toHaveBeenCalledTimes(1)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({
            type: 'image',
            buffer: Buffer.from('png'),
          }),
        ],
      }),
    )
  })

  test('keeps every tool available for mixed render requests', async () => {
    const renderTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'render_svg_to_png',
        description: 'Render SVG',
      },
      execute: mock().mockResolvedValue('rendered'),
    }
    const searchTool: AgentTool = {
      declaration: {
        type: 'function',
        name: 'web_search',
        description: 'Search the web',
      },
      execute: mock().mockResolvedValue('fresh data'),
    }
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      searchTool,
      renderTool,
    ])
    const modelSpy = spyOn(
      modelCall,
      'generateModelWithRetry',
    ).mockResolvedValue(createModelResult({ text: 'done' }))

    await runAgenticLoop(
      createMessage('search current data and draw an SVG chart'),
      createApi(),
      undefined,
      undefined,
      { bypassReplyGate: true },
    )

    expect(Object.keys(modelSpy.mock.calls[0]?.[0].tools ?? {})).toEqual([
      'web_search',
      'render_svg_to_png',
    ])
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
    const modelSpy = spyOn(
      modelCall,
      'generateModelWithRetry',
    ).mockResolvedValue(createModelResult({ text: 'answer' }))

    await runAgenticLoop(
      createMessage('ordinary request without image keywords'),
      createApi(),
      undefined,
      undefined,
      { bypassReplyGate: true },
    )

    const modelInput = modelSpy.mock.calls[0]?.[0]
    expect(modelInput?.system).toContain('message_id=8')
    expect(modelInput?.system).toContain('[media: photo]')
    expect(JSON.stringify(modelInput?.messages)).not.toContain('"type":"image"')
  })

  test('sends a user-facing failure and always stops indicators', async () => {
    const error = Object.assign(new Error('model overloaded'), { status: 503 })
    spyOn(modelCall, 'generateModelWithRetry').mockRejectedValue(error)
    const api = createApi()

    await runAgenticLoop(createMessage(), api, undefined, undefined, {
      bypassReplyGate: true,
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
    spyOn(modelCall, 'generateModelWithRetry').mockRejectedValue(
      new Error('unexpected failure'),
    )
    const api = createApi()
    const sendMessage = api.sendMessage as ReturnType<typeof mock>
    sendMessage
      .mockRejectedValueOnce({
        error_code: 400,
        description: 'Bad Request: message to be replied not found',
      })
      .mockResolvedValueOnce({ message_id: 11 })

    await runAgenticLoop(createMessage(), api, undefined, undefined, {
      bypassReplyGate: true,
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
    const modelSpy = spyOn(modelCall, 'generateModelWithRetry')

    await runAgenticLoop({ message_id: 10 } as Message, createApi())

    expect(modelSpy).not.toHaveBeenCalled()
    expect(delivery.sendResponses).not.toHaveBeenCalled()
  })
})
