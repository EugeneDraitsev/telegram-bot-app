import { $ } from 'bun'
import assert from 'node:assert/strict'

import { checkQueues, checkReplies, fixture, updates } from './commands.js'
import { invoke } from './offline.js'

const suffix = process.platform === 'win32' ? '.exe' : ''
const webhookCmd = ['./.layers/aot/standalone/bootstrap' + suffix]
const replyCmd = ['./.layers/aot/standalone/reply' + suffix]

// No bot API calls, queue writes or real credentials. Exercise warm reuse too.
function webhook(update: unknown) {
  return JSON.stringify({
    headers: { 'x-telegram-bot-api-secret-token': 'sample' },
    body: JSON.stringify(update),
  })
}
const input = [
  JSON.stringify({ headers: {} }),
  '{',
  webhook({ update_id: 1 }),
  ...updates.map(webhook),
]
const responses: {
  path: string
  body: { statusCode?: number; errorType?: string }
}[] = []
let index = 0
const done = Promise.withResolvers<void>()
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (!path.startsWith('/2018-06-01/runtime/'))
      return fixture(request, path, (event) => call('sharp-renderer', event))
    if (path === '/2018-06-01/runtime/invocation/next') {
      // The runtime long-polls until the test shuts it down.
      if (index >= input.length) return new Promise<Response>(() => {})
      const body = input[index++]
      return new Response(body, {
        headers: {
          'Lambda-Runtime-Aws-Request-Id': String(index),
          'Lambda-Runtime-Deadline-Ms': String(Date.now() + 10000),
        },
      })
    }
    responses.push({
      path,
      body: (await request.json()) as {
        statusCode?: number
        errorType?: string
      },
    })
    if (responses.length === input.length) done.resolve()
    return new Response(null, { status: 202 })
  },
})
const endpoint = 'http://127.0.0.1:' + server.port
const env = {
  PATH: process.env.PATH,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  FFMPEG_PATH: process.env.FFMPEG_PATH,
  FONTCONFIG_PATH:
    process.platform === 'linux' ? process.cwd() + '/fonts' : undefined,
  WEBSOCKET_CONNECTIONS_TABLE_NAME: 'connections',
  WEBSOCKET_CONNECTIONS_CHAT_ID_INDEX_NAME: 'by-chat',
  WEBSOCKET_BROADCAST_ENDPOINT: 'example.invalid',
  WEBSOCKET_BROADCAST_FUNCTION_NAME: 'broadcast',
  NODE_PATH: process.env.NODE_PATH || process.cwd() + '/node_modules',
  _HANDLER: 'telegram-bot',
  AWS_ENDPOINT_URL: endpoint,
  AWS_ACCESS_KEY_ID: 'sample',
  AWS_SECRET_ACCESS_KEY: 'sample',
  region: 'eu-central-1',
  AWS_REGION: 'eu-central-1',
  AWS_MAX_ATTEMPTS: '1',
  ACTIVITY_WORKER_QUEUE_URL: endpoint + '/activity',
  REPLY_WORKER_QUEUE_URL: endpoint + '/reply',
  AGENT_WORKER_QUEUE_URL: endpoint + '/agent',
  SHARP_RENDERER_FUNCTION_NAME: 'renderer',
  STATISTICS_ACCESS_SECRET: 'test-only',
  BRAVE_API_KEY: 'sample',
  OPEN_WEATHER_MAP_TOKEN: 'sample',
  TAVILY_API_KEY: 'sample',
  UPSTASH_REDIS_URL: endpoint,
  UPSTASH_REDIS_TOKEN: 'sample',
  AWS_LAMBDA_RUNTIME_API: '127.0.0.1:' + server.port,
  TELEGRAM_WEBHOOK_SECRET: 'sample',
  TELEGRAM_BOT_INFO:
    '{"id":1,"username":"sample_bot","is_bot":true,"first_name":"Sample"}',
  TOKEN: '1:sample',
  SystemRoot: process.env.SystemRoot,
}
process.env.STATISTICS_ACCESS_SECRET = env.STATISTICS_ACCESS_SECRET

function call(name: string, event: unknown) {
  return invoke(
    name,
    event,
    {
      awsRequestId: crypto.randomUUID(),
      getRemainingTimeInMillis: () => 15000,
    },
    env,
  )
}
async function checkHandlers() {
  assert.partialDeepStrictEqual(
    await call('telegram-admin-api', {
      httpMethod: 'GET',
      path: '/chats',
      headers: {},
    }),
    { statusCode: 401 },
  )
  const requestContext = {
    connectionId: 'test',
    domainName: 'example.invalid',
    stage: 'test',
  }
  for (const name of ['websocket-connect', 'websocket-disconnect']) {
    assert.deepEqual(await call(name, { requestContext }), {
      statusCode: 200,
      body: '',
    })
  }
  assert.partialDeepStrictEqual(
    await call('websocket-stats', { requestContext, body: '{}' }),
    { statusCode: 400 },
  )
  assert.equal(
    await call('websocket-broadcast-stats', { chatId: '-123' }),
    null,
  )
  assert.partialDeepStrictEqual(await call('video-trimmer', {}), {
    statusCode: 400,
  })
  const batch = (job: unknown) => ({
    Records: [{ messageId: '123', body: JSON.stringify(job) }],
  })
  const success = { batchItemFailures: [] }
  const { message } = updates[0]
  assert.deepEqual(
    await call('telegram-activity-worker', batch({ message })),
    success,
  )
  assert.deepEqual(
    await call(
      'telegram-agent-worker',
      batch({ message: { ...message, chat: { ...message.chat, id: -999 } } }),
    ),
    success,
  )
  assert.deepEqual(
    await call('telegram-reply-worker', { Records: [] }),
    success,
  )
  console.log('Verified admin, WebSocket, media validation and SQS workers')
}
function run(cmd: string[], jobs?: string[]) {
  return Bun.spawn(cmd, {
    env,
    stdin: jobs ? Buffer.from(JSON.stringify(jobs)) : 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    timeout: 90000,
  })
}
const worker = run(webhookCmd)
try {
  await Promise.race([done.promise, worker.exited])
  assert.deepEqual(
    responses.map((r) => [r.path, r.body.statusCode ?? r.body.errorType]),
    [
      ['/2018-06-01/runtime/invocation/1/response', 403],
      ['/2018-06-01/runtime/invocation/2/error', 'SyntaxError'],
      ['/2018-06-01/runtime/invocation/3/response', 200],
      ...updates.map((_, index) => [
        '/2018-06-01/runtime/invocation/' + (index + 4) + '/response',
        200,
      ]),
    ],
  )
  worker.kill()
  await checkHandlers()
  await $`${process.execPath} compile --trim --outfile .layers/aot/standalone/reply tools/aot/reply-smoke.ts`
  const reply = run(replyCmd, checkQueues())
  assert.equal(await reply.exited, 0)
  checkReplies()
} finally {
  if (!worker.killed) worker.kill()
  await server.stop(true)
  await worker.exited
}
