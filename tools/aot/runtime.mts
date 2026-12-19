import type { Context } from 'aws-lambda'

// AWS sets _HANDLER from the function configuration. Load only that function,
// once per execution environment, before polling the Runtime API.
async function loadHandler(name: string | undefined) {
  switch (name) {
    case 'telegram-bot':
      return (await import('../../src/telegram-bot/index.js')).default
    case 'telegram-admin-api':
      return (await import('../../src/admin-api/index.js')).default
    case 'telegram-reply-worker':
      return (await import('../../src/telegram-bot/telegram-reply-worker.js'))
        .default
    case 'telegram-agent-worker':
      return (await import('../../src/agent-worker/index.js')).default
    case 'telegram-activity-worker':
      return (await import('../../src/telegram-bot/activity-worker.js')).default
    case 'currency-scheduler':
      return (await import('../../src/telegram-bot/currency-scheduler.js'))
        .default
    case 'sharp-renderer':
      return (await import('../../src/sharp-renderer/index.js')).default
    case 'video-trimmer':
      return (await import('../../src/video-trimmer/index.js')).default
    case 'websocket-connect':
      return (await import('../../src/websockets/index.js')).connect
    case 'websocket-disconnect':
      return (await import('../../src/websockets/index.js')).disconnect
    case 'websocket-stats':
      return (await import('../../src/websockets/index.js')).stats
    case 'websocket-broadcast-stats':
      return (await import('../../src/websockets/index.js')).broadcastStats
    default:
      throw new Error('Unknown Lambda handler: ' + name)
  }
}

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

const handler = await loadHandler(process.env._HANDLER)
  .then((fn) => {
    if (typeof fn !== 'function') throw new Error('Invalid Lambda export')
    return fn as (
      event: unknown,
      context: Pick<Context, 'awsRequestId' | 'getRemainingTimeInMillis'>,
    ) => Promise<unknown>
  })
  .catch(async (error) => {
    await report('init/error', error)
    throw error
  })

while (true) {
  const event = await fetch(runtime + 'invocation/next', { timeout: false })
  const awsRequestId = event.headers.get('Lambda-Runtime-Aws-Request-Id')
  if (!event.ok || !awsRequestId) throw new Error('Invalid Lambda invocation')
  const trace = event.headers.get('Lambda-Runtime-Trace-Id')
  if (trace) process.env._X_AMZN_TRACE_ID = trace
  else delete process.env._X_AMZN_TRACE_ID
  const path = 'invocation/' + awsRequestId
  const deadline = Number(event.headers.get('Lambda-Runtime-Deadline-Ms'))
  let result
  try {
    result = await handler(await event.json(), {
      awsRequestId,
      getRemainingTimeInMillis: () => Math.max(0, deadline - Date.now()),
    })
  } catch (error) {
    await report(path + '/error', error)
    continue
  }
  await post(path + '/response', result ?? null)
}
