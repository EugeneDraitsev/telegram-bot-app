import { getRequiredEnv } from '../../utils/env.utils'

export const chatConnectionsQuery = (chatId: string) => ({
  TableName: getRequiredEnv('WEBSOCKET_CONNECTIONS_TABLE_NAME'),
  IndexName: getRequiredEnv('WEBSOCKET_CONNECTIONS_CHAT_ID_INDEX_NAME'),
  KeyConditionExpression: 'chatId = :chatId',
  ExpressionAttributeValues: { ':chatId': chatId },
})
