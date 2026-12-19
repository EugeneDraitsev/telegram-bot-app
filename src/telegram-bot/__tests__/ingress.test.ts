import { mock, spyOn } from 'bun:test'
import { Api, Bot } from 'grammy/web'

import type { APIGatewayProxyEvent, Context } from 'aws-lambda'
import type { Update } from 'grammy/types'

import * as common from '@tg-bot/common'

let handler: typeof import('../index').default
const event = {
  body: '{}',
  headers: { 'x-telegram-bot-api-secret-token': 'secret' },
} as unknown as APIGatewayProxyEvent
const context = { awsRequestId: 'request-1' } as Context
const originalSecret = process.env.TELEGRAM_WEBHOOK_SECRET

beforeAll(async () => {
  // The module builds its bot on import, and grammY rejects an empty token.
  process.env.TOKEN ||= 'test-token'
  handler = (await import('../index.js')).telegramBotHandler
})

afterEach(() => {
  mock.restore()
  if (originalSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET
  else process.env.TELEGRAM_WEBHOOK_SECRET = originalSecret
})

test('bounds the cold-start getMe and answers 503 so Telegram retries', async () => {
  process.env.TELEGRAM_WEBHOOK_SECRET = 'secret'
  const loggerError = spyOn(common.logger, 'error').mockImplementation(() => {})
  spyOn(Bot.prototype, 'isInited').mockReturnValue(false)
  const init = spyOn(Bot.prototype, 'init').mockRejectedValue(
    new Error('The operation timed out'),
  )

  await expect(handler(event, context)).resolves.toEqual({
    statusCode: 503,
    body: '',
  })

  const signal = init.mock.calls[0]?.[0] as AbortSignal | undefined
  expect(signal).toBeInstanceOf(AbortSignal)
  expect(loggerError).toHaveBeenCalledWith(
    { error: expect.any(Error) },
    'Bot handler error',
  )
})

function mockDispatch() {
  process.env.TELEGRAM_WEBHOOK_SECRET = 'secret'
  spyOn(Api.prototype, 'getMe').mockResolvedValue({
    id: 100,
    is_bot: true,
    username: 'OurBot',
  } as Bot['botInfo'])
  spyOn(common, 'isAgenticChatEnabled').mockResolvedValue(true)
  const ack = { $metadata: {} }
  const activity = spyOn(common, 'enqueueActivityWorker').mockResolvedValue(ack)
  const agent = spyOn(common, 'enqueueAgentWorker').mockResolvedValue(ack)
  const reply = spyOn(common, 'enqueueReplyWorker').mockResolvedValue(ack)
  const fetchSpy = spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('unexpected API call at ingress'),
  )
  const dispatch = async (update: object) => {
    const body = JSON.stringify({ update_id: 1, ...update })
    await expect(handler({ ...event, body }, context)).resolves.toMatchObject({
      statusCode: 200,
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  }
  return { activity, agent, reply, dispatch }
}

const channel = { id: -100, type: 'channel', title: 'Test' }
const command = (length: number) => [{ type: 'bot_command', offset: 0, length }]

test('enqueues a channel video for activity and agent processing without downloading it at ingress', async () => {
  const { activity, agent, dispatch } = mockDispatch()
  const post = {
    message_id: 7,
    chat: channel,
    caption: '/q explain',
    caption_entities: command(2),
    video: { file_id: 'clip' },
  }
  await dispatch({ channel_post: post })
  expect(activity).toHaveBeenCalledWith({ message: post, command: '/q' })
  expect(agent).toHaveBeenCalledWith({
    message: { ...post, caption: 'explain' },
    commandName: 'q',
  })
})

test('executes a plain channel command only in the reply worker', async () => {
  const { activity, reply, agent, dispatch } = mockDispatch()
  const sendDice = spyOn(Api.prototype, 'sendDice').mockResolvedValue(
    {} as Awaited<ReturnType<Api['sendDice']>>,
  )
  const post = {
    message_id: 7,
    chat: channel,
    text: '/dice',
    entities: command(5),
  }
  await dispatch({ channel_post: post })
  expect(activity).toHaveBeenCalledWith({ message: post, command: '/dice' })
  expect(reply).toHaveBeenCalledWith({ update_id: 1, message: post })
  expect(agent).not.toHaveBeenCalled()
  expect(sendDice).not.toHaveBeenCalled()

  const { processTelegramReply } = await import('../telegram-reply-worker.js')
  spyOn(common, 'runIdempotentWorkerTask').mockImplementation(
    async ({ task }) => ({
      duplicate: false,
      value: await task(),
    }),
  )
  await processTelegramReply(reply.mock.calls[0][0] as Update, context)
  expect(sendDice).toHaveBeenCalledTimes(1)
  expect(sendDice.mock.calls[0][0]).toBe(channel.id)
})

test('routes text edits only to the agent FIFO without counting or dispatching a new command', async () => {
  const { activity, reply, agent, dispatch } = mockDispatch()
  const editedMessage = {
    message_id: 12,
    chat: { id: 123, type: 'group' },
    text: '/q эфир',
    entities: command(2),
  }
  await dispatch({ edited_message: editedMessage, update_id: 100 })
  expect(agent).toHaveBeenCalledWith({ editedMessage, editUpdateId: 100 })
  expect(activity).not.toHaveBeenCalled()
  expect(reply).not.toHaveBeenCalled()
  spyOn(common, 'isAgenticChatEnabled').mockResolvedValue(false)
  await dispatch({ edited_message: editedMessage, update_id: 101 })
  expect(agent).toHaveBeenCalledTimes(1)
})

test.each(['/q', '/dice', '/custom'])(
  'stores a forwarded %s caption without executing it, then honors a fresh bare /q',
  async (name) => {
    const { activity, reply, agent, dispatch } = mockDispatch()
    const chat = { id: -101, type: 'supergroup', title: 'Test' }
    const forwarded = {
      message_id: 7,
      chat,
      forward_origin: { type: 'channel', chat: channel },
      caption: `${name} hello`,
      caption_entities: command(name.length),
      video: { file_id: 'clip' },
    }
    await dispatch({ message: forwarded })
    expect(activity).toHaveBeenCalledWith({ message: forwarded, command: '' })
    expect(agent).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()

    const request = {
      message_id: 8,
      chat,
      text: '/q',
      entities: command(2),
      reply_to_message: forwarded,
    }
    await dispatch({ message: request })
    expect(agent).toHaveBeenCalledWith({
      message: { ...request, text: '' },
      commandName: 'q',
    })
  },
)

test('preserves the album id when a channel user replies to its cover photo', async () => {
  const { agent, dispatch } = mockDispatch()
  const post = {
    message_id: 8,
    chat: channel,
    text: 'бот, сравни фото и видео',
    reply_to_message: {
      message_id: 7,
      media_group_id: 'mixed',
      photo: [{ file_id: 'cover', width: 200, height: 200 }],
    },
  }
  await dispatch({ channel_post: post })
  expect(agent).toHaveBeenCalledWith({ message: post })
  const request = { ...post, text: '/q', entities: command(2) }
  await dispatch({ channel_post: request })
  expect(agent).toHaveBeenCalledWith({
    message: { ...request, text: '' },
    commandName: 'q',
  })
})
