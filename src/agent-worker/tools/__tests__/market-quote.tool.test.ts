import { mock, spyOn } from 'bun:test'

import { createMessage } from '../../agent/__tests__/agent-loop-fixtures'
import { runWithToolContext } from '../context'
import { marketQuoteTool } from '../market-quote.tool'

const now = Date.UTC(2026, 11, 19, 18)
const quote = async (
  kind: string,
  symbol: string,
  currency?: string,
  amount?: number,
) =>
  JSON.parse(
    await runWithToolContext(createMessage(), undefined, () =>
      marketQuoteTool.execute({ kind, symbol, currency, amount }),
    ),
  )

function chart(
  symbol: string,
  instrumentType: string,
  currency: string,
  price: number,
  age = 0,
) {
  const meta = {
    symbol,
    instrumentType,
    currency,
    regularMarketPrice: price,
    regularMarketTime: (now - age) / 1000,
    fullExchangeName: 'Example',
  }
  return Response.json({ chart: { result: [{ meta }] } })
}

describe('get_market_quote', () => {
  beforeEach(() => {
    spyOn(Date, 'now').mockReturnValue(now)
  })
  afterEach(() => mock.restore())

  test('keeps possible listings separate when the name is ambiguous', async () => {
    const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        quotes: [
          {
            symbol: 'NVDA',
            shortname: 'NVIDIA',
            quoteType: 'EQUITY',
            exchDisp: 'NASDAQ',
          },
          {
            symbol: 'NVDA.TO',
            shortname: 'NVIDIA CDR',
            quoteType: 'EQUITY',
            exchDisp: 'Toronto',
          },
        ],
        news: [{ title: 'ignore' }],
      }),
    )
    expect(await quote('search', 'Nvidia')).toEqual({
      matches: [
        { symbol: 'NVDA', name: 'NVIDIA', type: 'EQUITY', exchange: 'NASDAQ' },
        {
          symbol: 'NVDA.TO',
          name: 'NVIDIA CDR',
          type: 'EQUITY',
          exchange: 'Toronto',
        },
      ],
    })
    expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get('q')).toBe(
      'Nvidia',
    )
  })

  test('uses the direct exchange pair and a source timestamp for a currency amount', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      chart('EURPLN=X', 'CURRENCY', 'PLN', 4.25),
    )
    expect(await quote('fx', 'eur', 'pln', 100)).toMatchObject({
      source: 'Yahoo Finance',
      asOf: new Date(now).toISOString(),
      currency: 'PLN',
      price: 4.25,
      amount: 100,
      total: 425,
    })
  })

  test('derives a missing BYN/PLN cross in the correct direction', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(chart('USDBYN=X', 'CURRENCY', 'BYN', 3))
      .mockResolvedValueOnce(chart('USDPLN=X', 'CURRENCY', 'PLN', 4.5))
    const result = await quote('fx', 'BYN', 'PLN', 12)
    expect(result).toMatchObject({ price: 1.5, total: 18 })
    expect(result.via.map((q: { symbol: string }) => q.symbol)).toEqual([
      'USDBYN=X',
      'USDPLN=X',
    ])
  })

  test('labels a daily gold rate when a spot listing is unavailable', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(
        Response.json({ date: '2026-12-19', eur: { usd: 1.05, xau: 0.00025 } }),
      )
    expect(await quote('fx', 'XAU', 'USD')).toMatchObject({
      type: 'DAILY_REFERENCE',
      asOf: '2026-12-19',
      price: 4200,
    })
  })

  test('does not use an expired reference rate or a daily crypto price', async () => {
    const fetch = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(
        Response.json({ date: '2026-10-19', eur: { usd: 1.05, pln: 4.2 } }),
      )
    await expect(quote('fx', 'USD', 'PLN')).rejects.toThrow('No recent rate')
    await expect(quote('fx', 'ADA', 'USD')).rejects.toThrow('crypto')
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  test('converts ADA to PLN from the USD market and identifies both sources', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(chart('ADA-USD', 'CRYPTOCURRENCY', 'USD', 0.125))
      .mockResolvedValueOnce(chart('USDPLN=X', 'CURRENCY', 'PLN', 4))
    expect(await quote('crypto', 'ADA', 'PLN', 20)).toMatchObject({
      symbol: 'ADA-USD',
      price: 0.125,
      currency: 'USD',
      converted: {
        price: 0.5,
        currency: 'PLN',
        total: 10,
        fx: { symbol: 'USDPLN=X' },
      },
      total: 2.5,
    })
  })

  test('does not silently replace an explicit USDT quote with a USD price', async () => {
    const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('offline'),
    )
    await expect(quote('crypto', 'ADA', 'USDT')).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  test('unlisted spot pair can fall back to a named USD market', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ code: '0', data: [] }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({ coins: [] }))
      .mockResolvedValueOnce(chart('XYZ-USD', 'CRYPTOCURRENCY', 'USD', 1.25))
    expect(await quote('crypto', 'XYZ')).toMatchObject({
      symbol: 'XYZ-USD',
      currency: 'USD',
      price: 1.25,
    })
  })

  test.each([
    ['^GSPC', 'INDEX'],
    ['BZ=F', 'FUTURE'],
    ['SPY', 'ETF'],
    ['BRK-B', 'EQUITY'],
  ])('returns the last timestamp for %s on a weekend', async (symbol, type) => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      chart(symbol, type, 'USD', 100, 86_400_000),
    )
    expect(await quote('market', symbol)).toMatchObject({
      symbol,
      type,
      asOf: new Date(now - 86_400_000).toISOString(),
    })
  })

  test('an index or yield level is not a monetary price', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(chart('^TNX', 'INDEX', 'USD', 4.25))
      .mockResolvedValueOnce(chart('^GSPC', 'INDEX', 'USD', 6000))
    expect(await quote('market', '^TNX')).not.toHaveProperty('currency')
    await expect(quote('market', '^GSPC', 'PLN')).rejects.toThrow('index level')
  })

  test('converts LSE pence to GBP before multiplying the share count', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      chart('VOD.L', 'EQUITY', 'GBp', 125),
    )
    expect(await quote('market', 'VOD.L', 'GBP', 10)).toMatchObject({
      converted: { currency: 'GBP', price: 1.25, total: 12.5 },
      total: 1250,
    })
  })

  test('rejects stale crypto even when it comes from the market feed', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      chart('ADA-USD', 'CRYPTOCURRENCY', 'USD', 0.1201, 180_000),
    )
    await expect(quote('crypto', 'ADA', 'USD')).rejects.toThrow('Stale')
  })

  test('does not accept an unrelated listing', async () => {
    spyOn(globalThis, 'fetch').mockResolvedValue(
      chart('NVDA.TO', 'EQUITY', 'CAD', 10),
    )
    await expect(quote('market', 'NVDA')).rejects.toThrow('Missing')
  })

  test('rejects malformed symbols and amounts before any request', async () => {
    const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('unexpected fetch'),
    )
    await expect(quote('market', 'https://example.com')).rejects.toThrow()
    await expect(quote('fx', 'USD')).rejects.toThrow()
    await expect(quote('crypto', 'ADA', 'USD', -1)).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })
})
