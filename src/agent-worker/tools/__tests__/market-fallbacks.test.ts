import { mock, spyOn } from 'bun:test'

import * as redis from '../../../common/upstash/client'
import { createMessage } from '../../agent/__tests__/agent-loop-fixtures'
import { marketChart } from '../../services/market-chart'
import { getMarketHistory } from '../../services/market-history'
import { runWithToolContext } from '../context'
import { marketQuoteTool } from '../market-quote.tool'

const now = Date.UTC(2026, 11, 19, 18)
const quote = async (symbol: string, kind = 'market', currency?: string) =>
  JSON.parse(
    await runWithToolContext(createMessage(), undefined, () =>
      marketQuoteTool.execute({ symbol, kind, currency }),
    ),
  )

const fail = (status = 503) => new Response(null, { status })
const listing = (fields = {}) =>
  Response.json({
    FormattedQuoteResult: {
      FormattedQuote: [
        {
          symbol: 'TSLA',
          issue_id: '123',
          type: 'STOCK',
          currencyCode: 'USD',
          name: 'Tesla',
          last: '1,001.33',
          last_time: '2026-12-18',
          ...fields,
        },
      ],
    },
  })
const bars = (symbol = '123') =>
  Response.json({
    barData: {
      symbol,
      priceBars: [
        {
          tradeTime: '20261218000000',
          close: '1001.33',
          open: '999.5',
          volume: 31,
        },
        { tradeTime: '20261216000000', close: '700' },
        { tradeTime: '20261217000000', close: '800' },
        { tradeTime: '20261220000000', close: '1111' },
      ],
    },
  })
const rates = () =>
  Response.json([
    ...['18', '17', '19', '20'].map((d, i) => ({
      base: 'EUR',
      quote: 'PLN',
      date: '2026-12-' + d,
      rate: 4 + i / 10,
    })),
    { date: '2026-12-19', base: 'PLN', quote: 'EUR', rate: 0.25 },
  ])

