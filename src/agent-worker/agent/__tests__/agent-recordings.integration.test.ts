import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import * as recordings from '../../services/recording-understanding'
import * as agentTools from '../../tools'
import { loadChatMediaTool } from '../../tools/load-chat-media.tool'
import { runAgenticLoop } from '../agentic-loop'
import * as commandSafety from '../command-safety'
import * as delivery from '../delivery'
import * as replyGate from '../reply-gate'
import {
  createMessage,
  createModelResult,
  mockModel,
  setupAgentLoop,
  tool,
  toolCall,
} from './agent-loop-fixtures'
import { createApi } from './telegram-api'
import * as common from '@tg-bot/common'

describe('runAgenticLoop · media and recordings', () => {
  setupAgentLoop()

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
      const model = mockModel().mockImplementation(async () => {
        expect(agentTools.requireToolContext().mediaBuffers).toEqual([media])
        return createModelResult({ text: 'answer' })
      })
      await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
        loadMedia,
        bypassReplyGate,
      })
      expect(loadMedia).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(model.mock.calls[0]?.[0].messages)).toContain(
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
    const model = mockModel().mockImplementation(async () => {
      expect(agentTools.requireToolContext().mediaBuffers?.[0]?.buffer).toBe(
        media.buffer,
      )
      return createModelResult({ text: 'answer' })
    })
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
    const model = mockModel('answer')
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
      const model = mockModel()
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
      const model = mockModel()
        .mockImplementationOnce(async () => {
          expect(download).not.toHaveBeenCalled()
          expect(inspect).not.toHaveBeenCalled()
          return createModelResult({
            toolCalls: [
              toolCall('load-8', 'load_chat_media', { messageId: 8 }),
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
    const loadTool = tool(
      'load_chat_media',
      async () => {
        const registered = agentTools.registerToolMediaBuffers([historyImage])
        agentTools.queueModelInspectionMedia(registered)
        return 'media_id=1 message_id=8 type=image mime_type=image/jpeg'
      },
      ['serial'],
    )
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([loadTool])
    const model = mockModel(
      {
        toolCalls: [toolCall('load-1', 'load_chat_media', { messageId: 8 })],
      },
      'I can see the selected image now.',
    )

    await runAgenticLoop(
      createMessage('look at the picture above'),
      createApi(),
      undefined,
      undefined,
      { bypassReplyGate: true },
    )

    expect(model).toHaveBeenCalledTimes(2)
    expect(model.mock.calls[1]?.[0].messages).toEqual(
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
})
