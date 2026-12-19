import type { Message } from 'grammy/types'

import { extractErrorInfo, withTimeout } from './utils'
import {
  DEFAULT_AGENT_HISTORY_LIMIT,
  formatHistoryForDisplay,
  getChatMemory,
  getGlobalMemory,
  getMessageContextText,
  getRecentRawHistory,
  logger,
  type MediaBuffer,
} from '@tg-bot/common'

const AGENT_PRELOAD_TIMEOUT_MS = 3_000

export async function preloadWithFallback<T>(params: {
  chatId: number
  name: string
  load: () => Promise<T>
  fallback: T
}): Promise<T> {
  const startedAt = Date.now()
  try {
    return await withTimeout(
      params.load(),
      AGENT_PRELOAD_TIMEOUT_MS,
      new Error(
        `${params.name} preload timed out after ${AGENT_PRELOAD_TIMEOUT_MS}ms`,
      ),
    )
  } catch (error) {
    logger.warn(
      {
        chatId: params.chatId,
        name: params.name,
        durationMs: Date.now() - startedAt,
        error: extractErrorInfo(error),
      },
      'loop.preload_failed',
    )
    return params.fallback
  }
}

export function loadAgentHistory(message: Message) {
  const chatId = message.chat.id
  return preloadWithFallback<Message[]>({
    chatId,
    name: 'recent_history',
    load: () =>
      getRecentRawHistory(chatId, DEFAULT_AGENT_HISTORY_LIMIT, message),
    fallback: [],
  })
}

export function historyPreview(
  messages: Message[],
  limit = DEFAULT_AGENT_HISTORY_LIMIT,
) {
  return messages.length
    ? formatHistoryForDisplay(messages, { limit, includeHeader: false })
    : ''
}

export async function loadAgentMemory(chatId: number) {
  const [chatMemory, globalMemory] = await Promise.all([
    preloadWithFallback({
      chatId,
      name: 'chat_memory',
      load: () => getChatMemory(chatId),
      fallback: '',
    }),
    preloadWithFallback({
      chatId,
      name: 'global_memory',
      load: getGlobalMemory,
      fallback: '',
    }),
  ])
  return { chatMemory, memoryBlock: buildMemoryBlock(chatMemory, globalMemory) }
}

interface BuildContextOptions {
  recentHistory?: string
  commandName?: string
}

export function buildContextBlock(
  message: Message,
  textContent: string,
  hasMedia: boolean,
  mediaBuffers?: MediaBuffer[],
  options: BuildContextOptions = {},
): string {
  const currentDate = new Date().toLocaleDateString('sv-SE', {
    timeZone: 'Europe/Stockholm',
  })

  // Build media summary
  let mediaSummary = String(hasMedia)
  if (mediaBuffers?.length) {
    const counts: Record<string, number> = {}
    for (const m of mediaBuffers) {
      counts[m.mediaType] = (counts[m.mediaType] || 0) + 1
    }
    mediaSummary = Object.entries(counts)
      .map(([type, count]) => `${type}: ${count}`)
      .join(', ')
  }
  const lines = [
    'CONTEXT:',
    `- Current date (Europe/Stockholm): ${currentDate}`,
    `- User: ${message.from?.first_name || 'Unknown'} (@${message.from?.username || 'no username'})`,
    `- Chat type: ${message.chat?.type || 'unknown'}`,
    `- Has attached media: ${mediaSummary}`,
  ]

  if (options.commandName && !textContent.trim()) {
    lines.push(
      `- The user explicitly invoked /${options.commandName} without additional text.`,
    )
  }

  if (mediaBuffers?.length) {
    lines.push(
      '- Media formatting: the user input contains ordered MESSAGE_CONTEXT blocks followed by their MEDIA items. Each MEDIA has a stable 1-based media_id for generation tools.',
    )
  }

  if (message.reply_to_message) {
    const replyTarget = message.reply_to_message
    const replyText = getMessageContextText(replyTarget)
    const replyLabel =
      typeof replyTarget.message_id === 'number'
        ? `message_id=${replyTarget.message_id}`
        : 'message_id=unknown'
    lines.push(
      `- Telegram reply target (${replyLabel}): ${JSON.stringify(replyText)}`,
    )
    if (replyTarget.forward_origin)
      lines.push('- The reply target is a forward.')
    if (message.quote?.text) {
      lines.push(
        `- Quoted fragment from reply target: ${JSON.stringify(message.quote.text)}`,
      )
    }
  }

  if (options.recentHistory) {
    lines.push(`- Recent chat history:\n${options.recentHistory}`)
  }

  return lines.join('\n')
}

export function buildMemoryBlock(
  chatMemory: string,
  globalMemory: string,
): string {
  const lines = ['MEMORY:']

  lines.push(`- Chat memory:\n${chatMemory || '(empty)'}`)
  lines.push(`- Global memory:\n${globalMemory || '(empty)'}`)

  return lines.join('\n')
}
