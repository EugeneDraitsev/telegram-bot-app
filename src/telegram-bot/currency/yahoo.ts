const host = 'https://query1.finance.yahoo.com'
const timeout = 4_000

async function fetchYahoo(path: string) {
  const response = await fetch(host + path, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new Error(`Yahoo Finance HTTP ${response.status}`)
  return response.json()
}

interface Match {
  symbol: string
  shortname?: string
  longname?: string
  quoteType: string
  exchDisp?: string
}

export async function searchYahoo(name: string) {
  const query = new URLSearchParams({
    q: name,
    quotesCount: '6',
    newsCount: '0',
  })
  const { quotes }: { quotes: Match[] } = await fetchYahoo(
    `/v1/finance/search?${query}`,
  )
  return quotes
    .filter((item) => item.symbol && item.quoteType)
    .slice(0, 6)
    .map((item) => ({
      symbol: item.symbol,
      name: item.longname ?? item.shortname,
      type: item.quoteType,
      exchange: item.exchDisp,
    }))
}

interface MarketData {
  symbol: string
  shortName?: string
  longName?: string
  fullExchangeName?: string
  instrumentType: string
  currency: string
  regularMarketPrice: number
  regularMarketTime: number
  chartPreviousClose?: number
}

export async function getYahooQuote(symbol: string) {
  const data = await fetchYahoo(
    `/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`,
  )
  const meta: MarketData | undefined = data?.chart?.result?.[0]?.meta
  if (
    !meta ||
    meta.symbol?.toUpperCase() !== symbol.toUpperCase() ||
    !meta.currency ||
    !Number.isFinite(meta.regularMarketPrice) ||
    !Number.isFinite(meta.regularMarketTime)
  ) {
    throw new Error(`Missing Yahoo Finance quote for ${symbol}`)
  }

  // Closed exchanges retain their last trade across weekends and holidays.
  const timestamp = meta.regularMarketTime * 1000
  const age = Date.now() - timestamp
  const maxAge =
    meta.instrumentType === 'CRYPTOCURRENCY' ? 120_000 : 7 * 86_400_000
  if (age < -5_000 || age > maxAge) throw new Error(`Stale quote for ${symbol}`)
  return {
    source: 'Yahoo Finance',
    symbol: meta.symbol,
    type: meta.instrumentType,
    name: meta.longName ?? meta.shortName,
    exchange: meta.fullExchangeName,
    currency: meta.currency,
    price: meta.regularMarketPrice,
    asOf: new Date(timestamp).toISOString(),
    previousClose: meta.chartPreviousClose,
  }
}
