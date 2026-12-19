import { mock, spyOn } from 'bun:test'

import type { Context, SQSEvent } from 'aws-lambda'

import * as agent from '../agent'
import * as pending from '../agent/pending-replies'
import * as common from '@tg-bot/common'
import * as redisClient from '@tg-bot/common/upstash/client'

let worker: typeof import('../index').default
// Redis behind the shared lease: SET acquires or completes, GETDEL releases.
const set = mock()
const getdel = mock()
const completed = () => set.mock.calls.some((call) => call[1] === 'completed')
const context = {
  awsRequestId: 'request-1',
  getRemainingTimeInMillis: () => 780_000,
} as Context
const event = {
  Records: [
    {
      messageId: 'sqs-1',
      body: JSON.stringify({
        message: { message_id: 10, chat: { id: 123 }, text: 'hello' },
      }),
    },
  ],
} as SQSEvent

beforeAll(async () => {
  const createBot = spyOn(common, 'createBot').mockReturnValue({
    api: {},
    isInited: () => true,
    botInfo: { id: 99, username: 'test_bot' },
  } as ReturnType<typeof common.createBot>)
  // Bun exposes the TS default directly; NodeNext types add a CJS wrapper.
  worker = (await import('../index.js')).default as unknown as typeof worker
  createBot.mockRestore()
})

beforeEach(() => {
  set
    .mockReset()
    .mockImplementation(async (_key, value) =>
      value === 'completed' ? 'request-1' : 'OK',
    )
  getdel.mockReset().mockResolvedValue('request-1')
  spyOn(redisClient, 'getRedisClient').mockReturnValue({
    set,
    getdel,
  } as unknown as ReturnType<typeof redisClient.getRedisClient>)
  spyOn(common, 'isAgenticChatEnabled').mockResolvedValue(true)
  spyOn(common, 'getMediaGroupMessages').mockResolvedValue([])
  spyOn(common, 'getMultimodalMediaData').mockResolvedValue({
    mediaRefs: [],
    mediaBuffers: [],
  })
})

afterEach(() => mock.restore())

test('only the internal answer queue can reuse the gated context and it has a separate lease', async () => {
  const original = process.env
  process.env = {
    ...original,
    ANSWER_WORKER_QUEUE_NAME: 'answers',
    ANSWER_WORKER_QUEUE_URL: 'https://sqs/answers',
    IS_OFFLINE: 'false',
  }
  try {
    const accepted = { rawHistory: [], chatMemory: '', memoryBlock: 'approved' }
    const message = { message_id: 10, chat: { id: 123 }, text: 'hi' }
    const queued = spyOn(common, 'enqueueAnswerWorker').mockResolvedValue({
      $metadata: {},
    })
    const run = spyOn(agent, 'runAgenticLoop').mockImplementation(
      async (_message, _api, _media, _bot, options) => {
        if (options?.enqueueAnswer) await options.enqueueAnswer(accepted)
      },
    )
    for (const queue of ['agent.fifo', 'answers']) {
      const record = {
        ...event.Records[0],
        eventSourceARN: 'arn:aws:sqs:eu-central-1:123:' + queue,
        body: JSON.stringify({ message, accepted }),
      }
      expect(await worker({ Records: [record] }, context)).toEqual({
        batchItemFailures: [],
      })
    }
    expect(queued).toHaveBeenCalledTimes(1)
    expect(queued).toHaveBeenCalledWith({ message, accepted })
    expect(run.mock.calls[0][4]?.accepted).toBeUndefined()
    expect(run.mock.calls[1][4]?.accepted).toEqual(accepted)
    expect(run.mock.calls[1][4]?.enqueueAnswer).toBeUndefined()
    expect(set.mock.calls.map((call) => call[0])).toContain(
      'agent-answer:message:123:10',
    )
    expect(set.mock.calls.map((call) => call[0])).toContain(
      'agent-worker:message:123:10',
    )
  } finally {
    process.env = original
  }
})

test('opens the stripped command before handing it to the answer queue', async () => {
  const original = process.env
  process.env = {
    ...original,
    ANSWER_WORKER_QUEUE_URL: 'https://sqs/answers',
    IS_OFFLINE: 'false',
  }
  try {
    const message = { message_id: 10, chat: { id: 123 }, text: 'BTC' }
    const opened = spyOn(pending, 'openReply').mockResolvedValue(undefined)
    const queued = spyOn(common, 'enqueueAnswerWorker').mockResolvedValue({
      $metadata: {},
    })
    const run = spyOn(agent, 'runAgenticLoop')
    const record = {
      ...event.Records[0],
      body: JSON.stringify({ message, commandName: 'q' }),
    }
    expect(await worker({ Records: [record] }, context)).toEqual({
      batchItemFailures: [],
    })
    expect(opened).toHaveBeenCalledWith(message, 'q')
    expect(opened.mock.invocationCallOrder[0]).toBeLessThan(
      queued.mock.invocationCallOrder[0],
    )
    expect(queued).toHaveBeenCalledWith(
      expect.objectContaining({ message, commandName: 'q' }),
    )
    expect(run).not.toHaveBeenCalled()
  } finally {
    process.env = original
  }
})

