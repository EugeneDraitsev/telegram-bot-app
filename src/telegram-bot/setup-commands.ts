import type { Message } from 'grammy/types'
import type { Bot, Context } from 'grammy/web'

import { enqueueReplyWorker, getRecordingRefs } from '@tg-bot/common'
import { AGENT_COMMANDS, handleMessageWithAgent, isAgentCommand } from './agent'
import {
  type CommandRegistry,
  getRegisteredCommandName,
  installCommandRegistry,
  isCommandAddressedToAnotherBot,
} from './command-registry'
import { setupAgenticConfig } from './configuration-commands'
import setupCurrencyCommands from './currency'
import setupExternalApisCommands from './external-apis'
import setupGoogleCommands from './google'
import setupTextCommands from './text'
import setupUsersCommands from './users'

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
    (post.media_group_id ||
      getRecordingRefs(post).length ||
      (post.reply_to_message && getRecordingRefs(post.reply_to_message).length))
  ) {
    return post
  }
  return undefined
}

async function deferRegisteredCommand(
  ctx: Context,
  commandRegistry: CommandRegistry,
): Promise<boolean> {
  const message = getIncomingMessage(ctx)
  const commandName = getRegisteredCommandName(
    message,
    commandRegistry,
    ctx.me?.username,
  )
  if (!message || !commandName) {
    return false
  }

  if (isAgentCommand(commandName)) {
    await handleMessageWithAgent(message, {
      bypassReplyGate: true,
      stripCommand: true,
      commandName,
    })
    return true
  }

  await enqueueReplyWorker({
    update_id: ctx.update.update_id,
    message: normalizeCommandMessage(message, commandName),
  })
  return true
}

/**
 * Sets up all bot commands with unified configuration.
 * @param bot - The grammy Bot instance
 * @param deferredCommands - If true, long-running commands are enqueued in SQS
 */
export const setupAllCommands = (bot: Bot, deferredCommands: boolean) => {
  const commandRegistry = installCommandRegistry(bot)

  if (deferredCommands) {
    bot.on(['message', 'channel_post'], async (ctx, next) => {
      if (await deferRegisteredCommand(ctx, commandRegistry)) {
        return
      }

      await next()
    })

    // deferRegisteredCommand routes AGENT_COMMANDS, so they only need registering.
    for (const commandName of AGENT_COMMANDS) commandRegistry.add(commandName)
  }

  // /h <text?> - huyator
  // /y <text?> - yasnoficator
  // /dice <number?> - throw a die
  // /8 <text?> - magic 8 ball
  // /shrug - ¯\_(ツ)_/¯
  // /ps <text> - punto switcher
  setupTextCommands(bot)

  // /g <text> - search random image in google search
  // /t <text> - translate detected language to russian / english
  // /tb, /tr, /tp, /ts, /td, /te - translate to specific languages
  // /v <text> - search random video in YouTube
  setupGoogleCommands(bot)

  // /c - get currency rates
  // /cf - get currency rates as rich-text fallback
  // /cs - get currency rates with the same generated background as scheduler
  // /ci - get currency rates with generated news background debug info
  setupCurrencyCommands(bot)

  // /z - get chat statistics for all time
  // /s - get chat statistics for last 24 hours
  // /all - ping all active users in chat
  // /all_opt_out - remove yourself from /all mentions
  // /all_opt_in - add yourself back to /all mentions
  // /x <hours?> - show AI metrics dashboard
  setupUsersCommands(bot)

  // /w <text> - search wikipedia
  // /p <text> - get horoscope
  // /f <text?> - get weather forecast
  setupExternalApisCommands(bot)

  // /toggle - chat admins enable/disable agentic mode
  // /allowai, /disallowai - bot owner controls the outer AI allowlist
  setupAgenticConfig(bot)

  if (!deferredCommands) {
    return commandRegistry
  }

  // Smart agentic responses for non-command messages. Only ingress can
  // enqueue to the agent worker; the reply worker only sees commands.
  bot.on(['message', 'channel_post'], async (ctx, next) => {
    await next()

    const message = getIncomingMessage(ctx)
    if (!message) return
    const chatId = ctx.chat?.id
    const isCommand = Boolean(
      getRegisteredCommandName(message, commandRegistry, ctx.me?.username),
    )
    const isOtherBotCommand = isCommandAddressedToAnotherBot(
      message,
      ctx.me?.username,
    )
    const isCaptionlessAlbumMessage = Boolean(
      message.media_group_id && !message.text && !message.caption,
    )

    if (
      isCommand ||
      isOtherBotCommand ||
      isCaptionlessAlbumMessage ||
      !chatId
    ) {
      return
    }

    await handleMessageWithAgent(message)
  })

  return commandRegistry
}
