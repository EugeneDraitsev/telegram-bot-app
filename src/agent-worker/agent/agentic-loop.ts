import type { Message } from 'grammy/types'

import { isAgentCommand } from '../../telegram-bot/agent'
import { prepareAgentCommandMessage } from '../commands'
import {
  executeDynamicCommandFromMessage,
  getAgentTools,
  getBaseAgentTools,
  isToolAvailableInChat,
  requireToolContext,
  runWithToolContext,
} from '../tools'
import type { TelegramApi } from '../types'
import { checkCommandSafety, createCommandSafetyReply } from './command-safety'
import { DELIVERY_RESERVE_MS } from './config'
import {
  buildContextBlock,
  historyPreview,
  loadAgentHistory,
  loadAgentMemory,
  preloadWithFallback,
} from './context'
import { sendResponses } from './delivery'
import { buildInitialInput, createMediaLoader, type LoadMedia } from './media'
import { isRetryableModelError, ModelCallTimeoutError } from './model-call'
import { buildModelToolRegistry } from './model-tools'
import { REPLY_GATE_ROLE, resolveAgentChatRole } from './models'
import { followReply, openReply } from './pending-replies'
import { shouldEngageWithMessage } from './reply-gate'
import { buildResponses, getAgentDeliveryReplyMessageId } from './response'
import { agentSystemInstructions } from './system-instructions'
import { runToolLoop } from './tool-loop'
import { extractErrorInfo } from './utils'
import type { MediaBuffer } from '@tg-bot/common'
import {
  AGENT_REACTION,
  type BotIdentity,
  cleanModelMessage,
  collectMediaFileRefs,
  getMessageLogMeta,
  getMessageText,
  isPermanentTelegramError,
  isTelegramReplyTargetMissingError,
  logger,
  startThinkingRichDraftIndicator,
  startTypingIndicator,
} from '@tg-bot/common'

const GATE_HISTORY_LIMIT = 10
// A history of long captions, quoted messages or albums can outweigh the
// request itself. Keep unusually large snapshots in this invocation.
const MAX_ANSWER_JOB_BYTES = 256 * 1024

export interface AnswerContext {
  rawHistory: Message[]
  chatMemory: string
  memoryBlock: string
}

function getLoopFailureReply(error: unknown): string {
  if (error instanceof ModelCallTimeoutError || isRetryableModelError(error)) {
    return 'Сервис ответа сейчас перегружен. Попробуй ещё раз чуть позже.'
  }
  return 'Что-то пошло не так 😵'
}

/**
 * Runs a chat-defined dynamic command if the message matches one.
 * Returns false when no command matched and the normal flow should continue.
 */
async function runDynamicCommand(params: {
  message: Message
  chatId: number
  api: TelegramApi
  replyToMessageId?: number
  messageMeta: Record<string, unknown>
  startedAt: number
  onDelivered: () => void
}): Promise<boolean> {
  const command = await executeDynamicCommandFromMessage(params.message)
  if (!command.matched) return false

  const { responses } = command
  if (!responses.some((response) => response.type === 'text')) {
    responses.push({
      type: 'text',
      text: cleanModelMessage(
        command.result || `Команда /${command.name} ничего не вернула.`,
      ),
    })
  }

  const deliveryStart = Date.now()
  await sendResponses({
    responses,
    chatId: params.chatId,
    replyToMessageId: params.replyToMessageId,
    api: params.api,
    onDelivered: params.onDelivered,
  })

  logger.info(
    {
      ...params.messageMeta,
      durationMs: Date.now() - params.startedAt,
      deliveryDurationMs: Date.now() - deliveryStart,
      commandName: command.name,
      responseCount: responses.length,
    },
    'loop.dynamic_command_done',
  )
  return true
}

/**
 * Sends a best-effort failure notice, retrying without the reply target when
 * the original message is gone.
 */
async function sendLoopFailureReply(
  api: TelegramApi,
  chatId: number,
  text: string,
  replyToMessageId?: number,
): Promise<void> {
  try {
    await api.sendMessage(
      chatId,
      text,
      replyToMessageId === undefined
        ? undefined
        : { reply_parameters: { message_id: replyToMessageId } },
    )
  } catch (error) {
    if (
      replyToMessageId === undefined ||
      !isTelegramReplyTargetMissingError(error)
    ) {
      throw error
    }

    logger.warn({ chatId, replyToMessageId }, 'loop.error_reply_target_missing')
    await api.sendMessage(chatId, text)
  }
}

// ── Main entry ───────────────────────────────────────────────

