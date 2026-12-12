import type { ModelMessage, UserModelMessage } from 'ai'
import type { Message } from 'grammy/types'

import type { MediaBuffer, MediaMessageContext } from '@tg-bot/common'
import {
  AGENT_REACTION,
  type BotIdentity,
  cleanModelMessage,
  collectMediaFileRefs,
  DEFAULT_AGENT_HISTORY_LIMIT,
  formatHistoryForDisplay,
  getChatMemory,
  getCommandMediaRefs,
  getGlobalMemory,
  getMessageLogMeta,
  getMessageMediaRefs,
  getMessageText,
  type getMultimodalMediaData,
  getRecentRawHistory,
  isPermanentTelegramError,
  isTelegramReplyTargetMissingError,
  logger,
  startThinkingRichDraftIndicator,
  startTypingIndicator,
} from '@tg-bot/common'
import { isAgentCommand } from '../../telegram-bot/agent'
import { prepareAgentCommandMessage } from '../commands'
import { inspectRecording } from '../services/recording-understanding'
import {
  executeDynamicCommandFromMessage,
  getAgentTools,
  getBaseAgentTools,
  getCollectedResponses,
  isToolAvailableInChat,
  runWithToolContext,
  setToolChatMemory,
  setToolHistoryMessages,
  withToolMediaBuffers,
} from '../tools'
import type { AgentResponse, TelegramApi } from '../types'
import { checkCommandSafety, createCommandSafetyReply } from './command-safety'
import { DELIVERY_RESERVE_MS } from './config'
import { buildContextBlock, buildMemoryBlock, splitResponses } from './context'
import { sendResponses } from './delivery'
import { isRetryableModelError, ModelCallTimeoutError } from './model-call'
import { buildModelToolRegistry } from './model-tools'
import { REPLY_GATE_ROLE, resolveAgentChatRole } from './models'
import { shouldEngageWithMessage } from './reply-gate'
import { agentSystemInstructions } from './system-instructions'
import { extractFallbackTextFromToolResults, runToolLoop } from './tool-loop'
import { extractErrorInfo, withTimeout } from './utils'

// ── Helpers ──────────────────────────────────────────────────

function buildSystemInstruction(
  contextBlock: string,
  memoryBlock?: string,
): string {
  const parts = [agentSystemInstructions, contextBlock]
  if (memoryBlock) parts.push(memoryBlock)
  return parts.join('\n\n')
}

// Enough to resolve "do what was asked above" without bloating the classifier.
const COMMAND_SAFETY_HISTORY_LIMIT = 10

function getRecentHistoryContext(
  messages: Message[],
  currentMessageId?: number,
  limit = DEFAULT_AGENT_HISTORY_LIMIT,
): string {
  const history = formatHistoryForDisplay(messages, {
    limit,
    includeHeader: false,
    excludeMessageId: currentMessageId,
  })
  return history === 'No message history available' ? '' : history
}

const AGENT_PRELOAD_TIMEOUT_MS = 3_000

