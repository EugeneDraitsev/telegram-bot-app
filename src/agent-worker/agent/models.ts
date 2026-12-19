/**
 * Language models, reasoning effort, fallback and timeout for each agent role.
 * Reasoning effort reaches OpenAI and Anthropic; the Google provider drops it.
 * Media model selection belongs to services/image-generation.ts,
 * services/google-media.ts and services/google-tts.ts.
 */

import type { Chat } from 'grammy/types'

import { getToolSafetyIdentifier } from '../tools/context'
import {
  type AiModelConfig,
  type AiReasoningEffort,
  formatAiModelConfig,
  getAiSdkProviderOptions,
} from '@tg-bot/common'

/** A model together with the reasoning effort it is called with. */
export interface ModelChoice {
  config: AiModelConfig
  reasoningEffort: AiReasoningEffort
  /** `provider/model`, used for logs and metrics. */
  label: string
}

export interface ModelRole {
  primary: ModelChoice
  /** Tried once when the primary model fails or times out. */
  fallback: ModelChoice
  /** Budget for a single attempt. */
  timeoutMs: number
}

/** A role that drives the agent tool loop. */
export interface ChatRole extends ModelRole {
  /** Model rounds that may call tools before the final answer. */
  maxToolIterations: number
  /** No new tool round starts once the loop has run this long. */
  toolLoopBudgetMs: number
}

const choose = (
  config: AiModelConfig,
  reasoningEffort: AiReasoningEffort,
): ModelChoice => ({
  config,
  reasoningEffort,
  label: formatAiModelConfig(config),
})

const openai = (model: string, reasoningEffort: AiReasoningEffort) =>
  choose({ provider: 'openai', model }, reasoningEffort)

const google = (model: string) => choose({ provider: 'google', model }, 'none')

const anthropic = (model: string, reasoningEffort: AiReasoningEffort) =>
  choose({ provider: 'anthropic', model }, reasoningEffort)

const CLAUDE_FABLE_5_2 = 'claude-fable-5-2'
const GPT_6_ASTRA = 'gpt-6-astra'
const ASTRA_6_3_LOW = openai('gpt-6.3-astra', 'low')

/** Total reply-gate budget, including the time reserved for a provider outage. */
export const REPLY_GATE_ROLE = {
  primary: openai('gpt-6-luna', 'none'),
  fallback: google('gemini-decision-2'),
  timeoutMs: 15_000,
  fallbackTimeoutMs: 5_000,
}

/** Command cyber classification and short refusals; never uses the chat role. */
export const COMMAND_SAFETY_ROLE: ModelRole = {
  primary: REPLY_GATE_ROLE.primary,
  fallback: google('gemini-3.5-flash-lite'),
  timeoutMs: 8_000,
}

/** Native Responses audio and hosted video reads require Astra 6.3. */
export const RECORDING_ROLE = {
  primary: ASTRA_6_3_LOW,
  timeoutMs: 60_000,
}

/** Routing, tool loop and final synthesis. */
export const CHAT_ROLE: ChatRole = {
  primary: ASTRA_6_3_LOW,
  fallback: anthropic(CLAUDE_FABLE_5_2, 'medium'),
  timeoutMs: 25_000,
  maxToolIterations: 4,
  toolLoopBudgetMs: 90_000,
}

/** Hosted code runtimes supported by the code_execution tool. */
export const CODE_EXECUTION_ROLE: ModelRole = {
  primary: openai(GPT_6_ASTRA, 'low'),
  fallback: google('gemini-3.8-flash'),
  timeoutMs: CHAT_ROLE.timeoutMs,
}

/** Web-backed search tools. */
export const WEB_SEARCH_ROLE: ModelRole = {
  primary: anthropic('claude-opus-5-5', 'low'),
  fallback: openai('gpt-6.2-sol', 'low'),
  timeoutMs: 30_000,
}

/** Budget for a web search tool call: both attempts plus room between them. */
export const WEB_SEARCH_TOTAL_TIMEOUT_MS = WEB_SEARCH_ROLE.timeoutMs * 2 + 2_000

/**
 * `/o`: Claude Fable thinking at extra-high effort over more tool rounds.
 * Retries and fallbacks can outlast the loop budget, so the tool loop also
 * clamps every call to the Lambda's remaining time.
 */
export const DEEP_CHAT_ROLE: ChatRole = {
  primary: anthropic(CLAUDE_FABLE_5_2, 'xhigh'),
  fallback: openai(GPT_6_ASTRA, 'medium'),
  timeoutMs: 90_000,
  maxToolIterations: 8,
  toolLoopBudgetMs: 150_000,
}

/**
 * Private chats can call send_widget, and a widget is a long answer: the
 * primary model needs more than the default budget to finish one. Groups keep
 * the short budget, so a stuck call still falls back quickly there.
 */
export const PRIVATE_CHAT_ROLE: ChatRole = { ...CHAT_ROLE, timeoutMs: 60_000 }

/** `/o` runs on the deep chat role; a private chat gets the widget budget. */
export function resolveAgentChatRole(
  commandName?: string,
  chatType?: Chat['type'],
): ChatRole {
  if (commandName === 'o') return DEEP_CHAT_ROLE
  return chatType === 'private' ? PRIVATE_CHAT_ROLE : CHAT_ROLE
}

export function getModelProviderOptions(
  choice: ModelChoice,
  options: {
    chatId?: string | number
    safetyIdentifier?: string
    truncation?: string
  } = {},
) {
  return getAiSdkProviderOptions(choice.config, {
    ...options,
    safetyIdentifier: options.safetyIdentifier ?? getToolSafetyIdentifier(),
    reasoningEffort: choice.reasoningEffort,
    store: false,
    serviceTier: choice.config.provider === 'google' ? 'priority' : undefined,
  })
}