export async function runAgenticLoop(
  incomingMessage: Message,
  api: TelegramApi,
  mediaBuffers?: MediaBuffer[],
  botInfo?: BotIdentity,
  options: {
    bypassReplyGate?: boolean
    commandName?: string
    loadMedia?: LoadMedia
    // Only the answer queue can supply an already gated history snapshot.
    accepted?: AnswerContext
    enqueueAnswer?: (snapshot: AnswerContext) => Promise<void>
    /** Epoch ms the Lambda dies at; the loop keeps DELIVERY_RESERVE_MS of it. */
    invocationDeadline?: number
  } = {},
): Promise<void> {
  const message = prepareAgentCommandMessage(
    incomingMessage,
    options.commandName,
  )
  // Direct/retried deliveries may omit the ingress routing flag.
  const bypassReplyGate = Boolean(
    options.bypassReplyGate ||
    (options.commandName && isAgentCommand(options.commandName)),
  )
  const startedAt = Date.now()
  const chatId = message.chat?.id
  if (!chatId) {
    logger.error({ reason: 'missing_chat_id' }, 'loop.invalid_input')
    return
  }

  const chatRole = resolveAgentChatRole(options.commandName, message.chat.type)
  const chatModel = chatRole.primary
  const attribution = options.commandName
    ? { source: 'command' as const, command: options.commandName }
    : { source: 'agentic' as const }

  const messageMeta = getMessageLogMeta(message)
  const deliveryReplyMessageId = getAgentDeliveryReplyMessageId(
    message,
    bypassReplyGate,
  )
  logger.info(
    {
      ...messageMeta,
      model: chatModel.label,
      reasoningEffort: chatModel.reasoningEffort,
      replyGateModel: REPLY_GATE_ROLE.primary.label,
      ...attribution,
    },
    'loop.start',
  )

  let stopTyping: (() => void) | undefined
  let stopThinkingDraft: (() => void) | undefined
  let delivered = false
  // The FIFO router already opened queued commands. Own cleanup even on
  // a safety refusal, media failure or early dynamic-command return.
  let updates = bypassReplyGate ? followReply(incomingMessage) : undefined
  let handingOff = false
  const onDelivered = () => {
    delivered = true
  }
  const runInToolContext = <T>(callback: () => Promise<T>): Promise<T> =>
    runWithToolContext(
      message,
      mediaBuffers,
      callback,
      api,
      options.commandName,
    )

  try {
    await runInToolContext(async () => {
      const textContent = getMessageText(message)
      const hasMedia =
        !!mediaBuffers?.length || collectMediaFileRefs(message).length > 0
      // Only registered commands need history before dynamic dispatch.
      const commandHistory = bypassReplyGate
        ? await loadAgentHistory(incomingMessage)
        : undefined
      const allowCommand = async (recordingNotes?: string[]) => {
        const safety = await checkCommandSafety(
          incomingMessage,
          options.commandName,
          historyPreview(commandHistory ?? [], GATE_HISTORY_LIMIT),
          recordingNotes,
        )
        if (safety.allowed) return true
        const text = await createCommandSafetyReply(
          safety,
          chatId,
          options.commandName,
        )
        await sendResponses({
          responses: [{ type: 'text', text }],
          chatId,
          replyToMessageId: deliveryReplyMessageId,
          api,
          onDelivered,
        })
        return false
      }

      const workerDeadline =
        (options.invocationDeadline ?? Number.POSITIVE_INFINITY) -
        DELIVERY_RESERVE_MS
      const media = createMediaLoader({
        message,
        mediaBuffers,
        loadMedia: options.loadMedia,
        workerDeadline,
        allowCommand: bypassReplyGate ? allowCommand : undefined,
      })
      let commandMedia
      if (bypassReplyGate) {
        if (!(await allowCommand())) return
        commandMedia = await media.loadRequest()
        if (!commandMedia) return
      }

      const handledByDynamicCommand =
        !options.accepted &&
        (await runDynamicCommand({
          message,
          chatId,
          api,
          replyToMessageId: deliveryReplyMessageId,
          messageMeta,
          startedAt,
          onDelivered,
        }))
      if (handledByDynamicCommand) return

      const [rawHistory, { chatMemory, memoryBlock }] = await Promise.all([
        options.accepted?.rawHistory ??
          commandHistory ??
          loadAgentHistory(incomingMessage),
        options.accepted ?? loadAgentMemory(chatId),
      ])

      if (bypassReplyGate) {
        logger.info(
          { ...messageMeta, reason: 'explicit_command' },
          'loop.reply_gate_bypassed',
        )
      } else if (!options.accepted) {
        const previousSender = rawHistory.at(-1)?.from
        const shouldRespond = await shouldEngageWithMessage({
          message,
          textContent,
          hasMedia,
          memoryBlock,
          recentHistory: historyPreview(rawHistory, GATE_HISTORY_LIMIT),
          previousMessageFromOurBot: Boolean(
            botInfo?.id &&
            previousSender?.is_bot &&
            previousSender.id === botInfo.id,
          ),
          botInfo,
        })
        if (!shouldRespond) {
          logger.info(
            {
              ...messageMeta,
              reason: 'reply_gate',
            },
            'loop.skipped',
          )
          return
        }
        const accepted = { rawHistory, chatMemory, memoryBlock }
        if (
          options.enqueueAnswer &&
          Buffer.byteLength(JSON.stringify({ message, accepted })) <=
            MAX_ANSWER_JOB_BYTES
        ) {
          handingOff = true
          await options.enqueueAnswer(accepted)
          return
        }
      }

      if (!options.accepted)
        await openReply(incomingMessage, options.commandName)
      updates ??= followReply(incomingMessage)
      void api
        .setMessageReaction?.(chatId, message.message_id, [
          { type: 'emoji', emoji: AGENT_REACTION },
        ])
        .catch(() => undefined)

      stopThinkingDraft = startThinkingRichDraftIndicator({
        api,
        message,
        onError: (error) =>
          logger.warn({ chatId, error }, 'rich_thinking.failed'),
      })

      stopTyping = startTypingIndicator({
        chatId,
        sendChatAction: api.sendChatAction?.bind(api),
        onError: (error) => logger.warn({ chatId, error }, 'typing.failed'),
      })

      const preloadStartedAt = Date.now()
      logger.info({ ...messageMeta }, 'loop.preload_start')
      const [loadedTools, requestMedia] = await Promise.all([
        preloadWithFallback({
          chatId,
          name: 'agent_tools',
          load: () => getAgentTools(chatId),
          fallback: getBaseAgentTools(),
        }),
        commandMedia ?? media.loadRequest(),
      ])
      const agentTools = loadedTools.filter((tool) =>
        isToolAvailableInChat(tool, message.chat),
      )
      logger.info(
        {
          ...messageMeta,
          durationMs: Date.now() - preloadStartedAt,
          toolCount: agentTools.length,
          historyCount: rawHistory.length,
        },
        'loop.preload_done',
      )
      if (!requestMedia) return
      const { buffers: requestMediaBuffers, refs } = requestMedia
      const context = requireToolContext()
      context.historyMessages = rawHistory
      context.chatMemory = chatMemory
      context.mediaBuffers = requestMediaBuffers
      const inputMediaCount = requestMediaBuffers.length
      const contextBlock = buildContextBlock(
        message,
        textContent,
        hasMedia,
        requestMediaBuffers,
        {
          recentHistory: historyPreview(rawHistory),
          commandName: options.commandName,
        },
      )
      const systemInstruction = [
        agentSystemInstructions,
        contextBlock,
        memoryBlock,
      ].join('\n\n')
      const { tools, toolByName } = buildModelToolRegistry(agentTools)
      logger.info(
        {
          chatId,
          model: chatModel.label,
          reasoningEffort: chatModel.reasoningEffort,
          exposedTools: Object.keys(tools),
          hiddenTools: agentTools
            .filter((tool) => tool.exposeToModel === false)
            .map((tool) => tool.declaration.name),
        },
        'loop.tools_ready',
      )

      const input = buildInitialInput(
        message,
        textContent,
        requestMediaBuffers,
        refs,
      )

      const result = await runToolLoop(
        input,
        systemInstruction,
        tools,
        toolByName,
        chatId,
        chatRole,
        media.prepareHistory,
        workerDeadline,
        updates?.read,
      )
      if (!result) return // A recording safety refusal was already delivered.
      const responsesToSend = buildResponses(result, toolByName, {
        ...messageMeta,
        model: chatModel.label,
      })

      const deliveryStart = Date.now()
      await sendResponses({
        responses: responsesToSend,
        chatId,
        replyToMessageId: deliveryReplyMessageId,
        api,
        onDelivered,
      })

      logger.info(
        {
          ...messageMeta,
          model: chatModel.label,
          reasoningEffort: chatModel.reasoningEffort,
          durationMs: Date.now() - startedAt,
          deliveryDurationMs: Date.now() - deliveryStart,
          responseCount: responsesToSend.length,
          inputMediaCount,
          outputMediaCount: responsesToSend.filter((r) => r.type !== 'text')
            .length,
          hasFinalText: responsesToSend.some((r) => r.type === 'text'),
        },
        'loop.done',
      )
    })
  } catch (error) {
    // An ambiguous SQS acknowledgement must retry the handoff. The answer
    // lease prevents a second delivery if the first enqueue succeeded.
    if (handingOff) throw error
    logger.error(
      {
        ...messageMeta,
        model: chatModel.label,
        reasoningEffort: chatModel.reasoningEffort,
        durationMs: Date.now() - startedAt,
        error: extractErrorInfo(error),
      },
      'loop.failed',
    )
    try {
      await sendLoopFailureReply(
        api,
        chatId,
        getLoopFailureReply(error),
        deliveryReplyMessageId,
      )
    } catch (sendError) {
      logger.error({ chatId, sendError }, 'loop.error_reply_failed')
      // Retry only a completely undelivered request. Replaying a partially
      // delivered response would duplicate its already acknowledged messages,
      // and a chat that rejects even the notice (bot blocked or kicked) will
      // reject the retry too.
      if (!delivered && !isPermanentTelegramError(sendError)) throw error
      logger.warn(messageMeta, 'loop.failure_not_retried')
    }
  } finally {
    stopThinkingDraft?.()
    stopTyping?.()
    await updates?.close()
  }
}
