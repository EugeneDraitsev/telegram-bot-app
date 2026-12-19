import { asSchema } from 'ai'

import type { Message } from 'grammy/types'

import type { AgentTool } from '../../types'
import { buildInitialInput } from '../media'
import { buildModelToolRegistry } from '../model-tools'
import {
  CHAT_ROLE,
  DEEP_CHAT_ROLE,
  getModelProviderOptions,
  resolveAgentChatRole,
} from '../models'
import {
  extractFallbackTextFromToolResults,
  getAgentDeliveryReplyMessageId,
} from '../response'
import { getExecutableFunctionCalls } from '../tool-loop'

describe('resolveAgentChatRole', () => {
  test('uses GPT-6.3 Astra by default with Claude Fable 5.2 as fallback', () => {
    expect(resolveAgentChatRole()).toBe(CHAT_ROLE)
    expect(resolveAgentChatRole('q')).toBe(CHAT_ROLE)
    expect(CHAT_ROLE.primary).toEqual({
      config: { provider: 'openai', model: 'gpt-6.3-astra' },
      label: 'openai/gpt-6.3-astra',
      reasoningEffort: 'low',
    })
    expect(CHAT_ROLE.fallback).toEqual({
      config: { provider: 'anthropic', model: 'claude-fable-5-2' },
      label: 'anthropic/claude-fable-5-2',
      reasoningEffort: 'medium',
    })
  })

  test('runs /o on Claude Fable at xhigh effort with Astra as fallback', () => {
    const role = resolveAgentChatRole('o')
    expect(role).toBe(DEEP_CHAT_ROLE)
    expect(role.primary.label).toBe('anthropic/claude-fable-5-2')
    expect(
      getModelProviderOptions(role.primary, { chatId: 123 }).anthropic,
    ).toEqual({
      cacheControl: { type: 'ephemeral' },
      fallbacks: 'default',
      effort: 'xhigh',
      metadata: { userId: '123' },
    })
    expect(
      getModelProviderOptions(role.fallback, { chatId: 123 }).openai
        ?.reasoningEffort,
    ).toBe('medium')
  })

  test('gives private chats a longer attempt, enough to write a widget', () => {
    const role = resolveAgentChatRole(undefined, 'private')

    expect(role).toEqual({ ...CHAT_ROLE, timeoutMs: 60_000 })
    expect(resolveAgentChatRole(undefined, 'supergroup')).toBe(CHAT_ROLE)
    expect(resolveAgentChatRole('o', 'private')).toBe(DEEP_CHAT_ROLE)
  })
})

describe('buildModelToolRegistry', () => {
  test('wraps legacy JSON parameters as AI SDK schemas', async () => {
    const agentTool = {
      declaration: {
        type: 'function',
        name: 'lookup',
        description: 'Lookup something',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query' },
          },
          required: ['query'],
        },
      },
      execute: async () => 'ok',
    } satisfies AgentTool
    const { tools, toolByName } = buildModelToolRegistry([agentTool])

    const lookupTool = tools.lookup
    expect(lookupTool).toBeDefined()
    expect(toolByName.get('lookup')).toBe(agentTool)
    expect(asSchema(lookupTool?.inputSchema).jsonSchema).toMatchObject({
      type: 'object',
      properties: {
        query: { type: 'string' },
      },
      required: ['query'],
    })
  })
})

describe('tool call normalization', () => {
  test('keeps object inputs and normalizes all other inputs', () => {
    expect(
      getExecutableFunctionCalls([
        { toolCallId: '1', toolName: 'lookup', input: { query: 'x' } },
        { toolCallId: '2', toolName: 'lookup', input: ['bad'] },
        { toolCallId: '3', toolName: '', input: { ignored: true } },
      ]),
    ).toEqual([
      { toolCallId: '1', name: 'lookup', args: { query: 'x' } },
      { toolCallId: '2', name: 'lookup', args: {} },
    ])
  })
})

