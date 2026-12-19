import { InputFile } from 'grammy/web'

import type { Bot } from 'grammy/web'

import { commands } from '../reply-command-names'
import { getDailyStatistics } from './daily-statistics'
import { getMetricsDashboardImage } from './metrics-dashboard'
import { buildMetricsWidgetHtml } from './metrics-widget'
import { buildStatisticsWidgetHtml } from './statistics-widget'
import {
  formatMetricsCaption,
  formatMetricsReport,
  getChatName,
  getCommandData,
  getFormattedChatStatisticsMessages,
  getMetricsReport,
  getStoredChatUsers,
  isAiAllowedChat,
  logger,
  sendRichMessageWithFallback,
  setUserOptOut,
  trySendWidget,
} from '@tg-bot/common'

const USERNAME_REGEX = /^[A-Za-z0-9_]+$/
const TELEGRAM_USERNAME_MIN_LENGTH = 5
const TELEGRAM_USERNAME_MAX_LENGTH = 32
const ALL_MENTION_BATCH_SIZE = 5
const MAX_ALL_MENTION_BATCHES = 10
const MAX_ALL_MENTION_USERS = ALL_MENTION_BATCH_SIZE * MAX_ALL_MENTION_BATCHES

interface MentionableUser {
  username?: string
  optedOut?: boolean
}

function normalizeTelegramUsername(username: string): string {
  return username.trim().replace(/^@/, '')
}

export function isTelegramUsername(username: string): boolean {
  const normalized = normalizeTelegramUsername(username)
  return (
    normalized.length >= TELEGRAM_USERNAME_MIN_LENGTH &&
    normalized.length <= TELEGRAM_USERNAME_MAX_LENGTH &&
    USERNAME_REGEX.test(normalized)
  )
}

function buildMentionMessage(users: Array<{ username: string }>) {
  return users
    .map(({ username }) => `@${normalizeTelegramUsername(username)}`)
    .join(' ')
}

function buildAllMessage(
  users: Array<{ username: string }>,
  query = '',
): string {
  const mentions = buildMentionMessage(users)
  const normalizedQuery = query.trim()
  return normalizedQuery ? `${mentions}\n${normalizedQuery}` : mentions
}

export function filterMentionableUsers(users: MentionableUser[]) {
  return users.filter((user): user is { username: string } =>
    Boolean(
      user.username?.trim() &&
      isTelegramUsername(user.username) &&
      !user.optedOut,
    ),
  )
}

function normalizeChunkSize(chunkSize: number): number {
  if (!Number.isFinite(chunkSize)) {
    return ALL_MENTION_BATCH_SIZE
  }

  const normalizedChunkSize = Math.trunc(chunkSize)
  return normalizedChunkSize > 0 ? normalizedChunkSize : ALL_MENTION_BATCH_SIZE
}

function chunkUsers<T>(users: T[], chunkSize: number): T[][] {
  const chunks: T[][] = []
  const safeChunkSize = normalizeChunkSize(chunkSize)

  for (let index = 0; index < users.length; index += safeChunkSize) {
    chunks.push(users.slice(index, index + safeChunkSize))
  }

  return chunks
}

export function buildAllMentionBatches(
  users: Array<{ username: string }>,
  query = '',
  chunkSize = ALL_MENTION_BATCH_SIZE,
): string[] {
  return chunkUsers(users, chunkSize).map((userChunk, index) =>
    buildAllMessage(userChunk, index === 0 ? query : ''),
  )
}

export function buildBatchSendOptions(
  replyToMessageId?: number,
  messageThreadId?: number,
) {
  return {
    ...(typeof replyToMessageId === 'number'
      ? { reply_parameters: { message_id: replyToMessageId } }
      : {}),
    ...(typeof messageThreadId === 'number'
      ? { message_thread_id: messageThreadId }
      : {}),
  }
}

