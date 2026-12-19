import type { Message } from 'grammy/types'

import {
  enqueueAgentWorker,
  getParsedText,
  isAgenticChatEnabled,
} from '@tg-bot/common'

export interface AgentPayload {
  message: Message
  /** Read only for jobs queued before routing was derived from commandName. */
  bypassReplyGate?: boolean
  commandName?: AgentCommandName
}

export interface AgentEditPayload {
  editedMessage: Message
  editUpdateId: number
}

export const AGENT_COMMANDS = [
  'q',
  'qq',
  'o',
  'gemma',
  'e',
  'ee',
  'ge',
  'gp',
  'de',
  'gif',
  'omni',
  'lyria',
  'lyriapro',
] as const

export type AgentCommandName = (typeof AGENT_COMMANDS)[number]

export function isAgentCommand(
  commandName: string,
): commandName is AgentCommandName {
  return (AGENT_COMMANDS as readonly string[]).includes(commandName)
}

function stripCommandText(message: Message): Message {
  if (typeof message.text === 'string') {
    return { ...message, text: getParsedText(message.text) }
  }

  if (typeof message.caption === 'string') {
    return { ...message, caption: getParsedText(message.caption) }
  }

  return message
}

/**
 * Main entry point for handling messages with the agent.
 * Waits only for the SQS SendMessage ACK, not for worker completion.
 */
export async function handleMessageWithAgent(
  message: Message,
  commandName?: AgentCommandName,
  editUpdateId?: number,
): Promise<void> {
  const chatId = message.chat?.id
  // A short cached DynamoDB read is cheaper than an SQS message plus a worker
  // invocation. The worker repeats the check as a defense against stale cache
  // entries and direct/retried queue deliveries.
  if (!chatId || !(await isAgenticChatEnabled(chatId))) {
    return
  }

  if (editUpdateId !== undefined) {
    // Older workers skip this payload because it has no new message.
    await enqueueAgentWorker<AgentEditPayload>({
      editedMessage: message,
      editUpdateId,
    })
    return
  }
  await enqueueAgentWorker<AgentPayload>(
    commandName
      ? { message: stripCommandText(message), commandName }
      : { message },
  )
}
