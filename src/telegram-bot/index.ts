import { webhookCallback } from 'grammy/web'

import type { APIGatewayProxyHandler } from 'aws-lambda'
import type { Message } from 'grammy/types'

import { getRegisteredCommandName } from './command-registry'
import {
  respondToWebhookDispatch,
  waitForIngressDispatch,
} from './ingress-dispatch'
import {
  commandRegistry,
  getIncomingMessage,
  setupIngressDispatch,
} from './setup-commands'
import { hasValidTelegramWebhookSecret } from './webhook-auth'
import { createBot, enqueueActivityWorker, logger } from '@tg-bot/common'

const bot = createBot({ saveHistory: false })

async function forwardActivity(message: Message, botUsername?: string) {
  const commandName = getRegisteredCommandName(
    message,
    commandRegistry,
    botUsername,
  )
  const command = commandName ? `/${commandName}` : ''

  await enqueueActivityWorker({ message, command })
}

bot.use(async (ctx, next) => {
  const { chat } = ctx
  const message = getIncomingMessage(ctx)
  if (!chat || !message) {
    await next()
    return
  }

  if (!chat.id) {
    logger.warn(
      { chatId: chat.id },
      'Skipping activity tracking: missing chat id',
    )
    await next()
    return
  }

  await waitForIngressDispatch([
    forwardActivity(message, ctx.me?.username),
    next(),
  ])
})

setupIngressDispatch(bot)

// Deployments seed botInfo. Bound the getMe fallback for unconfigured bots
// because grammY runs initialization before its webhook timeout.
const BOT_INIT_TIMEOUT_MS = 2_000
const handleUpdate = webhookCallback(bot, 'aws-lambda-async', {
  timeoutMilliseconds: 7_000,
})

export const telegramBotHandler = (async (event, context) => {
  if (
    !hasValidTelegramWebhookSecret(
      event.headers,
      process.env.TELEGRAM_WEBHOOK_SECRET,
    )
  ) {
    logger.warn({ requestId: context.awsRequestId }, 'webhook.unauthorized')
    return { statusCode: 403, body: '' }
  }

  return respondToWebhookDispatch(
    async () => {
      if (!bot.isInited()) {
        await bot.init(
          AbortSignal.timeout(BOT_INIT_TIMEOUT_MS) as Parameters<
            typeof bot.init
          >[0],
        )
      }
      await handleUpdate(
        { body: event.body ?? '', headers: event.headers },
        context,
      )
    },
    (error) => logger.error({ error }, 'Bot handler error'),
  )
}) satisfies APIGatewayProxyHandler

export default telegramBotHandler
