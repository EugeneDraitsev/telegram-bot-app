import { mock, spyOn } from 'bun:test'

import type { ToolSet } from 'ai'
import type { Message } from 'grammy/types'

import * as agentTools from '../../tools'
import type { AgentTool } from '../../types'
import * as commandSafety from '../command-safety'
import * as delivery from '../delivery'
import * as modelCall from '../model-call'
import { CHAT_ROLE } from '../models'
import * as replyGate from '../reply-gate'
import * as common from '@tg-bot/common'

export const stopThinking = mock()
export const stopTyping = mock()

export function createMessage(text = 'bot, answer this'): Message {
  return {
    message_id: 10,
    date: 1_750_000_000,
    chat: { id: 123, type: 'group', title: 'Test chat' },
    from: { id: 7, is_bot: false, first_name: 'Eugene' },
    text,
  }
}

export function toolCall(
  toolCallId: string,
  toolName: string,
  input: unknown = {},
) {
  return { toolCallId, toolName, input }
}

export function tool(
  name: string,
  execute: AgentTool['execute'],
  execution?: AgentTool['execution'],
): AgentTool {
  return {
    declaration: { type: 'function', name, description: name },
    execute,
    execution,
  }
}

type ModelTurn = { text?: string; toolCalls?: ReturnType<typeof toolCall>[] }

export function createModelResult<TOOLS extends ToolSet = ToolSet>(
  options: ModelTurn,
) {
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

// A turn can request multiple tools, answer in text, or fail. Never let an
// unexpected extra call reach a provider.
export function mockModel(...turns: (string | ModelTurn | Error)[]) {
  const model = spyOn(modelCall, 'generateModelWithRetry').mockRejectedValue(
    new Error('unexpected extra model call'),
  )
  for (const turn of turns) {
    if (turn instanceof Error) model.mockRejectedValueOnce(turn)
    else
      model.mockResolvedValueOnce(
        createModelResult(typeof turn === 'string' ? { text: turn } : turn),
      )
  }
  return model
}

export function setupAgentLoop() {
  beforeEach(() => {
    mockModel()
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
}
