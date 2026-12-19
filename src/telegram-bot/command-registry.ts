import type { Message, MessageEntity } from 'grammy/types'

export type CommandRegistry = {
  has(command: string): boolean
}

const BOT_COMMAND_REGEX = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?$/

type ParsedCommand = {
  command: string
  targetBot?: string
}

function normalizeBotUsername(username?: string): string | undefined {
  return username?.trim().replace(/^@/, '').toLowerCase() || undefined
}

function parseEntityCommand(
  text: string | undefined,
  entities: MessageEntity[] | undefined,
): ParsedCommand | null {
  const entity = entities?.find(
    (item) => item.type === 'bot_command' && item.offset === 0,
  )
  if (!text || !entity) {
    return null
  }

  const rawCommand = text.slice(entity.offset, entity.offset + entity.length)
  const match = rawCommand.match(BOT_COMMAND_REGEX)
  if (!match?.[1]) {
    return null
  }

  return {
    command: match[1].toLowerCase(),
    targetBot: normalizeBotUsername(match[2]),
  }
}

function extractEntityCommand(
  text: string | undefined,
  entities: MessageEntity[] | undefined,
  botUsername?: string,
): string | null {
  const parsed = parseEntityCommand(text, entities)
  const ownBot = normalizeBotUsername(botUsername)
  if (parsed?.targetBot && ownBot && parsed.targetBot !== ownBot) {
    return null
  }

  return parsed?.command ?? null
}

export function isCommandAddressedToAnotherBot(
  message: Message | undefined,
  botUsername?: string,
): boolean {
  const ownBot = normalizeBotUsername(botUsername)
  if (!message || !ownBot) {
    return false
  }

  const targetBot =
    parseEntityCommand(message.text, message.entities)?.targetBot ??
    parseEntityCommand(message.caption, message.caption_entities)?.targetBot

  return Boolean(targetBot && targetBot !== ownBot)
}

export function getRegisteredCommandName(
  message: Message | undefined,
  registry: CommandRegistry,
  botUsername?: string,
): string | null {
  if (!message || message.forward_origin) {
    return null
  }

  const command =
    extractEntityCommand(message.text, message.entities, botUsername) ??
    extractEntityCommand(message.caption, message.caption_entities, botUsername)

  return command && registry.has(command) ? command : null
}
