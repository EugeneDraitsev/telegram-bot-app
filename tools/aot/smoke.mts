import { $ } from 'bun'
import assert from 'node:assert/strict'

import { checkQueues, checkReplies, fixture, updates } from './commands.js'

const standalone = process.argv.includes('--standalone')
async function compile(entry: string, program: string, binary = program) {
  const output = standalone
    ? `.layers/aot/standalone/${binary}`
    : `.layers/aot/${program}.aot`
  const mode = standalone ? '--trim' : '--no-compile-runtime'
  await $`${process.execPath} compile ${mode} --outfile ${output} ${entry}`
  const suffix = process.platform === 'win32' ? '.exe' : ''
  return standalone
    ? ['./' + output + suffix]
    : [process.execPath, '--aot-program-file', output]
}

const webhookCmd = await compile(
  'tools/aot/runtime.mts',
  'handler',
  'bootstrap',
)
const replyCmd = await compile('tools/aot/reply-smoke.ts', 'reply')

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
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (!path.startsWith('/2018-06-01/runtime/')) return fixture(request, path)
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
// The uncompiled Sharp handler uses the same loopback DynamoDB endpoint.
Object.assign(process.env, env)
function run(cmd: string[], jobs?: string[]) {
  return Bun.spawn(cmd, {
    env,
    stdin: jobs ? Buffer.from(JSON.stringify(jobs)) : 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    timeout: 30000,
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
  const reply = run(replyCmd, checkQueues())
  assert.equal(await reply.exited, 0)
  checkReplies()
} finally {
  if (!worker.killed) worker.kill()
  await server.stop(true)
  await worker.exited
}