const setupUsersCommands = (bot: Bot) => {
  bot.command(commands.statsAllTime, async (ctx) => {
    const chatId = ctx.chat?.id
    if (!chatId) return

    const messageThreadId = ctx.message?.message_thread_id
    const statistics = await getFormattedChatStatisticsMessages(chatId)
    const widget =
      statistics.users.length &&
      (await trySendWidget({
        api: ctx.api,
        chat: ctx.chat,
        html: buildStatisticsWidgetHtml(statistics.users),
        messageThreadId,
      }))
    if (widget) return widget

    const options =
      typeof messageThreadId === 'number'
        ? { message_thread_id: messageThreadId }
        : undefined

    return sendRichMessageWithFallback({
      api: ctx.api,
      chatId,
      richMessage: {
        markdown: statistics.richMarkdown,
        skip_entity_detection: true,
      },
      fallbackText: statistics.text,
      richOptions: options,
      fallbackOptions: options,
    })
  })

  bot.command(commands.statsDay, async (ctx) => {
    const { replyId } = getCommandData(ctx.message)
    const chatName = getChatName(ctx?.chat)
    const chatId = ctx?.chat?.id ?? ''

    const { message, image } = await getDailyStatistics(chatId, chatName)

    if (image) {
      return ctx.replyWithPhoto(new InputFile(image, 'stats.png'), {
        reply_parameters: { message_id: replyId },
        caption: message,
      })
    }

    return ctx.reply(message, {
      reply_parameters: { message_id: replyId },
    })
  })

  bot.command(commands.mentionAll, async (ctx) => {
    const { text, replyId } = getCommandData(ctx.message)
    const chatId = ctx.chat?.id
    const messageThreadId = ctx.message?.message_thread_id
    const replyOptions = buildBatchSendOptions(replyId, messageThreadId)
    if (!chatId) {
      return
    }

    let mentionableUsers: Array<{ username: string }>
    try {
      mentionableUsers = filterMentionableUsers(
        await getStoredChatUsers(chatId),
      )
    } catch (error) {
      logger.error({ chatId, error }, 'Failed to fetch /all chat users')
      return ctx.reply('Error while fetching users', replyOptions)
    }

    const totalMentionableUsers = mentionableUsers.length
    const isTruncated = totalMentionableUsers > MAX_ALL_MENTION_USERS
    if (isTruncated) {
      mentionableUsers = mentionableUsers.slice(0, MAX_ALL_MENTION_USERS)
    }

    const mentionBatches = buildAllMentionBatches(mentionableUsers, text)
    const [firstMessage, ...restMessages] = mentionBatches
    if (!firstMessage) {
      return ctx.reply('No valid usernames found', replyOptions)
    }

    try {
      let lastMessage = await ctx.api.sendMessage(
        chatId,
        firstMessage,
        replyOptions,
      )

      for (const message of restMessages) {
        lastMessage = await ctx.api.sendMessage(
          chatId,
          message,
          buildBatchSendOptions(lastMessage.message_id, messageThreadId),
        )
      }

      if (isTruncated) {
        await ctx.reply(
          `Sent mentions for first ${MAX_ALL_MENTION_USERS} of ${totalMentionableUsers} valid usernames.`,
          replyOptions,
        )
      }

      return lastMessage
    } catch (error) {
      logger.error({ chatId, error }, 'Failed to send /all mention batches')
      return ctx.reply('Failed to send all mention batches', replyOptions)
    }
  })

  bot.command(commands.metrics, async (ctx) => {
    if (!(await isAiAllowedChat(ctx.chat?.id))) return
    const { text, replyId } = getCommandData(ctx.message)
    const rawHours = text.trim()
    const parsedHours = rawHours ? Number(rawHours) : Number.NaN
    const hours = Number.isFinite(parsedHours) ? Math.trunc(parsedHours) : 24
    const report = await getMetricsReport(hours)

    const widget =
      report.totalOperations &&
      (await trySendWidget({
        api: ctx.api,
        chat: ctx.chat,
        html: buildMetricsWidgetHtml(report),
        replyId,
        messageThreadId: ctx.message?.message_thread_id,
      }))
    if (widget) return widget

    const fallbackText = formatMetricsReport(report)
    const image = report.totalOperations
      ? await getMetricsDashboardImage(report)
      : null

    if (image) {
      try {
        return await ctx.replyWithPhoto(
          new InputFile(image, 'ai-operations.png'),
          {
            reply_parameters: { message_id: replyId },
            caption: formatMetricsCaption(report),
          },
        )
      } catch (error) {
        logger.warn({ chatId: ctx.chat.id, error }, 'metrics.image_send_failed')
      }
    }

    return ctx.reply(fallbackText, {
      reply_parameters: { message_id: replyId },
      parse_mode: 'HTML',
    })
  })

  bot.command(commands.optOut, async (ctx) => {
    const chatId = ctx.chat?.id
    const userId = ctx.from?.id
    if (!chatId || !userId) return

    try {
      const result = await setUserOptOut(chatId, userId, true)
      if (result === 'no_chat' || result === 'no_user') {
        return ctx.reply('You have no activity recorded in this chat.')
      }
      if (result === 'already_set') {
        return ctx.reply('You are already excluded from /all mentions.')
      }
      return ctx.reply('You have been removed from /all mentions.')
    } catch (error) {
      logger.error({ chatId, userId, error }, 'Failed to process /all_opt_out')
      return ctx.reply('Failed to update your preference. Please try again.')
    }
  })

  bot.command(commands.optIn, async (ctx) => {
    const chatId = ctx.chat?.id
    const userId = ctx.from?.id
    if (!chatId || !userId) return

    try {
      const result = await setUserOptOut(chatId, userId, false)
      if (result === 'no_chat' || result === 'no_user') {
        return ctx.reply('You have no activity recorded in this chat.')
      }
      if (result === 'already_set') {
        return ctx.reply('You are already included in /all mentions.')
      }
      return ctx.reply('You have been added back to /all mentions.')
    } catch (error) {
      logger.error({ chatId, userId, error }, 'Failed to process /all_opt_in')
      return ctx.reply('Failed to update your preference. Please try again.')
    }
  })
}

export default setupUsersCommands
