import { mock, spyOn } from 'bun:test'
import { Api, Bot } from 'grammy/web'

import type { Context as LambdaContext } from 'aws-lambda'
import type { Update } from 'grammy/types'

import * as common from '@tg-bot/common'

let processTelegramReply: typeof import('../telegram-reply-worker').processTelegramReply

beforeAll(async () => {
  // The module builds its bot on import, and grammY rejects an empty token.
  process.env.TOKEN ||= 'test-token'
  ;({ processTelegramReply } = await import('../telegram-reply-worker.js'))
})

const update = {
  update_id: 1,
  message: { message_id: 10, date: 1, chat: { id: 123, type: 'private' } },
} as Update
const context = { awsRequestId: 'request-1' } as LambdaContext

describe('telegram reply worker', () => {
  let handleUpdate: ReturnType<typeof mock>

  beforeEach(() => {
    spyOn(Api.prototype, 'getMe').mockResolvedValue({
      id: 100,
      is_bot: true,
      username: 'OurBot',
    } as Bot['botInfo'])
    handleUpdate = spyOn(Bot.prototype, 'handleUpdate')
    spyOn(common, 'runIdempotentWorkerTask').mockImplementation(
      async ({ task }) => ({
        duplicate: false,
        value: await task(),
      }),
    )
    spyOn(common.logger, 'warn').mockImplementation(() => {})
    spyOn(common.logger, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    mock.restore()
  })

  test('completes a command Telegram permanently rejects', async () => {
    handleUpdate.mockRejectedValue({
      error: {
        error_code: 400,
        description: 'Bad Request: message to be replied not found',
      },
    })

    await expect(processTelegramReply(update, context)).resolves.toEqual({
      statusCode: 200,
      body: 'OK',
    })
  })

  test('rethrows transient failures so SQS retries them', async () => {
    const error = { error: { error_code: 502 } }
    handleUpdate.mockRejectedValue(error)

    await expect(processTelegramReply(update, context)).rejects.toBe(error)
  })
})
