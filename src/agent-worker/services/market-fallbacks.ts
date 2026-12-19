import {
  fetchCnbcBars,
  fetchCnbcListing,
} from '../../telegram-bot/currency/cnbc'
import { getCoinGeckoHistory } from '../../telegram-bot/currency/crypto-currency'

const indices = new Map([
  ['^GSPC', '.SPX'],
  ['^DJI', '.DJI'],
  ['^IXIC', '.IXIC'],
])

// Never drop a listing suffix or turn a future into a spot price.
function cnbcSymbol(symbol: string) {
  const index = indices.get(symbol)
  if (index) return index
  if (/^[A-Z]{1,5}(-[AB])?$/.test(symbol)) return symbol.replace('-', '.')
  throw new Error(`No CNBC fallback for ${symbol}`)
}

async function listing(symbol: string, ticker = cnbcSymbol(symbol)) {
  const row = await fetchCnbcListing(ticker)
  const index = indices.has(symbol)
  if (row.currencyCode !== 'USD' || row.type !== (index ? 'INDEX' : 'STOCK'))
    throw new Error(`Unexpected CNBC listing for ${symbol}`)
  const type = index
    ? 'INDEX'
    : row.subType === 'Exchange Traded Fund'
      ? 'ETF'
      : 'EQUITY'
  return { row, type }
}

export async function cnbcQuote(symbol: string) {
  const { row, type } = await listing(symbol)
  const price = Number(row.last.replaceAll(',', ''))
  const age = Date.now() - Date.parse(row.last_time)
  if (!(
    age >= -5000 &&
    age <= 7 * 86_400_000 &&
    Number.isFinite(price) &&
    price > 0
  ))
    throw new Error(`No recent CNBC price for ${symbol}`)
  return {
    source: 'CNBC',
    symbol,
    type,
    name: row.name,
    exchange: row.exchange,
    currency: row.currencyCode,
    price,
    asOf: row.last_time,
  }
}

// Both the latest quote and its chart must resolve the ticker the same way.
export const fxPair = (symbol: string) =>
  /^([A-Z]{3})([A-Z]{3})=X$/.exec(symbol)
export const usdCoin = (symbol: string) =>
  /^([A-Z0-9]{1,20})-USD$/.exec(symbol)?.[1]

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

interface Rate {
  date: string
  rate: number
  base: string
  quote: string
}

export async function frankfurter(
  base: string,
  currency: string,
  from: number,
  to: number,
) {
  const first = day(from)
  const last = day(to)
  const params = new URLSearchParams({
    base,
    quotes: currency,
    from: first,
    to: last,
  })
  const res = await fetch(`https://api.frankfurter.dev/v2/rates?${params}`, {
    signal: AbortSignal.timeout(3_000),
  })
  if (!res.ok) throw new Error(`Frankfurter HTTP ${res.status}`)
  const data: Rate[] = await res.json()
  const bars = data
    .filter(
      (row) =>
        row.base === base &&
        row.quote === currency &&
        Number.isFinite(row.rate) &&
        row.rate > 0 &&
        row.date >= first &&
        row.date <= last &&
        Number.isFinite(Date.parse(row.date)) &&
        day(Date.parse(row.date)) === row.date,
    )
    .map((row) => ({ time: row.date, close: row.rate }))
    .sort((a, b) => a.time.localeCompare(b.time))
  if (!bars.length) throw new Error(`No reference rate for ${base}/${currency}`)
  return bars
}

export async function dailyFallback(symbol: string, from: number, to: number) {
  const fx = fxPair(symbol)
  if (fx)
    return {
      source: 'Frankfurter',
      type: 'DAILY_REFERENCE',
      unit: fx[2],
      timeZone: 'UTC',
      bars: await frankfurter(fx[1], fx[2], from, to),
    }
  const crypto = usdCoin(symbol)
  if (crypto)
    return {
      source: 'CoinGecko',
      type: 'CRYPTOCURRENCY',
      unit: 'USD',
      timeZone: 'UTC',
      observation: 'Price at 00:00 UTC',
      bars: await getCoinGeckoHistory(crypto, from, to),
    }
  const ticker = cnbcSymbol(symbol)
  const [{ row, type }, { issueId, bars }] = await Promise.all([
    listing(symbol, ticker),
    fetchCnbcBars(ticker, from, to + 86_400_000),
  ])
  if (!issueId || String(issueId) !== String(row.issue_id))
    throw new Error(`Mismatched CNBC history for ${symbol}`)
  return {
    source: 'CNBC',
    type,
    name: row.name,
    unit: type === 'INDEX' ? 'index' : row.currencyCode,
    timeZone: 'America/New_York',
    bars,
  }
}
