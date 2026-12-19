import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi'
import { DeleteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { mock, spyOn } from 'bun:test'

import type { APIGatewayProxyWebsocketEventV2 } from 'aws-lambda'

import { createStatisticsAccessToken, logger } from '@tg-bot/common'

const connectionsTableName = 'websocket-connections'
const connectionsChatIdIndexName = 'websocket-connections-chat-id'
const originalEnv = { ...process.env }

beforeAll(() => {
  process.env.WEBSOCKET_CONNECTIONS_TABLE_NAME = connectionsTableName
  process.env.WEBSOCKET_CONNECTIONS_CHAT_ID_INDEX_NAME =
    connectionsChatIdIndexName
  process.env.WEBSOCKET_BROADCAST_ENDPOINT = 'example.execute-api.test/prod'
  process.env.STATISTICS_ACCESS_SECRET = 'test-statistics-secret'
})

afterAll(() => {
  process.env = originalEnv
})

const loadHandlers = () => require('..') as typeof import('../index.js')

function mockPost(error?: Error) {
  return spyOn(
    ApiGatewayManagementApiClient.prototype,
    'send',
  ).mockImplementation(async () => {
    if (error) throw error
    return {}
  })
}

const createStatsEvent = (body: unknown) => {
  const bodyWithAccess =
    body && typeof body === 'object' && !Array.isArray(body)
      ? {
          accessToken: createStatisticsAccessToken(
            String((body as { chatId?: unknown }).chatId ?? '123'),
          ),
          ...body,
        }
      : body

  return {
    body: JSON.stringify(bodyWithAccess),
    requestContext: {
      connectionId: 'connection-1',
      domainName: 'example.execute-api.test',
      stage: 'prod',
    },
  } as APIGatewayProxyWebsocketEventV2
}

const createConnectEvent = () =>
  ({
    requestContext: {
      connectionId: 'connection-1',
    },
  }) as APIGatewayProxyWebsocketEventV2

describe('websocket handlers', () => {
  afterEach(() => {
    mock.restore()
  })

  test('connect updates connection metadata without clearing chat subscription fields', async () => {
    const { connect } = loadHandlers()
    const dynamoSendSpy = spyOn(
      DynamoDBDocumentClient.prototype,
      'send',
    ).mockImplementation(() => Promise.resolve({}))

    const response = await connect(createConnectEvent())

    expect(response.statusCode).toBe(200)
    expect(dynamoSendSpy).toHaveBeenCalledTimes(1)
    expect(dynamoSendSpy.mock.calls[0][0].input).toEqual(
      expect.objectContaining({
        TableName: connectionsTableName,
        Key: { connectionId: 'connection-1' },
        UpdateExpression: 'SET #date = :date, #ttl = :ttl',
        ExpressionAttributeNames: { '#date': 'date', '#ttl': 'ttl' },
      }),
    )
    expect(dynamoSendSpy.mock.calls[0][0].input).not.toHaveProperty('Item')
  })

  test('stats still sends a snapshot when subscription write finds no connection row', async () => {
    const { stats } = loadHandlers()
    const dynamoSendSpy = spyOn(
      DynamoDBDocumentClient.prototype,
      'send',
    ).mockImplementation((command) => {
      const input = command.input as Record<string, unknown>

      if (input.TableName === connectionsTableName) {
        return Promise.reject(
          Object.assign(new Error('missing connection'), {
            name: 'ConditionalCheckFailedException',
          }),
        )
      }

      if (input.TableName === 'chat-events') {
        return Promise.resolve({
          Items: [
            {
              chatId: '123',
              date: Date.now(),
              userInfo: { id: 1, first_name: 'Jane' },
            },
          ],
        })
      }

      if (input.TableName === 'chat-user-statistics') {
        return Promise.resolve({
          Items: [
            {
              chatId: '123',
              userId: 1,
              msgCount: 2,
              username: 'Jane',
              chatInfo: {
                id: 123,
                type: 'group',
                title: 'Test chat',
                invite_link: 'https://example.test/private-invite',
              },
              updatedAt: 1,
            },
          ],
        })
      }

      return Promise.reject(new Error(`unexpected table ${input.TableName}`))
    })
    const apiSendSpy = mockPost()

    const response = await stats(createStatsEvent({ chatId: '123' }))

    expect(response.statusCode).toBe(200)
    const statisticsReads = dynamoSendSpy.mock.calls.filter(
      ([command]) => (command.input as { Select?: string }).Select !== 'COUNT',
    )
    expect(statisticsReads).toHaveLength(3)
    expect(apiSendSpy).toHaveBeenCalledTimes(1)
    const postInput = apiSendSpy.mock.calls[0][0].input as { Data: unknown }

    const payload = JSON.parse(String(postInput.Data))
    expect(payload).toMatchObject({
      chatInfo: { id: 123, type: 'group', title: 'Test chat' },
      usersData: [{ id: 1, first_name: 'Jane', messages: 1 }],
      historicalData: [{ id: 1, msgCount: 2, username: 'Jane' }],
    })
    expect(Object.keys(payload.messageCounts)).toEqual([
      'day',
      'week',
      'month',
      'year',
    ])
    expect(payload.messageCounts.day).toHaveLength(24)
    expect(payload.messageCounts.week).toHaveLength(7)
    expect(payload.messageCounts.month).toHaveLength(30)
    expect(payload.messageCounts.year).toHaveLength(12)
  })

  // A chat of its own: the counts cache is module state shared across tests,
  // and a hit would hide the failure this asserts.
  test('stats still sends the snapshot when the counts queries fail', async () => {
    const { stats } = loadHandlers()
    spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(
      (command) => {
        const input = command.input as Record<string, unknown>

        if (input.Select === 'COUNT') {
          return Promise.reject(new Error('throttled'))
        }

        if (input.TableName === connectionsTableName) {
          return Promise.resolve({})
        }

        if (input.TableName === 'chat-events') {
          return Promise.resolve({
            Items: [
              {
                chatId: '456',
                date: Date.now(),
                userInfo: { id: 1, first_name: 'Jane' },
              },
            ],
          })
        }

        return Promise.resolve({ Items: [] })
      },
    )
    const apiSendSpy = mockPost()

    const response = await stats(createStatsEvent({ chatId: '456' }))

    expect(response.statusCode).toBe(200)
    // The chart is the widest failure surface in the snapshot; losing it must
    // not cost the viewer the parts that did load.
    expect(apiSendSpy).toHaveBeenCalledTimes(1)
    const postInput = apiSendSpy.mock.calls[0][0].input as { Data: unknown }
    const payload = JSON.parse(String(postInput.Data))

    expect(payload.messageCounts).toBeUndefined()
    expect(payload.usersData).toEqual([
      { id: 1, first_name: 'Jane', messages: 1 },
    ])
  })

  test.each([
    ['GoneException', true],
    ['ForbiddenException', false],
  ] as const)(
    'broadcast handles %s (remove subscription = %s)',
    async (name, remove) => {
      const { broadcastStats } = loadHandlers()
      const connection = { connectionId: 'connection-1', chatId: '123' }
      const dynamo = spyOn(
        DynamoDBDocumentClient.prototype,
        'send',
      ).mockImplementation(async (command) => {
        const input = command.input as Record<string, unknown>
        if (input.IndexName === connectionsChatIdIndexName)
          return { Items: [connection] }
        if (
          input.TableName === 'chat-events' ||
          input.TableName === 'chat-user-statistics'
        )
          return { Items: [] }
        if (command instanceof DeleteCommand) return {}
        throw new Error('unexpected input ' + input.TableName)
      })
      const post = mockPost(Object.assign(new Error(name), { name }))
      await broadcastStats({ chatId: '123' })
      expect(post).toHaveBeenCalledTimes(1)
      const deletes = dynamo.mock.calls.flatMap(([command]) =>
        command instanceof DeleteCommand ? [command.input] : [],
      )
      expect(deletes).toEqual(
        remove
          ? [
              {
                TableName: connectionsTableName,
                Key: { connectionId: connection.connectionId },
              },
            ]
          : [],
      )
    },
  )

  test('broadcast logs and skips invalid chat ids before reading connections', async () => {
    const { broadcastStats } = loadHandlers()
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {})
    const dynamoSendSpy = spyOn(
      DynamoDBDocumentClient.prototype,
      'send',
    ).mockImplementation(async () => ({}))

    await broadcastStats({ chatId: '0' })

    expect(warnSpy).toHaveBeenCalledWith(
      { chatId: '0' },
      'websocket.broadcast.invalid_chat_id',
    )
    expect(dynamoSendSpy).not.toHaveBeenCalled()
  })

  test.each([
    ['{"chatId":"0"}', 'invalid chat id'],
    ['{"chatId":0}', 'invalid chat id'],
    ['{"chatId":null}', 'missing chat id'],
    ['{', 'invalid json'],
    ...['null', 'true', '123', '[]'].map((body) => [
      body,
      'invalid stats body',
    ]),
  ])(
    'stats rejects %s before accessing data or sending a snapshot',
    async (body, message) => {
      const { stats } = loadHandlers()
      const dynamo = spyOn(
        DynamoDBDocumentClient.prototype,
        'send',
      ).mockImplementation(async () => ({}))
      const post = mockPost()
      const response = await stats({ ...createStatsEvent({}), body })
      expect(response.statusCode).toBe(400)
      expect(JSON.parse(response.body)).toEqual({ message })
      expect(dynamo).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
    },
  )

  test('stats rejects invalid access tokens before reading chat data', async () => {
    const { stats } = loadHandlers()
    const dynamoSendSpy = spyOn(DynamoDBDocumentClient.prototype, 'send')
    const apiSendSpy = mockPost()

    const response = await stats(
      createStatsEvent({ chatId: '123', accessToken: 'invalid' }),
    )

    expect(response.statusCode).toBe(401)
    expect(dynamoSendSpy).not.toHaveBeenCalled()
    expect(apiSendSpy).toHaveBeenCalledTimes(1)
    const postInput = apiSendSpy.mock.calls[0][0].input as { Data: unknown }
    expect(JSON.parse(String(postInput.Data))).toEqual({
      error: expect.stringContaining('invalid or expired'),
    })
  })

  test('stats keeps subscription when initial snapshot fetch fails', async () => {
    const { stats } = loadHandlers()
    const dynamoSendSpy = spyOn(
      DynamoDBDocumentClient.prototype,
      'send',
    ).mockImplementation((command) => {
      const input = command.input as Record<string, unknown>

      if (input.TableName === connectionsTableName) {
        return Promise.resolve({})
      }

      if (input.TableName === 'chat-events') {
        return Promise.reject(new Error('chat events unavailable'))
      }

      if (input.TableName === 'chat-user-statistics') {
        return Promise.resolve({ Items: [] })
      }

      return Promise.reject(new Error(`unexpected table ${input.TableName}`))
    })
    const apiSendSpy = mockPost()

    const response = await stats(createStatsEvent({ chatId: '123' }))

    expect(response.statusCode).toBe(200)
    // Chart counts may be cached. A snapshot failure must never delete the subscription.
    const writes = dynamoSendSpy.mock.calls
      .map(([command]) => command.input)
      .filter(
        (input) =>
          'TableName' in input && input.TableName === connectionsTableName,
      )
    expect(writes).toEqual([
      expect.objectContaining({
        Key: { connectionId: 'connection-1' },
        UpdateExpression: 'SET chatId = :chatId, #ttl = :ttl',
      }),
    ])
    expect(apiSendSpy).not.toHaveBeenCalled()
  })
})