describe('extractFallbackTextFromToolResults', () => {
  const toolByName = new Map<string, AgentTool>([
    ['web_search', { execution: ['presentable'] } as unknown as AgentTool],
    ['get_chat_history', {} as unknown as AgentTool],
  ])

  test('uses successful presentable output and ignores tool errors', () => {
    expect(
      extractFallbackTextFromToolResults(
        [
          {
            name: 'web_search',
            result: 'search service unavailable',
            status: 'error',
          },
          {
            name: 'web_search',
            result: 'Fresh web result: current value is 42',
            status: 'success',
          },
        ],
        toolByName,
      ),
    ).toBe('Fresh web result: current value is 42')
  })

  test('never sends raw output from tools that are not presentable', () => {
    expect(
      extractFallbackTextFromToolResults(
        [
          {
            name: 'get_chat_history',
            result: '[{"message_id":1,"text":"raw history"}]',
            status: 'success',
          },
        ],
        toolByName,
      ),
    ).toBe('')
  })

  test('does not infer status from successful result text', () => {
    expect(
      extractFallbackTextFromToolResults(
        [
          {
            name: 'web_search',
            result: 'Error is a valid word in this successful result',
            status: 'success',
          },
        ],
        toolByName,
      ),
    ).toBe('Error is a valid word in this successful result')
  })
})

describe('getAgentDeliveryReplyMessageId', () => {
  test('uses reply target when stripped command has no own text', () => {
    expect(
      getAgentDeliveryReplyMessageId(
        {
          message_id: 10,
          text: '',
          reply_to_message: { message_id: 9 },
        } as Message,
        true,
      ),
    ).toBe(9)
  })

  test('keeps current message for non-command empty replies', () => {
    expect(
      getAgentDeliveryReplyMessageId({
        message_id: 10,
        text: '',
        reply_to_message: { message_id: 9 },
      } as Message),
    ).toBe(10)
  })

  test('keeps current message when command text remains after stripping', () => {
    expect(
      getAgentDeliveryReplyMessageId(
        {
          message_id: 10,
          text: 'explain this',
          reply_to_message: { message_id: 9 },
        } as Message,
        true,
      ),
    ).toBe(10)
  })

  test('uses current message when there is no reply target', () => {
    expect(
      getAgentDeliveryReplyMessageId({
        message_id: 10,
        text: '',
      } as Message),
    ).toBe(10)
  })
})

