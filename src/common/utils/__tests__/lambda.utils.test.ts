import { type InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { mock, spyOn } from 'bun:test'

import { invokeLambda, invokeLambdaForBuffer, invokeLambdaForJson } from '..'

const mockLambdaSend = (
  implementation: (this: LambdaClient, command: InvokeCommand) => unknown,
) =>
  spyOn(LambdaClient.prototype, 'send').mockImplementation(
    implementation as LambdaClient['send'],
  )

afterEach(() => mock.restore())

describe('invokeLambda', () => {
  const name = 'my-function'
  const payload = { chatId: 123, text: 'hello' }

  test.each([true, false, undefined])(
    'sends a JSON buffer and selects invocation mode for async=%s',
    async (asyncMode) => {
      const response = { StatusCode: 200, $metadata: {} }
      const send = mockLambdaSend(async () => response)
      await expect(
        invokeLambda({ name, payload, async: asyncMode }),
      ).resolves.toEqual(response)
      expect(send).toHaveBeenCalledTimes(1)
      const { input } = send.mock.calls[0][0] as InvokeCommand
      expect(input.FunctionName).toBe(name)
      expect(input.InvocationType).toBe(asyncMode ? 'Event' : undefined)
      expect(input.Payload).toEqual(Buffer.from(JSON.stringify(payload)))
    },
  )

  test('uses the offline endpoint only on request and reuses clients by endpoint', async () => {
    const previous = process.env.IS_OFFLINE
    const clients: LambdaClient[] = []
    mockLambdaSend(async function () {
      clients.push(this)
      return { StatusCode: 200 }
    })
    try {
      process.env.IS_OFFLINE = 'true'
      await invokeLambda({ name, payload, customEndpoint: true })
      await invokeLambda({ name: 'second', payload, customEndpoint: true })
      await invokeLambda({ name, payload })
      process.env.IS_OFFLINE = 'false'
      await invokeLambda({ name, payload, customEndpoint: true })
    } finally {
      if (previous === undefined) delete process.env.IS_OFFLINE
      else process.env.IS_OFFLINE = previous
    }
    const [offline, second, normal, online] = clients
    expect(second).toBe(offline)
    expect(normal).not.toBe(offline)
    expect(online).toBe(normal)
    expect(await offline.config.endpoint?.()).toMatchObject({
      protocol: 'http:',
      hostname: 'localhost',
      port: 3002,
    })
  })
})

describe('Lambda results', () => {
  const options = { label: 'renderer', name: 'fn', payload: {} }
  function reply(body: unknown, statusCode = 200) {
    return { Payload: Buffer.from(JSON.stringify({ statusCode, body })) }
  }

  test('decodes a base64 body', async () => {
    mockLambdaSend(async () => reply(Buffer.from('png').toString('base64')))
    await expect(invokeLambdaForBuffer(options)).resolves.toEqual(
      Buffer.from('png'),
    )
  })

  test.each([
    [{ FunctionError: 'Unhandled' }, 'Unhandled'],
    [reply(JSON.stringify({ error: 'bad svg' }), 400), 'bad svg'],
    [reply('', 500), 'renderer failed'],
    [reply(undefined), 'renderer returned no body'],
    [reply(''), 'renderer returned an empty body'],
  ] as const)('reports %o as "%s"', async (response, error) => {
    mockLambdaSend(async () => response)
    await expect(invokeLambdaForBuffer(options)).rejects.toThrow(error)
  })

  test('parses JSON results and rejects malformed bodies', async () => {
    mockLambdaSend(async () => reply('{"value":42}'))
    await expect(invokeLambdaForJson(options)).resolves.toEqual({ value: 42 })
    mockLambdaSend(async () => reply('invalid'))
    await expect(invokeLambdaForJson(options)).rejects.toThrow(
      'renderer returned an unreadable body',
    )
  })
})
