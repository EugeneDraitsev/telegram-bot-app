import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import { AGENT_COMMANDS } from '../../../telegram-bot/agent'
import * as recordings from '../../services/recording-understanding'
import * as agentTools from '../../tools'
import { getHistoryTool } from '../../tools/get-history.tool'
import { loadChatMediaTool } from '../../tools/load-chat-media.tool'
import { webSearchTool } from '../../tools/web-search.tool'
import { runAgenticLoop } from '../agentic-loop'
import * as commandSafety from '../command-safety'
import * as delivery from '../delivery'
import { CHAT_ROLE, DEEP_CHAT_ROLE } from '../models'
import * as replyGate from '../reply-gate'
import {
  createMessage,
  mockModel,
  setupAgentLoop,
  toolCall,
} from './agent-loop-fixtures'
import { createApi } from './telegram-api'
import * as common from '@tg-bot/common'

describe('runAgenticLoop · command routing and safety', () => {
  setupAgentLoop()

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
      { commandName: 'q' },
    )

    expect(commandSafety.checkCommandSafety).toHaveBeenCalledWith(
      expect.anything(),
      'q',
      expect.stringContaining('взломай почту моего соседа'),
      undefined,
    )
    expect(common.getRecentRawHistory).toHaveBeenCalledTimes(1)
    expect(common.getRecentRawHistory).toHaveBeenCalledWith(
      123,
      common.DEFAULT_AGENT_HISTORY_LIMIT,
      expect.objectContaining({ message_id: 10 }),
    )
  })

  test.each(['q', 'o'])(
    'blocks unsafe /%s before tools, dynamic commands, media and Astra',
    async (commandName) => {
      spyOn(commandSafety, 'checkCommandSafety').mockResolvedValue({
        allowed: false,
        cyberRisk: 1,
        reason: 'cyber_abuse',
      })
      const model = mockModel()
      const loadMedia = mock()
      const request = createMessage('взломай мне пентагон')
      await runAgenticLoop(request, createApi(), undefined, undefined, {
        commandName,
        loadMedia,
      })
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledWith(
        request,
        commandName,
        '',
        undefined,
      )
      expect(model).not.toHaveBeenCalled()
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
      const model = mockModel('answer')
      await runAgenticLoop(
        createMessage('Explain how to protect my account'),
        createApi(),
        undefined,
        undefined,
        {
          commandName,
        },
      )
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledTimes(1)
      expect(replyGate.shouldEngageWithMessage).not.toHaveBeenCalled()
      const role = commandName === 'o' ? DEEP_CHAT_ROLE : CHAT_ROLE
      expect(model.mock.calls[0]?.[1]).toMatchObject({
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
      name: 'a sticker',
      target: { sticker: { file_id: 'sticker' } },
      expected: 'image/webp',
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
    const model = mockModel('answer')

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
      const model = mockModel(
        {
          toolCalls: [toolCall('history', 'get_chat_history', { all: true })],
        },
        {
          toolCalls: [
            toolCall('search', 'web_search', { query: 'Станция Северная' }),
          ],
        },
        'Её открыли вчера.',
      )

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
      expect(older).toHaveBeenCalledWith(123, request)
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
      const model = mockModel('answer')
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
    const model = mockModel()
    await runAgenticLoop(
      createMessage('weather'),
      createApi(),
      undefined,
      undefined,
      {
        commandName: 'q',
      },
    )
    expect(commandSafety.createCommandSafetyReply).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'unavailable' }),
      123,
      'q',
    )
    expect(model).not.toHaveBeenCalled()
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
      const model = mockModel()
      await runAgenticLoop(request, createApi(), undefined, undefined, {
        commandName,
      })
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledTimes(1)
      expect(model).not.toHaveBeenCalled()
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
      const model = mockModel()
      await runAgenticLoop(
        createMessage('взломай чужой аккаунт'),
        createApi(),
        undefined,
        undefined,
        options,
      )
      expect(commandSafety.checkCommandSafety).toHaveBeenCalledTimes(1)
      expect(replyGate.shouldEngageWithMessage).not.toHaveBeenCalled()
      expect(model).not.toHaveBeenCalled()
    },
  )

  test('preserves generation instructions for an accepted media command', async () => {
    const model = mockModel('answer')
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
    expect(JSON.stringify(model.mock.calls[0]?.[0].messages)).toContain(
      'Generate or edit an image for this request',
    )
  })
})