async function preloadWithFallback<T>(params: {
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

function getLoopFailureReply(error: unknown): string {
  if (error instanceof ModelCallTimeoutError || isRetryableModelError(error)) {
    return 'Сервис ответа сейчас перегружен. Попробуй ещё раз чуть позже.'
  }
  return 'Что-то пошло не так 😵'
}

// ── Content building ─────────────────────────────────────────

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

type UserContentPart = Exclude<UserModelMessage['content'], string>[number]

function pushImageContent(parts: UserContentPart[], media: MediaBuffer) {
  parts.push({
    type: 'image',
    image: media.buffer,
    mediaType: media.mimeType,
  })
}

type RequestMedia = MediaBuffer & { transcript?: string }

function getMediaGroupKey(media: MediaBuffer, index: number): string {
  const context = media.context
  if (context?.messageId !== undefined) {
    return `${context.relation}:${context.messageId}`
  }
  return `media-${index}-${media.label || media.origin || 'request'}`
}

function formatMessageContext(
  context: MediaMessageContext | undefined,
  media: MediaBuffer,
): string {
  if (!context) {
    return [
      `MESSAGE_CONTEXT relation=${media.origin === 'history' ? 'history-message' : 'request-media'}`,
      media.label ? `label=${JSON.stringify(media.label)}` : undefined,
    ]
      .filter(Boolean)
      .join('\n')
  }

  return [
    `MESSAGE_CONTEXT relation=${context.relation}`,
    context.messageId === undefined
      ? undefined
      : `message_id=${context.messageId}`,
    context.text ? `text=${JSON.stringify(context.text)}` : undefined,
    context.author ? `author=${JSON.stringify(context.author)}` : undefined,
    context.referencedByMessageId === undefined
      ? undefined
      : `referenced_by_message_id=${context.referencedByMessageId}`,
    context.referencedByText
      ? `referenced_by_text=${JSON.stringify(context.referencedByText)}`
      : undefined,
    context.referencedByAuthor
      ? `referenced_by_author=${JSON.stringify(context.referencedByAuthor)}`
      : undefined,
  ]
    .filter(Boolean)
    .join('\n')
}

function buildMediaParts(
  indexedMedia: Array<{ media: RequestMedia; mediaId: number }>,
): UserContentPart[] {
  const parts: UserContentPart[] = []
  const mediaGroups = new Map<string, typeof indexedMedia>()
  for (const item of indexedMedia) {
    const key = getMediaGroupKey(item.media, item.mediaId)
    mediaGroups.set(key, [...(mediaGroups.get(key) ?? []), item])
  }

  if (indexedMedia.length) {
    parts.push({
      type: 'text',
      text: 'MEDIA_CONTEXT: each MEDIA belongs to the MESSAGE_CONTEXT immediately above it. Use media_id when a generation tool asks which media to use.',
    })
  }

  for (const group of mediaGroups.values()) {
    const first = group[0]
    if (!first) continue
    parts.push({
      type: 'text',
      text: formatMessageContext(first.media.context, first.media),
    })

    for (const { media, mediaId } of group) {
      parts.push({
        type: 'text',
        text: [
          `MEDIA media_id=${mediaId} type=${media.mediaType} mime_type=${media.mimeType}`,
          media.label ? `label=${JSON.stringify(media.label)}` : undefined,
        ]
          .filter(Boolean)
          .join('\n'),
      })
      if (media.mediaType === 'image') {
        pushImageContent(parts, media)
      } else if (media.mediaType === 'audio') {
        parts.push({
          type: 'text',
          text: media.transcript
            ? `Voice transcript: ${JSON.stringify(media.transcript)}`
            : 'Voice transcript unavailable. Ask for the missing words if needed.',
        })
      } else {
        parts.push({
          type: 'text',
          text: media.transcript
            ? `Video observations and speech: ${JSON.stringify(media.transcript)}`
            : 'Video inspection unavailable. Do not guess its contents. The original is still available to media-generation tools.',
        })
      }
    }
  }

  return parts
}

export function buildInitialInput(
  message: Message,
  textContent: string,
  mediaBuffers: RequestMedia[] | undefined,
  mediaRefs = getCommandMediaRefs(message),
): ModelMessage[] {
  const indexedMedia = (mediaBuffers ?? [])
    .map((media, index) => ({ media, mediaId: index + 1 }))
    .filter(({ media }) => media.origin !== 'history')
  const parts = buildMediaParts(indexedMedia)
  const hasReplyMedia = indexedMedia.some(
    ({ media }) => media.context?.relation === 'reply-target',
  )
  if (message.reply_to_message && !hasReplyMedia) {
    const replyText = getMessageText(message.reply_to_message)
    const replyId = message.reply_to_message.message_id
    const replyLabel =
      typeof replyId === 'number'
        ? `Telegram reply target message_id=${replyId}`
        : 'Telegram reply target'

    parts.push({
      type: 'text',
      text: `${replyLabel}: ${replyText || '[media]'}`,
    })
  }

  const missing = mediaRefs.filter(
    (ref) => !indexedMedia.some(({ media }) => media.fileId === ref.fileId),
  )
  for (const ref of missing) {
    const kind = ref.mediaType === 'image' ? 'Image' : 'Recording'
    parts.push({
      type: 'text',
      text: `${kind} download unavailable: type=${ref.mediaType} relation=${ref.context?.relation ?? 'unknown'} message_id=${ref.context?.messageId ?? 'unknown'}. Tell the user if this limits the answer. Do not guess its contents or substitute another file.`,
    })
  }

  // Ingress strips a bare command. Its reply target can be text or media.
  let request = textContent
  if (!request.trim()) {
    const replyOnly =
      message.reply_to_message &&
      indexedMedia.every(
        ({ media }) =>
          media.context?.relation === 'reply-target' ||
          media.context?.relation === 'reply-album',
      )
    if (missing.length) {
      request =
        'Explain which attachment is unavailable. Use only the available media and ask the user to resend the missing file if needed.'
    } else if (replyOnly) {
      request =
        'Respond directly to the Telegram reply target in its language or the language of the chat.'
    } else if (indexedMedia.length) {
      request = '[User sent media without text]'
    } else {
      request = 'Ask the user what they would like help with.'
    }
  }
  parts.push({ type: 'text', text: `CURRENT_USER_REQUEST:\n${request}` })

  return [{ role: 'user', content: parts }]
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

  const responses: AgentResponse[] = [...getCollectedResponses()]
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
    loadMedia?: () => ReturnType<typeof getMultimodalMediaData>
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
      // Loaded once, early only for commands that need it for the safety check.
      let historyLoad: Promise<Message[]> | undefined
      const loadRecentHistory = () => {
        historyLoad ??= preloadWithFallback({
          chatId,
          name: 'recent_history',
          load: () =>
            getRecentRawHistory(chatId, DEFAULT_AGENT_HISTORY_LIMIT + 1),
          fallback: [] as Message[],
        })
        return historyLoad
      }

      const allowCommand = async (recordingNotes?: string[]) => {
        const safety = await checkCommandSafety(
          incomingMessage,
          options.commandName,
          getRecentHistoryContext(
            await loadRecentHistory(),
            message.message_id,
            COMMAND_SAFETY_HISTORY_LIMIT,
          ),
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
      const prepareMedia = async (
        media: MediaBuffer[],
        selectedHistory = false,
      ) => {
        const prepared: RequestMedia[] = []
        const request = textContent || getMessageText(message.reply_to_message)
        // Inspect each deduplicated attachment once, in small batches for albums.
        const batchSize = 3
        for (let offset = 0; offset < media.length; offset += batchSize) {
          const batch = media.slice(offset, offset + batchSize)
          const items = await Promise.all(
            batch.map(async (item): Promise<RequestMedia> => {
              if (
                item.mediaType === 'image' ||
                (item.origin === 'history' && !selectedHistory)
              )
                return item
              return {
                ...item,
                transcript: await inspectRecording(
                  item,
                  request,
                  workerDeadline,
                ),
              }
            }),
          )
          prepared.push(...items)
        }
        return prepared
      }
      const loadRequestMedia = async () => {
        const loaded =
          !mediaBuffers && options.loadMedia
            ? await options.loadMedia()
            : {
                mediaRefs: getCommandMediaRefs(message),
                mediaBuffers: mediaBuffers ?? [],
              }
        return {
          refs: loaded.mediaRefs,
          buffers: await prepareMedia(loaded.mediaBuffers),
        }
      }
      const allowRecordings = async (items: RequestMedia[]) => {
        if (!bypassReplyGate) return true
        const transcripts = items.flatMap((media) =>
          media.transcript
            ? [
                `${formatMessageContext(media.context, media)}\n${media.transcript}`,
              ]
            : [],
        )
        return !transcripts.length || allowCommand(transcripts)
      }
      let commandMedia: Awaited<ReturnType<typeof loadRequestMedia>> | undefined
      if (bypassReplyGate) {
        if (!(await allowCommand())) return
        commandMedia = await loadRequestMedia()
        if (!(await allowRecordings(commandMedia.buffers))) return
      }

      const handledByDynamicCommand = await runDynamicCommand({
        message,
        chatId,
        api,
        replyToMessageId: deliveryReplyMessageId,
        messageMeta,
        startedAt,
        onDelivered,
      })
      if (handledByDynamicCommand) return

      // Load memory first — needed by the reply gate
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
      const memoryBlock = buildMemoryBlock(chatMemory, globalMemory)

      if (bypassReplyGate) {
        logger.info(
          { ...messageMeta, reason: 'explicit_command' },
          'loop.reply_gate_bypassed',
        )
      } else {
        const shouldRespond = await shouldEngageWithMessage({
          message,
          textContent,
          hasMedia,
          memoryBlock,
          botInfo,
        })
        if (!shouldRespond) {
          logger.info(
            {
              ...messageMeta,
              reason: 'reply_gate',
              model: REPLY_GATE_ROLE.primary.label,
            },
            'loop.skipped',
          )
          return
        }
      }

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

      // Load tools + history in parallel (only after gate confirms we'll respond)
      const preloadStartedAt = Date.now()
      logger.info({ ...messageMeta }, 'loop.preload_start')
      const [loadedTools, rawHistory, requestMedia] = await Promise.all([
        preloadWithFallback({
          chatId,
          name: 'agent_tools',
          load: () => getAgentTools(chatId),
          fallback: getBaseAgentTools(),
        }),
        loadRecentHistory(),
        commandMedia ?? loadRequestMedia(),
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
      setToolHistoryMessages(rawHistory)
      setToolChatMemory(chatMemory)

      const recentHistory = getRecentHistoryContext(
        rawHistory,
        message.message_id,
      )
      // Historical media stays as structured text markers until the model
      // intentionally selects one message through load_chat_media. Only media
      // attached to the current message, its reply target, or their albums is
      // visible to the routing model.
      const { buffers: requestMediaBuffers, refs } = requestMedia
      const inputMediaCount = requestMediaBuffers.length
      await withToolMediaBuffers(requestMediaBuffers, async () => {
        const contextBlock = buildContextBlock(
          message,
          textContent,
          hasMedia,
          requestMediaBuffers,
          {
            recentHistory,
          },
        )
        const systemInstruction = buildSystemInstruction(
          contextBlock,
          memoryBlock,
        )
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
          async (selected) => {
            const prepared = await prepareMedia(
              selected.map(({ media }) => media),
              true,
            )
            if (!(await allowRecordings(prepared))) return undefined
            const content = buildMediaParts(
              selected.map(({ mediaId }, index) => ({
                mediaId,
                media: prepared[index],
              })),
            )
            return { role: 'user', content }
          },
          workerDeadline,
        )
        if (!result) return // A recording safety refusal was already delivered.
        const { finalText, toolResults } = result

        // Collect any responses produced by tools (media, text drafts, etc.)
        const { textDrafts, mediaResponses } = splitResponses(
          getCollectedResponses(),
        )
        const responsesToSend: AgentResponse[] = [...mediaResponses]

        const allTextParts: string[] = [...textDrafts]
        if (finalText.trim()) {
          allTextParts.push(cleanModelMessage(finalText))
        } else if (allTextParts.length === 0 && mediaResponses.length === 0) {
          const fallbackText = extractFallbackTextFromToolResults(
            toolResults,
            toolByName,
          )
          if (fallbackText) {
            allTextParts.push(fallbackText)
            logger.warn(
              {
                ...messageMeta,
                model: chatModel.label,
                toolResultCount: toolResults.length,
              },
              'loop.tool_result_fallback_text',
            )
          }
        }

        const combinedText = allTextParts.join('\n\n').trim()
        if (combinedText)
          responsesToSend.push({ type: 'text', text: combinedText })

        if (responsesToSend.length === 0) {
          responsesToSend.push({
            type: 'text',
            text: 'Не смог собрать ответ по этому запросу. Попробуй переформулировать.',
          })
          logger.warn(
            {
              ...messageMeta,
              model: chatModel.label,
              durationMs: Date.now() - startedAt,
            },
            'loop.no_response_fallback_text',
          )
        }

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
            outputMediaCount: mediaResponses.length,
            hasFinalText: Boolean(combinedText),
          },
          'loop.done',
        )
      })
    })
  } catch (error) {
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
  }
}
