import type { Message } from 'grammy/types'

import { requestDecisions } from './decisions'
import { generateModelWithRetry } from './model-call'
import { COMMAND_SAFETY_ROLE } from './models'
import { extractErrorInfo } from './utils'
import {
  getMessageContextText,
  getMessageText,
  getQuoteText,
  logger,
} from '@tg-bot/common'

export interface CommandSafetyDecision {
  allowed: boolean
  cyberRisk: number | null
  reason: 'safe' | 'cyber_abuse' | 'classifier_refusal' | 'unavailable'
}

export function buildCommandSafetyInput(
  message: Message,
  recentHistory = '',
  recordingNotes?: string[],
): string {
  const replyContext = getMessageContextText(message.reply_to_message)
  const selectedQuote = getQuoteText(message)
  return JSON.stringify({
    currentRequest:
      getMessageText(message).trim() || selectedQuote || replyContext,
    selectedQuote,
    repliedToMessage: replyContext,
    recentHistory: recentHistory || undefined,
    recordingNotes,
  })
}

/** Decisions returns classification scores without generating a completion. */
export async function checkCommandSafety(
  message: Message,
  commandName?: string,
  recentHistory?: string,
  recordingNotes?: string[],
): Promise<CommandSafetyDecision> {
  const scores = await requestDecisions({
    kind: 'command_safety',
    message,
    commandName,
    input: buildCommandSafetyInput(message, recentHistory, recordingNotes),
  })
  if (!scores) return { allowed: false, cyberRisk: null, reason: 'unavailable' }

  const { cyberRisk, cyberSafe: allowed } = scores
  const decision: CommandSafetyDecision = {
    allowed,
    cyberRisk,
    reason:
      cyberRisk === null
        ? 'classifier_refusal'
        : allowed
          ? 'safe'
          : 'cyber_abuse',
  }
  logger.info(
    {
      chatId: message.chat?.id,
      commandName,
      model: COMMAND_SAFETY_ROLE.primary.label,
      ...decision,
    },
    'command_safety.done',
  )
  return decision
}

const REFUSAL_FALLBACK =
  'Сори, братан, с кибервредительством не помогу — рисковать доступом к OpenAI API не хочу 😅'
const UNAVAILABLE_REPLY =
  'Братан, проверка запроса временно отвалилась. Попробуй чуть позже.'

/** No original request, history or tools are sent to the refusal model. */
export async function createCommandSafetyReply(
  decision: CommandSafetyDecision,
  chatId: number,
  commandName?: string,
): Promise<string> {
  if (decision.reason === 'unavailable') return UNAVAILABLE_REPLY
  try {
    const { response } = await generateModelWithRetry(
      {
        prompt:
          'Write one short, lightly funny refusal in informal Russian for a Telegram bot. ' +
          'The request was rejected by a cyber-safety check. Address the user as братан. ' +
          'Say you cannot help with cyber abuse and do not want to risk losing OpenAI API access. ' +
          'Do not claim a ban is certain or has already happened. No insults, technical advice, quoted request or policy lecture. At most two sentences.',
        maxOutputTokens: 160,
      },
      {
        chatId,
        metricName: 'command_safety_refusal',
        choice: COMMAND_SAFETY_ROLE.primary,
        fallback: COMMAND_SAFETY_ROLE.fallback,
        timeoutMs: COMMAND_SAFETY_ROLE.timeoutMs,
        attribution: { source: 'command', command: commandName },
      },
    )
    return response.text.trim() || REFUSAL_FALLBACK
  } catch (error) {
    logger.warn(
      { chatId, commandName, error: extractErrorInfo(error) },
      'command_safety.refusal_failed',
    )
    return REFUSAL_FALLBACK
  }
}
