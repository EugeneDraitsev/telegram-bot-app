import type { Context as LambdaContext, Handler, SQSEvent } from 'aws-lambda'
import type { Context } from 'grammy/web'

import type { AgentEditPayload, AgentPayload } from '../telegram-bot/agent'
import {
  type AnswerContext,
  historyPreview,
  loadAgentHistory,
  REPLY_GATE_ROLE,
  resolveAgentChatRole,
  runAgenticLoop,
  shouldEngageWithMessage,
} from './agent'
import { openReply } from './agent/pending-replies'
import {
  type BotIdentity,
  createBot,
  enqueueAnswerWorker,
  getMediaGroupMessages,
  getMessageLogMeta,
  getMessageText,
  getMultimodalMediaData,
  handleSqsWorkerEvent,
  isAgenticChatEnabled,
  isOffline,
  logger,
  runIdempotentWorkerTask,
} from '@tg-bot/common'

const bot = createBot()
type WorkerPayload =
  (AgentPayload & { accepted?: AnswerContext }) | AgentEditPayload

async function resolveBotInfo(): Promise<BotIdentity | undefined> {
  try {
    if (!bot.isInited()) bot.botInfo = await bot.api.getMe()
    return bot.botInfo
  } catch (error) {
    logger.warn({ error }, 'worker.bot_info_unavailable')
    return undefined
  }
}

export const processAgentWorker = async (
  event: WorkerPayload,
  context: LambdaContext,
  answering = false,
) => {
  const startedAt = Date.now()
  const { message, bypassReplyGate, commandName }: AgentPayload =
    'editedMessage' in event ? { message: event.editedMessage } : event
  const editUpdateId = 'editedMessage' in event ? event.editUpdateId : undefined
  const chatModel = resolveAgentChatRole(
    commandName,
    message?.chat?.type,
  ).primary
  try {
    if (!message?.chat?.id) {
      logger.error(
        {
          reason: 'missing_message_chat_id',
        },
        'worker.invalid_payload',
      )
      return { statusCode: 200, body: 'Invalid payload' }
    }

    const messageMeta = getMessageLogMeta(message)
    if (!(await isAgenticChatEnabled(message.chat.id))) {
      logger.info(
        {
          ...messageMeta,
          reason: 'chat_not_enabled',
        },
        'worker.skipped',
      )
      return { statusCode: 200, body: 'Skipped' }
    }

    const result = await runIdempotentWorkerTask({
      namespace: answering
        ? 'agent-answer'
        : editUpdateId !== undefined
          ? 'agent-edit'
          : 'agent-worker',
      chatId: message.chat.id,
      messageId: editUpdateId ?? message.message_id,
      ownerToken: context.awsRequestId,
      task: async () => {
        const job = {
          ...messageMeta,
          model: chatModel.label,
          reasoningEffort: chatModel.reasoningEffort,
          replyGateModel: REPLY_GATE_ROLE.primary.label,
          commandName,
        }
        logger.info(job, 'worker.start')

        const effectiveBotInfo = await resolveBotInfo()

        if (editUpdateId !== undefined) {
          await shouldEngageWithMessage({
            message,
            editUpdateId,
            botInfo: effectiveBotInfo,
            textContent: getMessageText(message),
            hasMedia: !!message.caption,
            recentHistory: historyPreview(await loadAgentHistory(message), 10),
          })
          return
        }

        const route =
          !answering && !isOffline() && !!process.env.ANSWER_WORKER_QUEUE_URL
        if (route && (commandName || bypassReplyGate)) {
          // Commands still run the full safety and dynamic command flow there.
          await openReply(message, commandName)
          await enqueueAnswerWorker({ message, commandName, bypassReplyGate })
          return
        }

        const ctx = {
          message,
          chat: message.chat,
          api: bot.api,
        } as unknown as Context
        let mediaCount = 0

        // Run the agentic loop with bot API
        await runAgenticLoop(message, bot.api, undefined, effectiveBotInfo, {
          bypassReplyGate,
          commandName,
          accepted:
            answering && 'accepted' in event ? event.accepted : undefined,
          enqueueAnswer: route
            ? async (accepted) => {
                await openReply(message)
                await enqueueAnswerWorker({ message, accepted })
              }
            : undefined,
          invocationDeadline: Date.now() + context.getRemainingTimeInMillis(),
          loadMedia: async () => {
            const extraMessages = await getMediaGroupMessages(ctx)
            const media = await getMultimodalMediaData(ctx, extraMessages)
            mediaCount = media.mediaBuffers.length
            return media
          },
        })
        logger.info(
          {
            ...job,
            durationMs: Date.now() - startedAt,
            mediaCount,
          },
          'worker.done',
        )
      },
    })
    if (result.duplicate) {
      logger.info(messageMeta, 'worker.duplicate_skipped')
      return { statusCode: 200, body: 'Duplicate' }
    }

    return { statusCode: 200, body: 'OK' }
  } catch (error) {
    logger.error(
      {
        ...(message ? getMessageLogMeta(message) : {}),
        model: chatModel.label,
        reasoningEffort: chatModel.reasoningEffort,
        replyGateModel: REPLY_GATE_ROLE.primary.label,
        durationMs: Date.now() - startedAt,
        commandName,
        error,
      },
      'worker.failed',
    )
    throw error
  }
}

const agentWorker = (
  event: WorkerPayload | SQSEvent,
  context: LambdaContext,
) => {
  // Only the internal answer queue can carry a pre-approved context.
  const name = process.env.ANSWER_WORKER_QUEUE_NAME
  const answering =
    !!name &&
    'Records' in event &&
    !!event.Records[0]?.eventSourceARN?.endsWith(':' + name)
  return handleSqsWorkerEvent(
    answering ? 'answer' : 'agent',
    event,
    context,
    (job, ctx) => processAgentWorker(job, ctx, answering),
  )
}

export default agentWorker satisfies Handler<WorkerPayload | SQSEvent>
