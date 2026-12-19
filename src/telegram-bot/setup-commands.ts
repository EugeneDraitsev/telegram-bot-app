import type { Message } from 'grammy/types'
import type { Bot, Context } from 'grammy/web'

import { AGENT_COMMANDS, handleMessageWithAgent, isAgentCommand } from './agent'
import {
  getRegisteredCommandName,
  isCommandAddressedToAnotherBot,
} from './command-registry'
import { REPLY_COMMANDS } from './reply-command-names'
import { enqueueReplyWorker, getRecordingRefs } from '@tg-bot/common'

export const commandRegistry: ReadonlySet<string> = new Set([
  ...REPLY_COMMANDS,
  ...AGENT_COMMANDS,
])

type MessageTextKey = 'text' | 'caption'

function normalizeCommandText(
  text: string,
  entity: { offset: number; length: number },
  commandName: string,
): string {
  const start = entity.offset
  const end = entity.offset + entity.length
  const normalizedCommand = text
    .slice(start, end)
    .replace(/^\/[A-Za-z0-9_]+/, `/${commandName}`)

  return `${text.slice(0, start)}${normalizedCommand}${text.slice(end)}`
}

function normalizeCommandMessage(
  message: Message,
  commandName: string,
): Message {
  const key: MessageTextKey | undefined =
    typeof message.text === 'string'
      ? 'text'
      : typeof message.caption === 'string'
        ? 'caption'
        : undefined
  const entities = key === 'text' ? message.entities : message.caption_entities
  const entity = entities?.find(
    (item) => item.type === 'bot_command' && item.offset === 0,
  )
  if (!key || !entity) {
    return message
  }

  const normalizedText = normalizeCommandText(
    message[key] ?? '',
    entity,
    commandName,
  )
  if (key === 'text' && normalizedText === message.text) {
    return message
  }

  if (key === 'caption') {
    return {
      ...message,
      text: normalizedText,
      entities: message.caption_entities,
    }
  }

  return { ...message, text: normalizedText }
}

export function getIncomingMessage(ctx: Context): Message | undefined {
  if (ctx.message) return ctx.message
  const post = ctx.channelPost
  // Keep album siblings so the worker can resolve a mixed photo/video post.
  if (
    post &&
    ((post.text || post.caption)?.startsWith('/') ||
      post.media_group_id ||
      post.reply_to_message?.media_group_id ||
      getRecordingRefs(post).length ||
      (post.reply_to_message && getRecordingRefs(post.reply_to_message).length))
  ) {
    return post
  }
  return undefined
}

export function setupIngressDispatch(bot: Bot) {
  bot.on('edited_message', async (ctx) => {
    const message = ctx.editedMessage
    if (message.text || message.caption) {
      await handleMessageWithAgent(message, undefined, ctx.update.update_id)
    }
  })

  bot.on(['message', 'channel_post'], async (ctx, next) => {
    const message = getIncomingMessage(ctx)
    if (!message) return
    // Forwarded slash commands (including dynamic ones) are history only.
    if (
      message.forward_origin &&
      (message.text || message.caption)?.trimStart().startsWith('/')
    )
      return

    const commandName = getRegisteredCommandName(
      message,
      commandRegistry,
      ctx.me?.username,
    )
    if (commandName) {
      if (isAgentCommand(commandName)) {
        await handleMessageWithAgent(message, commandName)
      } else {
        await enqueueReplyWorker({
          update_id: ctx.update.update_id,
          message: normalizeCommandMessage(message, commandName),
        })
      }
      return
    }

    await next()
    const isOtherBotCommand = isCommandAddressedToAnotherBot(
      message,
      ctx.me?.username,
    )
    const isCaptionlessAlbumMessage = Boolean(
      message.media_group_id && !message.text && !message.caption,
    )

    if (isOtherBotCommand || isCaptionlessAlbumMessage || !ctx.chat?.id) {
      return
    }

    await handleMessageWithAgent(message)
  })
}
