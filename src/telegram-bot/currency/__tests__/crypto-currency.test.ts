import { mock, spyOn } from 'bun:test'

import { getCryptoCurrencySection, getCryptoQuotes } from '../crypto-currency'

const now = Date.UTC(2026, 11, 19, 18, 14)
const ada = {
  instId: 'ADA-USDT',
  last: '0.1326',
  open24h: '0.13',
  ts: String(now),
}
const backup = {
  symbol: 'ADA_USDT',
  price: '0.1325',
  dailyChange: '0.01',
  time: now,
}

describe('exchange spot quotes', () => {
  beforeEach(() => {
    spyOn(Date, 'now').mockReturnValue(now)
  })
  afterEach(() => mock.restore())

  test('the digest still gets all pairs in one request and retains ADA precision', async () => {
    const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        code: '0',
        data: [ada, { ...ada, instId: 'ADA-BTC', last: '1' }],
      }),
    )
    const section = await getCryptoCurrencySection()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0][0])).toEndWith('/tickers?instType=SPOT')
    expect(section.provider).toBe('OKX')
    expect(section.rows).toEqual([{ label: 'ADA', value: '$0.1326 (+2%)' }])
  })

  test.each([
    { ...ada, ts: String(now - 121_000) },
    { ...ada, ts: String(now + 60_000) },
    { ...ada, ts: '' },
    { ...ada, last: '0.1201oops' },
    { ...ada, last: '0' },
    { ...ada, instId: 'ETH-USDT' },
  ])('tries Poloniex when the primary ticker is unusable (%j)', async (row) => {
    const fetch = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ code: '0', data: [row] }))
      .mockResolvedValueOnce(Response.json([backup]))
    expect(await getCryptoQuotes(['ADA'])).toEqual({
      provider: 'Poloniex',
      quotes: [
        { symbol: 'ADA', price: 0.1325, changePercent: 1, timestamp: now },
      ],
    })
    expect(String(fetch.mock.calls[1][0])).toBe(
      'https://api.poloniex.com/markets/price',
    )
  })

  test('does not present a stale fallback as a live quote after an OKX outage', async () => {
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json([{ ...backup, time: now - 900_000, ts: now }]),
      )
    await expect(getCryptoQuotes(['ADA'])).rejects.toThrow(
      'No fresh spot quotes',
    )
  })
})
