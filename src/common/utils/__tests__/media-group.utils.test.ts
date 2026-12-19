import { spyOn, vi } from 'bun:test'

import type { Message } from 'grammy/types'
import type { Context } from 'grammy/web'

import * as history from '../../upstash'
import { getMediaGroupMessages } from '../media-group.utils'

function albumMessage(message_id: number, media_group_id = 'album') {
  return { message_id, media_group_id } as NonNullable<
    Message['reply_to_message']
  >
}

function context(message?: Partial<Message>) {
  return { chat: { id: 1 }, message } as Context
}

describe('getMediaGroupMessages', () => {
  const read = spyOn(history, 'getRawHistory')
  beforeEach(() => {
    read.mockReset().mockResolvedValue([])
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())
  afterAll(() => read.mockRestore())

  test.each([context(), context({ message_id: 100 })])(
    'skips history without an album in %o',
    async (ctx) => {
      await expect(getMediaGroupMessages(ctx)).resolves.toEqual([])
      expect(read).not.toHaveBeenCalled()
    },
  )

  test('waits for all siblings, excluding the current message and unrelated albums', async () => {
    const current = albumMessage(10)
    const siblings = [albumMessage(11), albumMessage(12)]
    read.mockResolvedValue([
      current,
      siblings[0],
      albumMessage(13, 'other'),
      siblings[1],
    ])
    const result = getMediaGroupMessages(context(current))
    await vi.advanceTimersByTimeAsync(3999)
    expect(read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toEqual(siblings)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(1)
  })

  test('reads a replied album immediately', async () => {
    const album = [albumMessage(20), albumMessage(21)]
    read.mockResolvedValue([...album, albumMessage(22, 'other')])
    const result = getMediaGroupMessages(
      context({ message_id: 999, reply_to_message: album[0] }),
    )
    expect(read).toHaveBeenCalledTimes(1)
    await expect(result).resolves.toEqual(album)
  })
})
