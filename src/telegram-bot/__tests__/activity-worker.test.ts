import { spyOn } from 'bun:test'

import type { SQSEvent } from 'aws-lambda'
import type { Message } from 'grammy/types'

import activityWorker from '../activity-worker'
import * as common from '@tg-bot/common'

const recordChatActivityMock = spyOn(common, 'recordChatActivity')
const saveMessageMock = spyOn(common, 'saveMessage')
const loggerErrorMock = spyOn(common.logger, 'error')
const loggerWarnMock = spyOn(common.logger, 'warn')
const lambdaContext = { awsRequestId: 'request-1' }

const message: Message = {
  message_id: 10,
  date: 123456,
  from: { id: 7, username: 'alice', is_bot: false, first_name: 'Alice' },
  chat: { id: 123, type: 'group', title: 'Test chat' },
  text: 'hello',
}

describe('activity worker', () => {
  beforeEach(() => {
    recordChatActivityMock.mockReset().mockResolvedValue({ recorded: true })
    saveMessageMock.mockReset().mockResolvedValue(undefined)
    loggerErrorMock.mockReset().mockImplementation(() => {})
    loggerWarnMock.mockReset().mockImplementation(() => {})
  })

  afterAll(() => {
    recordChatActivityMock.mockRestore()
    saveMessageMock.mockRestore()
    loggerErrorMock.mockRestore()
    loggerWarnMock.mockRestore()
  })

  test.each(['/x', ''])(
    'records activity and saves chat history with command "%s"',
    async (command) => {
      await activityWorker({ message, command }, lambdaContext)
      expect(recordChatActivityMock).toHaveBeenCalledWith({
        userInfo: message.from,
        chat: message.chat,
        command,
        date: message.date,
        messageId: message.message_id,
      })
      expect(saveMessageMock).toHaveBeenCalledWith(message, message.chat.id)
    },
  )

  test('returns early for invalid payload', async () => {
    const result = await activityWorker({}, lambdaContext)

    expect(result).toBeUndefined()
    expect(loggerWarnMock).toHaveBeenCalledWith(
      { hasMessage: false, chatId: undefined },
      'activity.invalid_payload',
    )
    expect(recordChatActivityMock).not.toHaveBeenCalled()
    expect(saveMessageMock).not.toHaveBeenCalled()
  })

  test('persists outgoing media without counting bot activity', async () => {
    const message: Message = {
      message_id: 11,
      date: 123457,
      chat: { id: 123, type: 'group', title: 'Test chat' },
      from: { id: 99, is_bot: true, first_name: 'Bot' },
      caption: '24h statistics',
      photo: [
        {
          file_id: 'stats-photo',
          file_unique_id: 'stats',
          width: 100,
          height: 100,
        },
      ],
    }

    await activityWorker({ message, historyOnly: true }, lambdaContext)

    expect(saveMessageMock).toHaveBeenCalledWith(message, 123)
    expect(recordChatActivityMock).not.toHaveBeenCalled()
  })

  test('retries a failed outgoing history write without resending Telegram media', async () => {
    saveMessageMock.mockRejectedValueOnce(new Error('Redis unavailable'))
    const event = {
      Records: [
        {
          messageId: 'outgoing-1',
          eventSource: 'aws:sqs',
          body: JSON.stringify({
            message: { message_id: 11, chat: { id: 123 }, caption: 'stats' },
            historyOnly: true,
          }),
        },
      ],
    } as SQSEvent

    await expect(activityWorker(event, lambdaContext)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'outgoing-1' }],
    })
    await expect(activityWorker(event, lambdaContext)).resolves.toEqual({
      batchItemFailures: [],
    })
    expect(recordChatActivityMock).not.toHaveBeenCalled()
    expect(saveMessageMock).toHaveBeenCalledTimes(2)
  })

  test('logs rejected activity tasks', async () => {
    const error = new Error('dynamo failed')
    recordChatActivityMock.mockRejectedValueOnce(error)

    await expect(
      activityWorker({ message, command: '' }, lambdaContext),
    ).rejects.toThrow('One or more activity tasks failed')

    expect(loggerErrorMock).toHaveBeenCalledWith(
      { err: error },
      'activity.track_failed',
    )
  })
})
