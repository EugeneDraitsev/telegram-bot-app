import type { Context as LambdaContext, Handler, SQSEvent } from 'aws-lambda'
import type { Context } from 'grammy/web'

import type { AgentPayload } from '../telegram-bot/agent'
import { REPLY_GATE_ROLE, resolveAgentChatRole, runAgenticLoop } from './agent'
import {
  type BotIdentity,
  createBot,
  getMediaGroupMessages,
  getMessageLogMeta,
  getMultimodalMediaData,
  handleSqsWorkerEvent,
  isAgenticChatEnabled,
  logger,
  runIdempotentWorkerTask,
} from '@tg-bot/common'

const bot = createBot()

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
  event: AgentPayload,
  context: LambdaContext,
) => {
  const startedAt = Date.now()
  const chatModel = resolveAgentChatRole(
    event?.commandName,
    event?.message?.chat?.type,
  ).primary
  try {
    const { message, bypassReplyGate, commandName } = event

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
      namespace: 'agent-worker',
      chatId: message.chat.id,
      messageId: message.message_id,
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
        ...(event.message ? getMessageLogMeta(event.message) : {}),
        model: chatModel.label,
        reasoningEffort: chatModel.reasoningEffort,
        replyGateModel: REPLY_GATE_ROLE.primary.label,
        durationMs: Date.now() - startedAt,
        commandName: event.commandName,
        error,
      },
      'worker.failed',
    )
    throw error
  }
}

const agentWorker = (event: AgentPayload | SQSEvent, context: LambdaContext) =>
  handleSqsWorkerEvent('agent', event, context, processAgentWorker)

export default agentWorker satisfies Handler<AgentPayload | SQSEvent>
