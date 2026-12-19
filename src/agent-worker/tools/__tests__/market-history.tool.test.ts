import { mock, spyOn } from 'bun:test'

import { createMessage } from '../../agent/__tests__/agent-loop-fixtures'
import { requireToolContext, runWithToolContext } from '../context'
import {
  marketHistoryTool,
  renderMarketChartTool,
} from '../market-history.tool'
import { renderSvgTool } from '../render-svg.tool'

const inRequest = <T>(fn: () => Promise<T>) =>
  runWithToolContext(createMessage(), undefined, fn)
const history = async (args: Record<string, unknown>) =>
  JSON.parse(await marketHistoryTool.execute({ symbol: 'TSLA', ...args }))

function chart(symbol: string, close: (number | null)[], times?: number[]) {
  return Response.json({
    chart: {
      result: [
        {
          meta: {
            symbol,
            currency: 'USD',
            longName: 'A & B',
            instrumentType: 'EQUITY',
            exchangeTimezoneName: 'America/New_York',
          },
          timestamp:
            times ?? close.map((_, i) => Date.UTC(2026, 11, 11 + i, 1) / 1000),
          indicators: {
            quote: [
              {
                close,
                open: close,
                volume: close.map((_, i) =>
                  i === close.length - 1 ? 0 : i * 10,
                ),
              },
            ],
          },
        },
      ],
    },
  })
}

describe('market history and charts', () => {
  beforeEach(() => {
    spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 19, 18))
  })
  afterEach(() => mock.restore())

  test('uses the exchange calendar, retains OHLCV offsets and skips missing prices', () =>
    inRequest(async () => {
      spyOn(globalThis, 'fetch').mockResolvedValue(
        chart('TSLA', [90, 100, null, null, 110, 120]),
      )
      const result = await history({
        from: '2026-12-11',
        to: '2026-12-14',
        ohlcv: true,
      })
      expect(result.rows).toEqual([
        ['2026-12-11', 100, null, null, 100, 10],
        ['2026-12-14', 110, null, null, 110, 40],
      ])
      expect(result.changePercent).toBeCloseTo(10)
    }))

  test('calendar days and trading sessions have different cutoffs', () =>
    inRequest(async () => {
      const prices = [1, 2, null, null, 3, 4, 5, 6, 7]
      spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(chart('TSLA', prices))
        .mockResolvedValueOnce(chart('TSLA', prices))
      expect((await history({ days: 3 })).rows).toEqual([
        ['2026-12-17', 6],
        ['2026-12-18', 7],
      ])
      expect((await history({ sessions: 3 })).rows).toEqual([
        ['2026-12-16', 5],
        ['2026-12-17', 6],
        ['2026-12-18', 7],
      ])
    }))

  test('excludes a trailing zero-volume quote inside the current hourly bar', () =>
    inRequest(async () => {
      const at = Date.now() / 1000
      spyOn(globalThis, 'fetch').mockResolvedValue(
        chart('TSLA', [1, 2, 2.1], [at - 4500, at - 900, at - 1]),
      )
      const result = await history({ days: 1, interval: '1h' })
      expect(result.count).toBe(2)
      expect(result.latestBarMayBePartial).toBe(true)
      expect(result.rows[1]).toEqual(['2026-12-19T17:45Z', 2])
    }))

  test('plots both tickers relative to their first shared date and isolates request state', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(chart('TSLA', [50, 100, null, 120]))
      .mockResolvedValueOnce(chart('SPY', [null, 200, 195, 180]))
    const render = spyOn(renderSvgTool, 'execute').mockResolvedValue({
      result: 'ok',
      responses: [],
    })
    await inRequest(async () => {
      const first = await history({ days: 10 })
      const second = await history({ symbol: 'SPY', days: 10 })
      await renderMarketChartTool.execute({
        seriesIds: [first.seriesId, second.seriesId],
        caption: 'Compare',
      })
      const args = render.mock.calls[0][0]
      expect(args.caption).toBe('Compare')
      expect(args.svg).toContain('TSLA  +20.00%')
      expect(args.svg).toContain('SPY  -10.00%')
      expect(args.svg).toContain('2 bars')
      expect(args.svg).not.toContain('2026-12-10')
    })
    await expect(
      inRequest(() => renderMarketChartTool.execute({ seriesIds: [1] })),
    ).rejects.toThrow('Load this series')
  })

  test('keeps unsampled history for the chart while bounding model input', () =>
    inRequest(async () => {
      const prices = Array.from({ length: 300 }, (_, i) =>
        i === 17 ? 999 : i + 1,
      )
      const times = prices.map((_, i) => Date.UTC(2026, 0, i + 1, 19) / 1000)
      spyOn(globalThis, 'fetch').mockResolvedValue(chart('TSLA', prices, times))
      const result = await history({ days: 365 })
      expect(result.sampled).toBe(true)
      expect(result.rows).toHaveLength(120)
      expect(result.maxClose).toBe(999)
      expect(requireToolContext().marketSeries?.[0].bars).toHaveLength(300)
      const render = spyOn(renderSvgTool, 'execute').mockResolvedValue({
        result: 'ok',
        responses: [],
      })
      await renderMarketChartTool.execute({ seriesIds: [result.seriesId] })
      expect(render.mock.calls[0][0].svg).toContain('A &amp; B')
      expect(render.mock.calls[0][0].svg).toContain('300 bars')
    }))

  test('rejects invalid date ranges before making a request', () =>
    inRequest(async () => {
      const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(
        new Error('unexpected fetch'),
      )
      for (const args of [
        { from: '2026-02-31' },
        { days: -1 },
        { days: 4, sessions: 2 },
        { sessions: 4, interval: '1h' },
        { symbol: '../../path' },
      ]) {
        await expect(history(args)).rejects.toThrow()
      }
      expect(fetch).not.toHaveBeenCalled()
    }))

  test('does not fabricate missing prices or a second point for an empty session', () =>
    inRequest(async () => {
      spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(chart('TSLA', [null]))
        .mockResolvedValueOnce(chart('TSLA', [12]))
      await expect(history({ days: 10 })).rejects.toThrow('No prices')
      const result = await history({ sessions: 10 })
      expect(result.requestedSessions).toBe(10)
      await expect(
        renderMarketChartTool.execute({ seriesIds: [result.seriesId] }),
      ).rejects.toThrow('at least two')
    }))
})
