import { mock, spyOn } from 'bun:test'

import { searchYoutube } from '../youtube'

describe('searchYoutube', () => {
  afterEach(() => {
    mock.restore()
  })

  test('skips entries without a video ID', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ items: [{ id: {} }, { id: { videoId: '4' } }] }),
    )
    await expect(searchYoutube('test query')).resolves.toBe(
      'https://youtu.be/4',
    )
  })

  test('keeps ampersands and hashes inside the search query', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({}),
    )

    await searchYoutube('rock & roll #1')

    const url = new URL(String(fetchSpy.mock.calls[0]?.[0]))
    expect(url.searchParams.get('q')).toBe('rock & roll #1')
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  })

  test.each([{}, { items: [] }])(
    'handles an empty search result %o',
    async (result) => {
      spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(result))
      await expect(searchYoutube('test')).resolves.toBe('No videos found')
    },
  )

  test('handles a failed request', async () => {
    spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
    await expect(searchYoutube('test')).resolves.toBe('No videos found')
  })
})
