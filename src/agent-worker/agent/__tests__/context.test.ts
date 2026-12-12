import type { Message } from 'grammy/types'

import { buildContextBlock } from '../context'

const BASE_MESSAGE = {
  message_id: 55,
  date: 1_710_000_000,
  text: 'current message',
  chat: { id: 777, type: 'group' },
  from: { id: 123, is_bot: false, first_name: 'Eugene', username: 'eugene' },
} as Message

describe('buildContextBlock', () => {
  test('includes recent history when it is provided', () => {
    const contextBlock = buildContextBlock(
      BASE_MESSAGE,
      'current message',
      false,
      undefined,
      {
        recentHistory: '[10:00:00] User 1: previous message',
      },
    )

    expect(contextBlock).toContain('- Recent chat history:')
    expect(contextBlock).toContain('[10:00:00] User 1: previous message')
  })

  test('identifies the reply photo and selected quote without prescribing a task', () => {
    const contextBlock = buildContextBlock(
      {
        ...BASE_MESSAGE,
        quote: { text: 'photo', position: 6 },
        reply_to_message: {
          message_id: 44,
          caption: 'reply photo',
        },
      } as Message,
      'что на фото?',
      true,
      [
        {
          buffer: Buffer.from('reply-image'),
          mimeType: 'image/jpeg',
          mediaType: 'image',
          fileId: 'reply_photo',
          label: 'Reply message image (message_id=44 | text="reply photo")',
        },
      ],
    )

    expect(contextBlock).toContain(
      'Telegram reply target (message_id=44): "reply photo"',
    )
    expect(contextBlock).toContain('stable 1-based media_id')
    expect(contextBlock).toContain('Quoted fragment from reply target: "photo"')
    expect(contextBlock).not.toContain('unless the user explicitly asks')
    expect(contextBlock).not.toContain('without additional text')
  })

  test('reads the reply target text out of a rich message', () => {
    const contextBlock = buildContextBlock(
      {
        ...BASE_MESSAGE,
        reply_to_message: {
          message_id: 44,
          from: { id: 1, is_bot: true, first_name: 'bot' },
          rich_message: {
            blocks: [{ type: 'paragraph', text: 'Безопасный маршрут: врач' }],
          },
        },
      } as Message,
      'а это точно безопасный маршрут?',
      false,
    )

    expect(contextBlock).toContain(
      'Telegram reply target (message_id=44): "Безопасный маршрут: врач"',
    )
    expect(contextBlock).not.toContain('[media]')
  })
})
