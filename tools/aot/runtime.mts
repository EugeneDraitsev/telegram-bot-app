// Experimental Runtime API client for the async Telegram webhook only.
import type { APIGatewayProxyEvent, Context } from 'aws-lambda'

const host = process.env.AWS_LAMBDA_RUNTIME_API
if (!host) throw new Error('AWS_LAMBDA_RUNTIME_API is required')
const runtime = 'http://' + host + '/2018-06-01/runtime/'

async function post(path: string, value: unknown) {
  const response = await fetch(runtime + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  })
  await response.text()
  if (!response.ok) throw new Error('Runtime API returned ' + response.status)
}

function report(path: string, error: unknown) {
  return post(path, {
    errorType: error instanceof Error ? error.name : 'Error',
    errorMessage: error instanceof Error ? error.message : String(error),
  })
}

const { telegramBotHandler: handler } =
  await import('../../src/telegram-bot/index.js').catch(async (error) => {
    await report('init/error', error)
    throw error
  })

while (true) {
  const event = await fetch(runtime + 'invocation/next', { timeout: false })
  const awsRequestId = event.headers.get('Lambda-Runtime-Aws-Request-Id')
  if (!event.ok || !awsRequestId) throw new Error('Invalid Lambda invocation')
  const path = 'invocation/' + awsRequestId
  const deadline = Number(event.headers.get('Lambda-Runtime-Deadline-Ms'))
  let result
  try {
    result = await handler(
      (await event.json()) as APIGatewayProxyEvent,
      {
        awsRequestId,
        getRemainingTimeInMillis: () => Math.max(0, deadline - Date.now()),
      } as Context,
    )
  } catch (error) {
    await report(path + '/error', error)
    continue
  }
  await post(path + '/response', result)
}
