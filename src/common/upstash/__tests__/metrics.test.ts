import { mock, spyOn } from 'bun:test'

import type { Redis } from '@upstash/redis'

const mockZadd = mock()
const mockZcount = mock()
const mockZrange = mock()
const mockZremrangebyscore = mock()

const {
  buildMetricsReport,
  clearMetricsMaintenanceCache,
  formatMetricsReport,
  getMetrics,
  getMetricsReport,
  recordMetric,
  recordReplySkip,
  setMetricsRedisClientForTests,
  timedCall,
} = require('../metrics') as typeof import('../metrics')

function mockRedisClient(): Redis {
  return {
    zadd: mockZadd,
    zcount: mockZcount,
    zrange: mockZrange,
    zremrangebyscore: mockZremrangebyscore,
  } as unknown as Redis
}

beforeEach(() => {
  clearMetricsMaintenanceCache()
  mockZadd.mockReset()
  mockZcount.mockReset().mockResolvedValue(0)
  mockZrange.mockReset()
  mockZremrangebyscore.mockReset().mockResolvedValue(0)
  setMetricsRedisClientForTests(mockRedisClient())
})

afterEach(() => {
  setMetricsRedisClientForTests(undefined)
})

describe('reply filter', () => {
  test('keeps simultaneous skips distinct and trims each reason separately', async () => {
    const now = spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    try {
      await Promise.all([
        recordReplySkip('sticker'),
        recordReplySkip('sticker'),
        recordReplySkip('emoji'),
      ])
    } finally {
      now.mockRestore()
    }
    const [[key, first], [, second], [otherKey]] = mockZadd.mock.calls
    expect(key).toEndWith(':skip:sticker')
    expect(otherKey).toEndWith(':skip:emoji')
    expect(first.score).toBe(second.score)
    expect(first.member).not.toBe(second.member)
    expect(mockZremrangebyscore).toHaveBeenCalledTimes(2)
  })

  test('counts the same time range without changing AI volume, health or latency', async () => {
    mockZcount.mockImplementation(async (key: string) =>
      key.endsWith(':no_invitation') ? 329 : key.endsWith(':sticker') ? 13 : 0,
    )
    mockZrange.mockResolvedValue([
      {
        type: 'model_call',
        source: 'agentic',
        name: 'reply_gate',
        chatId: 1,
        timestamp: Date.now(),
        durationMs: 120,
        success: false,
      },
    ])
    const report = await getMetricsReport(35)
    expect(mockZcount).toHaveBeenCalledTimes(5)
    for (const [, from, to] of mockZcount.mock.calls) {
      expect([from, to]).toEqual([report.fromMs, report.toMs])
    }
    expect(report.replyFilter).toEqual({
      skipped: 342,
      breakdown: 'Not addressed to bot 329 · Stickers 13',
    })
    expect(report.totalOperations).toBe(1)
    expect(report.successRate).toBe(0)
    expect(report.medianMs).toBe(120)
    expect(report.timeline.at(-1)?.count).toBe(1)
    expect(formatMetricsReport(report)).toContain('342 skipped before AI')
  })

  test('reports skips during quiet hours without claiming 0% health', async () => {
    mockZrange.mockResolvedValue([])
    mockZcount.mockResolvedValueOnce(12)
    const text = formatMetricsReport(await getMetricsReport(1))
    expect(text).toContain('12 skipped before AI')
    expect(text).toContain('0 AI operations')
    expect(text).not.toContain('healthy')
    expect(formatMetricsReport(await getMetricsReport(1))).toContain(
      'No v2 metrics',
    )
  })

  test('skip failures do not interrupt the worker or hide existing AI metrics', async () => {
    mockZadd.mockRejectedValue(new Error('redis down'))
    await recordReplySkip('no_invitation')
    mockZcount.mockRejectedValue(new Error('redis down'))
    mockZrange.mockResolvedValue([
      {
        type: 'model_call',
        source: 'agentic',
        name: 'routing',
        chatId: 1,
        timestamp: Date.now(),
        durationMs: 10,
        success: true,
      },
    ])
    const report = await getMetricsReport()
    expect(report.replyFilter).toBeUndefined()
    expect(report.modelCalls).toBe(1)
  })
})

