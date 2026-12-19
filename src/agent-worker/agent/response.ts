import type { Message } from 'grammy/types'

import type { AgentResponse, AgentTool } from '../types'
import type { ToolExecutionResult, ToolLoopResult } from './tool-loop'
import {
  cleanModelMessage,
  getMessageMediaRefs,
  getMessageText,
  logger,
} from '@tg-bot/common'

export function getAgentDeliveryReplyMessageId(
  message: Message,
  preferReplyTargetForEmptyText = false,
): number | undefined {
  const messageId = message.message_id
  const replyMessageId = message.reply_to_message?.message_id

  if (
    preferReplyTargetForEmptyText &&
    typeof replyMessageId === 'number' &&
    !getMessageText(message).trim() &&
    !getMessageMediaRefs(message).length
  ) {
    return replyMessageId
  }

  return typeof messageId === 'number' ? messageId : replyMessageId
}

const TOOL_RESULT_FALLBACK_MAX_CHARS = 3_500

/**
 * Salvages an answer when the model wrote none. Only tools whose output is
 * already user-facing prose qualify. Keep raw history, media ids and memory
 * dumps out of the chat.
 */
export function extractFallbackTextFromToolResults(
  toolResults: ToolExecutionResult[],
  toolByName: Map<string, AgentTool>,
): string {
  const successfulResults = toolResults
    .filter(
      (result) =>
        result.status === 'success' &&
        toolByName.get(result.name)?.execution?.includes('presentable'),
    )
    .map(({ result }) => result.trim())
    .filter(Boolean)

  if (!successfulResults.length) {
    return ''
  }

  return cleanModelMessage(successfulResults.join('\n\n'))
    .slice(0, TOOL_RESULT_FALLBACK_MAX_CHARS)
    .trim()
}

export function buildResponses(
  { finalText, toolResults }: ToolLoopResult,
  toolByName: Map<string, AgentTool>,
  meta: Record<string, unknown>,
) {
  const output: AgentResponse[] = []
  const textDrafts: string[] = []
  for (const { responses } of toolResults) {
    for (const response of responses ?? []) {
      if (response.type === 'text')
        textDrafts.push(cleanModelMessage(response.text))
      else output.push(response)
    }
  }
  if (finalText) textDrafts.push(cleanModelMessage(finalText))
  const text = textDrafts.join('\n\n').trim()
  if (text) output.push({ type: 'text', text })
  if (!output.length) {
    const fallback = extractFallbackTextFromToolResults(toolResults, toolByName)
    logger.warn(
      { ...meta, toolResultCount: toolResults.length },
      fallback
        ? 'loop.tool_result_fallback_text'
        : 'loop.no_response_fallback_text',
    )
    output.push({
      type: 'text',
      text:
        fallback ||
        'Не смог собрать ответ по этому запросу. Попробуй переформулировать.',
    })
  }
  return output
}