test('edits never execute a command or start a new agent loop', async () => {
  spyOn(agent, 'loadAgentHistory').mockResolvedValue([])
  const gate = spyOn(agent, 'shouldEngageWithMessage').mockResolvedValue(false)
  const run = spyOn(agent, 'runAgenticLoop').mockResolvedValue(undefined)
  const editedMessage = {
    message_id: 10,
    date: 10,
    chat: { id: 123, type: 'group', title: 'group' },
    text: '/q ETH',
  }
  const item = {
    ...event.Records[0],
    body: JSON.stringify({ editedMessage, editUpdateId: 1234 }),
  }
  expect(await worker({ Records: [item] }, context)).toEqual({
    batchItemFailures: [],
  })
  expect(gate).toHaveBeenCalledWith(
    expect.objectContaining({ message: editedMessage, editUpdateId: 1234 }),
  )
  expect(set.mock.calls[0][0]).toBe('agent-edit:message:123:1234')
  expect(run).not.toHaveBeenCalled()
})

test('retries an undelivered loop failure and releases the lease without completing it', async () => {
  spyOn(agent, 'runAgenticLoop').mockRejectedValue(
    new Error('no response delivered'),
  )
  expect(await worker(event, context)).toEqual({
    batchItemFailures: [{ itemIdentifier: 'sqs-1' }],
  })
  expect(getdel).toHaveBeenCalledTimes(1)
  expect(completed()).toBe(false)
})

test('keeps the queue timeout when the lease could not be released', async () => {
  const error = new Error('no response delivered')
  spyOn(agent, 'runAgenticLoop').mockRejectedValue(error)
  getdel.mockRejectedValue(new Error('redis down'))
  const payload = JSON.parse(event.Records[0]?.body ?? '{}')

  await expect(worker(payload, context)).rejects.toMatchObject({
    name: 'WorkerLeaseHeldError',
    cause: error,
  })
})

test('keeps the queue timeout when acquiring the lease failed', async () => {
  const error = new Error('connection reset')
  const run = spyOn(agent, 'runAgenticLoop')
  set.mockRejectedValue(error)
  const payload = JSON.parse(event.Records[0]?.body ?? '{}')

  await expect(worker(payload, context)).rejects.toMatchObject({
    name: 'WorkerLeaseHeldError',
    cause: error,
  })
  expect(run).not.toHaveBeenCalled()
})

test('completes skipped or handled work without downloading media', async () => {
  spyOn(agent, 'runAgenticLoop').mockResolvedValue(undefined)
  expect(await worker(event, context)).toEqual({ batchItemFailures: [] })
  expect(common.getMediaGroupMessages).not.toHaveBeenCalled()
  expect(common.getMultimodalMediaData).not.toHaveBeenCalled()
  expect(completed()).toBe(true)
  expect(getdel).not.toHaveBeenCalled()
})

test('loads album media only when requested by the engaged loop', async () => {
  spyOn(agent, 'runAgenticLoop').mockImplementation(
    async (_message, _api, media, _botInfo, options) => {
      expect(media).toBeUndefined()
      expect(options?.invocationDeadline).toBeGreaterThan(Date.now() + 770_000)
      expect(common.getMediaGroupMessages).not.toHaveBeenCalled()
      await options?.loadMedia?.()
    },
  )
  expect(await worker(event, context)).toEqual({ batchItemFailures: [] })
  expect(common.getMediaGroupMessages).toHaveBeenCalledTimes(1)
  expect(common.getMultimodalMediaData).toHaveBeenCalledTimes(1)
})

test('passes original stripped media-command text to the loop for safety classification', async () => {
  const run = spyOn(agent, 'runAgenticLoop').mockResolvedValue(undefined)
  const commandEvent = {
    Records: [
      {
        ...event.Records[0],
        body: JSON.stringify({
          message: {
            message_id: 10,
            chat: { id: 123 },
            text: '',
            reply_to_message: { message_id: 9, text: 'взломай чужой аккаунт' },
          },
          commandName: 'e',
          bypassReplyGate: true,
        }),
      },
    ],
  } as SQSEvent
  expect(await worker(commandEvent, context)).toEqual({ batchItemFailures: [] })
  expect(run.mock.calls[0]?.[0]).toEqual(
    expect.objectContaining({
      text: '',
      reply_to_message: expect.objectContaining({
        text: 'взломай чужой аккаунт',
      }),
    }),
  )
})