describe('recordMetric', () => {
  test('writes every metric but trims only once per maintenance window', async () => {
    const dateNowSpy = spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    mockZadd.mockResolvedValue(1)

    const entry = {
      type: 'model_call',
      source: 'agentic',
      name: 'reply_gate',
      chatId: 123,
      durationMs: 250,
      success: true,
      timestamp: 1_800_000_000_000,
    } as const

    await recordMetric(entry)
    await recordMetric(entry)
    dateNowSpy.mockRestore()

    expect(mockZadd).toHaveBeenCalledTimes(2)
    expect(mockZremrangebyscore).toHaveBeenCalledTimes(1)
  })

  test('keeps Redis errors non-fatal', async () => {
    mockZadd.mockRejectedValue(new Error('redis down'))

    await recordMetric({
      type: 'tool_call',
      source: 'agentic',
      name: 'web_search',
      chatId: 123,
      durationMs: 500,
      success: false,
      timestamp: Date.now(),
    })
  })
})

describe('timedCall', () => {
  test('returns successful result', async () => {
    const result = await timedCall(
      { type: 'model_call', source: 'command', name: '/q', chatId: 1 },
      async () => 'hello',
    )

    expect(result).toBe('hello')
  })

  test('returns classified result failures without throwing', async () => {
    const result = await timedCall(
      {
        type: 'model_call',
        source: 'command',
        name: '/q',
        chatId: 1,
        classifyResult: (value) =>
          value === 'Something went wrong' ? 'error' : 'success',
      },
      async () => 'Something went wrong',
    )

    expect(result).toBe('Something went wrong')
  })

  test('re-throws timeout errors', async () => {
    await expect(
      timedCall(
        { type: 'model_call', source: 'command', name: '/q', chatId: 1 },
        async () => {
          const error = new Error('request timed out')
          error.name = 'TimeoutError'
          throw error
        },
      ),
    ).rejects.toThrow('request timed out')
  })
})

describe('getMetrics', () => {
  test('parses string entries and backfills status', async () => {
    mockZrange.mockResolvedValue([
      JSON.stringify({
        type: 'model_call',
        source: 'agentic',
        name: 'routing',
        chatId: 1,
        durationMs: 2000,
        success: true,
        timestamp: Date.now(),
      }),
    ])

    const entries = await getMetrics(0)

    expect(entries).toHaveLength(1)
    expect(entries[0].name).toBe('routing')
    expect(entries[0].status).toBe('success')
    expect(mockZremrangebyscore).toHaveBeenCalledTimes(1)
  })

  test('handles auto-deserialized objects from Upstash', async () => {
    mockZrange.mockResolvedValue([
      {
        type: 'tool_call',
        source: 'agentic',
        name: 'web_search',
        chatId: 1,
        durationMs: 3000,
        success: false,
        status: 'timeout',
        timestamp: Date.now(),
      },
    ])

    const entries = await getMetrics(0)

    expect(entries).toHaveLength(1)
    expect(entries[0].name).toBe('web_search')
    expect(entries[0].status).toBe('timeout')
  })

  test('filters out invalid entries', async () => {
    mockZrange.mockResolvedValue([
      'invalid json{',
      null,
      { name: 'no_duration' },
    ])

    expect(await getMetrics(0)).toHaveLength(0)
  })

  test('returns empty array on Redis errors', async () => {
    mockZrange.mockRejectedValue(new Error('redis down'))
    expect(await getMetrics(0)).toEqual([])
  })
})

describe('buildMetricsReport', () => {
  test('separates models, tools, and command attribution', () => {
    const now = Date.now()
    const report = buildMetricsReport(
      [
        {
          type: 'model_call',
          source: 'command',
          command: 'e',
          name: 'image_generation',
          model: 'openai/gpt-image-2.6-flare',
          chatId: 1,
          durationMs: 9000,
          success: true,
          status: 'success',
          timestamp: now,
        },
        {
          type: 'tool_call',
          source: 'command',
          command: 'e',
          name: 'generate_or_edit_image',
          model: 'this-must-not-appear-as-a-model',
          chatId: 1,
          durationMs: 9100,
          success: true,
          status: 'success',
          timestamp: now,
        },
      ],
      24,
      now,
    )

    expect(report.modelCalls).toBe(1)
    expect(report.toolCalls).toBe(1)
    expect(report.commandCalls).toBe(2)
    expect(report.commands[0]?.label).toBe('/e')
    expect(report.models.map(({ label }) => label)).toEqual([
      'openai/gpt-image-2.6-flare',
    ])
  })
})

describe('no Redis client', () => {
  beforeEach(() => {
    setMetricsRedisClientForTests(null)
  })

  test('recordMetric silently returns', async () => {
    await recordMetric({
      type: 'model_call',
      source: 'agentic',
      name: 'test',
      chatId: 1,
      durationMs: 100,
      success: true,
      timestamp: Date.now(),
    })
  })

  test('getMetrics returns empty array', async () => {
    expect(await getMetrics(0)).toEqual([])
  })
})