describe('market feed failover', () => {
  beforeEach(() => {
    spyOn(Date, 'now').mockReturnValue(now)
  })
  afterEach(() => mock.restore())

  test('a 429 pauses Yahoo quotes, search and history on other workers for five minutes', async () => {
    const set = mock().mockResolvedValue('OK')
    const get = mock().mockResolvedValue(null)
    spyOn(redis, 'getRedisClient').mockReturnValue({
      get,
      set,
    } as unknown as ReturnType<typeof redis.getRedisClient>)
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail(429))
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(bars())
      .mockResolvedValueOnce(rates())
      .mockResolvedValueOnce(Response.json({ quotes: [] }))
    expect(await quote('TSLA')).toMatchObject({
      source: 'CNBC',
      asOf: '2026-12-18',
      price: 1001.33,
    })
    expect(set).toHaveBeenCalledWith('market:yahoo:retry-after', now + 300000, {
      ex: 300,
    })
    get.mockResolvedValue(set.mock.calls[0][1])
    await expect(quote('Tesla', 'search')).rejects.toThrow('paused')
    const stock = await getMarketHistory({ symbol: 'TSLA', sessions: 2 })
    expect(stock.source).toBe('CNBC')
    expect(stock.bars).toMatchObject([
      { time: '2026-12-17', close: 800 },
      { time: '2026-12-18', open: 999.5, close: 1001.33, volume: 31 },
    ])
    const fx = await getMarketHistory({ symbol: 'EURPLN=X', days: 3 })
    expect(fx.source).toBe('Frankfurter')
    const svg = marketChart([stock, fx], true)
    expect(svg).toContain('CNBC / Frankfurter')
    expect(svg).toContain('2 bars')
    expect(svg).not.toContain('Last bar may be partial')
    spyOn(Date, 'now').mockReturnValue(now + 300000)
    expect(await quote('Tesla', 'search')).toEqual({ matches: [] })
    expect(
      request.mock.calls.map(([url]) => new URL(String(url)).host),
    ).toEqual([
      'query1.finance.yahoo.com',
      'quote.cnbc.com',
      'quote.cnbc.com',
      'ts-api.cnbc.com',
      'api.frankfurter.dev',
      'query1.finance.yahoo.com',
    ])
  })

  test('a Redis failure does not interrupt the primary, and a network error does not pause it', async () => {
    const get = mock().mockRejectedValue(new Error('redis unavailable'))
    const set = mock()
    spyOn(redis, 'getRedisClient').mockReturnValue({
      get,
      set,
    } as unknown as ReturnType<typeof redis.getRedisClient>)
    spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(listing({ symbol: '.SPX', type: 'INDEX' }))
      .mockResolvedValueOnce(Response.json({ quotes: [] }))
    const index = await quote('^GSPC')
    expect(index).toMatchObject({
      source: 'CNBC',
      symbol: '^GSPC',
      type: 'INDEX',
    })
    expect(index).not.toHaveProperty('currency')
    expect(await quote('Tesla', 'search')).toEqual({ matches: [] })
    expect(set).not.toHaveBeenCalled()
  })

  test('retains the ETF type and converts a US quote using a dated reference', async () => {
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(
        listing({
          symbol: 'SPY',
          subType: 'Exchange Traded Fund',
          last: '100',
        }),
      )
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(
        Response.json([
          { base: 'USD', quote: 'PLN', date: '2026-12-18', rate: 4 },
        ]),
      )
    expect(await quote('SPY', 'market', 'PLN')).toMatchObject({
      type: 'ETF',
      source: 'CNBC',
      converted: {
        price: 400,
        fx: {
          source: 'Frankfurter',
          asOf: '2026-12-18',
          type: 'DAILY_REFERENCE',
        },
      },
    })
    expect(request).toHaveBeenCalledTimes(4)
  })

  test('does not retry unavailable Yahoo legs or accept reversed or future rates', async () => {
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(rates())
    expect(await quote('EUR', 'fx', 'PLN')).toMatchObject({
      source: 'Frankfurter',
      asOf: '2026-12-19',
      price: 4.2,
    })
    expect(request).toHaveBeenCalledTimes(2)
  })

  test.each([
    { symbol: 'NVDA' },
    { currencyCode: 'CAD' },
    { last_time: '2026-12-01' },
    { last_time: '2031-12-01' },
    { last: 'N/A' },
  ])('rejects invalid CNBC metadata %j', async (row) => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(listing(row))
    await expect(quote('TSLA')).rejects.toThrow('CNBC')
  })

  test('verifies the issue ID before rendering a price series', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(listing())
      .mockResolvedValueOnce(bars('456'))
    await expect(getMarketHistory({ symbol: 'TSLA' })).rejects.toThrow(
      'Mismatched CNBC history',
    )
  })

  test('never substitutes the US ticker for a foreign listing or daily prices for hourly data', async () => {
    const request = spyOn(globalThis, 'fetch').mockResolvedValue(fail())
    await expect(quote('NVDA.TO')).rejects.toThrow('No CNBC fallback')
    await expect(
      getMarketHistory({ symbol: 'TSLA', interval: '1h' }),
    ).rejects.toThrow('Yahoo')
    expect(request).toHaveBeenCalledTimes(2)
  })

  test('falls back to fresh USD data after both USDT feeds fail', async () => {
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(
        Response.json({
          cardano: {
            usd: 0.1326,
            last_updated_at: now / 1000,
            usd_24h_change: 1.55,
          },
        }),
      )
    expect(await quote('ADA', 'crypto')).toMatchObject({
      source: 'CoinGecko',
      symbol: 'ADA-USD',
      currency: 'USD',
      price: 0.1326,
      change24hPercent: 1.55,
    })
    expect(
      new URL(String(request.mock.calls[2][0])).searchParams.get('ids'),
    ).toBe('cardano')
  })

  test('rejects old CoinGecko prices and ambiguous ticker matches', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(
        Response.json({
          cardano: { usd: 0.1201, last_updated_at: now / 1000 - 121 },
        }),
      )
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(
        Response.json({
          coins: [
            { id: 'one', symbol: 'ABC' },
            { id: 'two', symbol: 'ABC' },
          ],
        }),
      )
    await expect(quote('ADA', 'crypto', 'USD')).rejects.toThrow('fresh')
    await expect(quote('ABC', 'crypto', 'USD')).rejects.toThrow('unique')
  })

  test('labels CoinGecko UTC snapshots without inventing OHLCV or accepting intraday ticks', async () => {
    const request = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail())
      .mockResolvedValueOnce(
        Response.json({ coins: [{ id: 'solana', symbol: 'SOL' }] }),
      )
      .mockResolvedValueOnce(
        Response.json({
          prices: [
            [Date.UTC(2026, 11, 18), 100],
            [Date.UTC(2026, 11, 19), 110],
            [now, 150],
          ],
        }),
      )
    const history = await getMarketHistory({ symbol: 'SOL-USD', days: 2 })
    expect(history.observation).toContain('00:00 UTC')
    expect(history.bars).toEqual([
      { time: '2026-12-18', close: 100 },
      { time: '2026-12-19', close: 110 },
    ])
    expect(String(request.mock.calls[2][0])).toContain(
      'coins/solana/market_chart/range',
    )
  })
})
