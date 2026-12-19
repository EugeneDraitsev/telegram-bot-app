import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { resolve } from 'node:path'

import type { Context } from 'aws-lambda'

// Serverless Offline hosts this adapter in a Node worker. Give the same Bun
// bootstrap used in Lambda one invocation, isolated from other local requests.
export async function handler(event: unknown, context: Context) {
  return invoke(
    context.functionName.replace(/^telegram-local-/, ''),
    event,
    context,
    { ...process.env, IS_OFFLINE: 'true', NODE_PATH: resolve('node_modules') },
  )
}

export async function invoke(
  name: string,
  event: unknown,
  context: Pick<Context, 'awsRequestId' | 'getRemainingTimeInMillis'>,
  env: NodeJS.ProcessEnv,
  directory?: string,
) {
  const requestId = context.awsRequestId
  const remaining = context.getRemainingTimeInMillis()
  const deadline = Date.now() + remaining
  const nonce = randomUUID()
  const base = '/' + nonce + '/2018-06-01/runtime/'
  const invocation = base + 'invocation/' + requestId
  const result = Promise.withResolvers<unknown>()
  let delivered = false
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === base + 'invocation/next') {
      if (delivered) return
      delivered = true
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Lambda-Runtime-Aws-Request-Id': requestId,
        'Lambda-Runtime-Deadline-Ms': deadline,
      })
      res.end(JSON.stringify(event))
      return
    }
    const success = req.url === invocation + '/response'
    if (
      req.method !== 'POST' ||
      (!success &&
        req.url !== invocation + '/error' &&
        req.url !== base + 'init/error')
    ) {
      res.writeHead(404).end()
      return
    }

    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('error', result.reject)
    req.on('end', () => {
      res.writeHead(202).end()
      try {
        const payload = JSON.parse(body)
        if (success) result.resolve(payload)
        else result.reject(new Error(payload.errorMessage))
      } catch (error) {
        result.reject(error)
      }
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Missing local runtime address')
  const binary = process.platform === 'win32' ? 'bootstrap.exe' : 'bootstrap'
  const child = spawn(
    resolve(directory ?? '.layers/aot/standalone', binary),
    [],
    {
      cwd: directory,
      windowsHide: true,
      timeout: Math.max(1, remaining),
      stdio: 'inherit',
      env: {
        ...env,
        _HANDLER: name,
        AWS_LAMBDA_RUNTIME_API: `127.0.0.1:${address.port}/${nonce}`,
      },
    },
  )
  child.once('error', result.reject)
  child.once('exit', (code, signal) =>
    result.reject(new Error('Bun AOT process exited: ' + (signal ?? code))),
  )
  try {
    return await result.promise
  } finally {
    child.kill()
    server.close()
    server.closeAllConnections()
  }
}
