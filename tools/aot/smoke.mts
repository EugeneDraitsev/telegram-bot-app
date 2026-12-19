import assert from 'node:assert/strict'

// No bot API calls, queue writes or real credentials. Exercise warm reuse too.
const input = [
  JSON.stringify({ headers: {} }),
  '{',
  JSON.stringify({
    headers: { 'x-telegram-bot-api-secret-token': 'sample' },
    body: '{"update_id":1}',
  }),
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
    if (path === '/2018-06-01/runtime/invocation/next') {
      if (index >= input.length) return new Response(null, { status: 410 })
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
const worker = Bun.spawn(
  process.argv.includes('--standalone')
    ? [
        './.layers/aot/standalone/bootstrap' +
          (process.platform === 'win32' ? '.exe' : ''),
      ]
    : [process.execPath, '--aot-program-file', '.layers/aot/handler.aot'],
  {
    env: {
      AWS_LAMBDA_RUNTIME_API: '127.0.0.1:' + server.port,
      TELEGRAM_WEBHOOK_SECRET: 'sample',
      TELEGRAM_BOT_INFO:
        '{"id":1,"username":"sample_bot","is_bot":true,"first_name":"Sample"}',
      TOKEN: '1:sample',
      SystemRoot: process.env.SystemRoot,
    },
    stdout: 'inherit',
    stderr: 'inherit',
  },
)
const timer = setTimeout(
  () => done.reject(new Error('Runtime smoke test timed out')),
  15000,
)
try {
  await Promise.race([done.promise, worker.exited])
  assert.deepEqual(
    responses.map((r) => [r.path, r.body.statusCode ?? r.body.errorType]),
    [
      ['/2018-06-01/runtime/invocation/1/response', 403],
      ['/2018-06-01/runtime/invocation/2/error', 'SyntaxError'],
      ['/2018-06-01/runtime/invocation/3/response', 200],
    ],
  )
} finally {
  clearTimeout(timer)
  worker.kill()
  await server.stop(true)
  await worker.exited
}
