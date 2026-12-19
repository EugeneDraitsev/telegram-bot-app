import { webhookCallback } from 'grammy/web'

import type { Context as LambdaContext, Handler, SQSEvent } from 'aws-lambda'
import type { Update } from 'grammy/types'

import { setupReplyCommands } from './setup-reply-commands'
import {
  createBot,
  handleSqsWorkerEvent,
  isPermanentTelegramError,
  logger,
  runIdempotentWorkerTask,
} from '@tg-bot/common'

const bot = createBot()

setupReplyCommands(bot)

const handleUpdate = webhookCallback(bot, 'aws-lambda-async', {
  // 5 minutes timeout
  timeoutMilliseconds: 300_000,
})

export const processTelegramReply = async (
  event: Update,
  context: LambdaContext,
) => {
  const message = event.message
  if (!message?.chat.id || !message.message_id) {
    logger.warn({ updateId: event.update_id }, 'reply_worker.invalid_payload')
    return { statusCode: 200, body: 'Invalid payload' }
  }

  try {
    const result = await runIdempotentWorkerTask({
      namespace: 'reply-worker',
      chatId: message.chat.id,
      messageId: message.message_id,
      ownerToken: context.awsRequestId,
      task: async () => {
        try {
          await handleUpdate(
            { body: JSON.stringify(event), headers: {} },
            context,
          )
        } catch (error) {
          // A deleted command or a blocked bot fails the same way every time.
          if (!isPermanentTelegramError(error)) throw error
          logger.warn(
            { chatId: message.chat.id, messageId: message.message_id, error },
            'reply_worker.permanent_telegram_error',
          )
        }
      },
    })

    if (result.duplicate) {
      logger.info(
        { chatId: message.chat.id, messageId: message.message_id },
        'reply_worker.duplicate_skipped',
      )
      return { statusCode: 200, body: 'Duplicate' }
    }

    return {
      statusCode: 200,
      body: 'OK',
    }
  } catch (error) {
    logger.error({ error }, 'reply_worker.failed')
    throw error
  }
}

const telegramReplyWorker = (
  event: Update | SQSEvent,
  context: LambdaContext,
) => handleSqsWorkerEvent('reply', event, context, processTelegramReply)

export default telegramReplyWorker satisfies Handler<Update | SQSEvent>