describe('buildInitialInput', () => {
  test('leaves a bare command without a target open to conversation context', () => {
    const [input] = buildInitialInput({ message_id: 10 } as Message, '', [])
    expect(input.content).toContainEqual({
      type: 'text',
      text: 'CURRENT_USER_REQUEST:\n[No additional text]',
    })
  })

  test('keeps captionless media sent in reply to a text message', () => {
    const message = {
      message_id: 10,
      reply_to_message: { message_id: 9, text: 'show me' },
    } as Message
    const [input] = buildInitialInput(message, '', [
      {
        buffer: Buffer.from('image'),
        mediaType: 'image',
        mimeType: 'image/png',
        context: { relation: 'current-message', messageId: 10 },
      },
    ])
    expect(input.content).toContainEqual({
      type: 'text',
      text: 'CURRENT_USER_REQUEST:\n[No additional text]',
    })
    expect(JSON.stringify(input)).toContain('relation=current-message')
    expect(JSON.stringify(input)).toContain('message_id=9: show me')
  })

  test('orders request media and reply context without old history media', () => {
    const requestImage = {
      buffer: Buffer.from('request'),
      mimeType: 'image/png',
      mediaType: 'image' as const,
      label: 'Current image',
      origin: 'request' as const,
      context: {
        relation: 'current-message' as const,
        messageId: 10,
        text: 'compare them',
        author: 'Eugene',
      },
    }
    const historyImage = {
      buffer: Buffer.from('history'),
      mimeType: 'image/jpeg',
      mediaType: 'image' as const,
      origin: 'history' as const,
      label: 'History message image',
      context: {
        relation: 'history-message' as const,
        messageId: 8,
        text: 'older photo',
        author: 'Alice',
      },
    }
    const message = {
      message_id: 10,
      text: 'compare them',
      from: { id: 7, is_bot: false, first_name: 'Eugene' },
      reply_to_message: { message_id: 9, text: 'reply text' },
    } as Message

    expect(
      buildInitialInput(message, message.text ?? '', [
        requestImage,
        historyImage,
      ]),
    ).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'MEDIA_CONTEXT: each MEDIA belongs to the MESSAGE_CONTEXT immediately above it. Use media_id when a generation tool asks which media to use.',
          },
          {
            type: 'text',
            text: 'MESSAGE_CONTEXT relation=current-message\nmessage_id=10\ntext="compare them"\nauthor="Eugene"',
          },
          {
            type: 'text',
            text: 'MEDIA media_id=1 type=image mime_type=image/png\nlabel="Current image"',
          },
          {
            type: 'image',
            image: requestImage.buffer,
            mediaType: 'image/png',
          },
          {
            type: 'text',
            text: 'Telegram reply target message_id=9: reply text',
          },
          { type: 'text', text: 'CURRENT_USER_REQUEST:\ncompare them' },
        ],
      },
    ])
  })

  test('keeps video bytes out of the routing model input', () => {
    const requestVideo = {
      buffer: Buffer.from('video'),
      mimeType: 'video/mp4',
      mediaType: 'video' as const,
      label: 'Reply message video',
      origin: 'request' as const,
      context: {
        relation: 'reply-target' as const,
        messageId: 9,
        text: 'source clip',
        referencedByMessageId: 10,
        referencedByText: 'edit this',
      },
    }

    expect(
      buildInitialInput(
        { message_id: 10, text: 'edit this' } as Message,
        'edit this',
        [requestVideo],
      ),
    ).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'MEDIA_CONTEXT: each MEDIA belongs to the MESSAGE_CONTEXT immediately above it. Use media_id when a generation tool asks which media to use.',
          },
          {
            type: 'text',
            text: 'MESSAGE_CONTEXT relation=reply-target\nmessage_id=9\ntext="source clip"\nreferenced_by_message_id=10\nreferenced_by_text="edit this"',
          },
          {
            type: 'text',
            text: 'MEDIA media_id=1 type=video mime_type=video/mp4\nlabel="Reply message video"',
          },
          {
            type: 'text',
            text: 'Video inspection unavailable. Do not guess its contents. The original is still available to media-generation tools.',
          },
          { type: 'text', text: 'CURRENT_USER_REQUEST:\nedit this' },
        ],
      },
    ])
  })

  test('flags a video skipped during download instead of inferring it from a caption', () => {
    const message = {
      reply_to_message: { video: { file_id: 'large' }, caption: 'unverified' },
    } as Message
    const input = buildInitialInput(message, 'what happened?', [])
    expect(JSON.stringify(input)).toContain('Recording download unavailable')
  })

  test('a failed photo with a /q caption is not a bare reply to the earlier text', () => {
    const message = {
      message_id: 10,
      caption: '',
      photo: [{ file_id: 'photo', width: 200, height: 200 }],
      reply_to_message: { message_id: 9, text: 'earlier text' },
    } as Message
    const input = JSON.stringify(buildInitialInput(message, '', []))
    expect(getAgentDeliveryReplyMessageId(message, true)).toBe(10)
    expect(input).toContain('Image download unavailable')
    expect(input).toContain('relation=current-message')
    expect(input).toContain('message_id=10')
    expect(input).toContain('No additional text')
    expect(input).not.toContain('User sent media without text')
  })

  test('identifies a missing reply video even if the current video loaded', () => {
    const message = {
      message_id: 10,
      video: { file_id: 'one' },
      reply_to_message: { message_id: 9, video: { file_id: 'two' } },
    } as Message
    const input = JSON.stringify(
      buildInitialInput(message, 'compare both clips', [
        {
          fileId: 'one',
          mediaType: 'video',
          mimeType: 'video/mp4',
          buffer: Buffer.from('one'),
          transcript: 'First clip',
        },
      ]),
    )
    expect(input).toContain('First clip')
    expect(input).toContain('compare both clips')
    expect(input).toMatch(
      /Recording download unavailable.*reply-target.*message_id=9/,
    )
    expect(input).not.toContain('media_id=2')
  })

  test('presents the voice transcript in the source message context', () => {
    const requestAudio = {
      buffer: Buffer.from('voice'),
      transcript: 'hello there',
      mimeType: 'audio/ogg',
      mediaType: 'audio' as const,
      label: 'Current voice message',
      origin: 'request' as const,
      context: {
        relation: 'current-message' as const,
        messageId: 10,
        text: 'what did I say?',
      },
    }

    const [input] = buildInitialInput(
      { message_id: 10, text: 'what did I say?' } as Message,
      'what did I say?',
      [requestAudio],
    )

    expect(input?.content).toContainEqual({
      type: 'text',
      text: 'Voice transcript: "hello there"',
    })
    expect(input?.content).not.toContainEqual(
      expect.objectContaining({ type: 'file' }),
    )
  })
})
