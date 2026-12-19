const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }

async function fetchCnbc(url: string, timeout: number) {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new Error(`CNBC HTTP ${response.status}`)
  return response.json()
}

interface Listing {
  issue_id: string
  symbol: string
  name: string
  exchange: string
  type: string
  subType: string
  last_time: string
  currencyCode: string
  last: string
}

export async function fetchCnbcListing(symbol: string, timeout = 4_000) {
  const data = await fetchCnbc(
    `https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${symbol}&output=json`,
    timeout,
  )
  const row: Listing | undefined =
    data?.FormattedQuoteResult?.FormattedQuote?.[0]
  if (!row || row.symbol !== symbol)
    throw new Error(`Missing CNBC listing for ${symbol}`)
  return row
}

const formatTime = (time: number) =>
  `${new Date(time).toISOString().slice(0, 10).replaceAll('-', '')}000000`

interface PriceBar {
  tradeTime: string
  close: string
  high?: string
  low?: string
  open?: string
  volume?: number
}

export async function fetchCnbcBars(
  symbol: string,
  from: number,
  to: number,
  timeout = 4_000,
) {
  const data = await fetchCnbc(
    `https://ts-api.cnbc.com/harmony/app/bars/${symbol}/1D/${formatTime(from)}/${formatTime(to)}/adjusted/EST5EDT.json`,
    timeout,
  )
  const {
    symbol: issueId,
    priceBars,
  }: { symbol: string; priceBars: PriceBar[] } = data.barData
  const bars = priceBars.flatMap(
    ({ tradeTime, close, high, low, open, volume }) => {
      if (
        !/^\d{14}$/.test(tradeTime) ||
        !Number.isFinite(Number(close)) ||
        !close?.trim()
      )
        return []
      const time = `${tradeTime.slice(0, 4)}-${tradeTime.slice(4, 6)}-${tradeTime.slice(6, 8)}`
      if (
        !Number.isFinite(Date.parse(time)) ||
        new Date(time).toISOString().slice(0, 10) !== time
      )
        return []
      return [
        {
          time,
          close: Number(close),
          high: high ? Number(high) : undefined,
          low: low ? Number(low) : undefined,
          open: open ? Number(open) : undefined,
          volume,
        },
      ]
    },
  )
  return { issueId, bars }
}
