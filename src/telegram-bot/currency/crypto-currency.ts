import type { CurrencyRateSection } from './types'
import { logger, round } from '@tg-bot/common'

interface OkxTicker {
  instId: string
  last: string
  open24h: string
  ts: string
}

interface PoloniexCurrency {
  symbol: string
  price: string
  time: number
  dailyChange: string
}

/** The digest has a fixed selection. The agent can request any spot pair. */
const fractionDigits: Record<string, number> = { BTC: 2, ETH: 2, ADA: 4 }
export const CRYPTO_SYMBOLS = Object.keys(fractionDigits)

interface CryptoQuote {
  readonly symbol: string
  readonly price: number
  readonly changePercent: number
  readonly timestamp: number
}

const isFresh = ({ price, timestamp }: CryptoQuote) => {
  const age = Date.now() - timestamp
  return Number.isFinite(price) && price > 0 && age >= -5_000 && age <= 120_000
}

/* Helpers */
const formatCurrency = (value: number, fractionDigits = 2) =>
  value
    .toLocaleString('en', {
      maximumFractionDigits: fractionDigits,
    })
    .replaceAll(',', ' ')

const formatPercent = (value: number) =>
  `${value >= 0 ? '+' : ''}${round(value, 2)}%`

async function fetchMarket(url: string, timeoutMs = 3_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`Market data HTTP ${response.status}`)
  return response.json()
}

async function getOkxQuotes(symbols: string[], timeoutMs: number) {
  const endpoint =
    symbols.length === 1
      ? `ticker?instId=${encodeURIComponent(symbols[0])}-USDT`
      : 'tickers?instType=SPOT'
  const { data, code }: { data: OkxTicker[]; code: string } = await fetchMarket(
    `https://www.okx.com/api/v5/market/${endpoint}`,
    timeoutMs,
  )
  if (code !== '0') throw new Error(`OKX error ${code}`)

  return symbols
    .flatMap((symbol) => {
      const row = data.find((x) => x.instId === `${symbol}-USDT`)
      if (!row) return []
      const price = Number(row.last)
      return {
        symbol,
        price,
        changePercent: (price / Number(row.open24h) - 1) * 100,
        timestamp: Number(row.ts),
      }
    })
    .filter(isFresh)
}

async function getPoloniexQuotes(symbols: string[], timeoutMs: number) {
  const data: PoloniexCurrency[] = await fetchMarket(
    'https://api.poloniex.com/markets/price',
    timeoutMs,
  )
  return symbols
    .flatMap((symbol) => {
      const row = data.find((x) => x.symbol === `${symbol}_USDT`)
      if (!row) return []
      return {
        symbol,
        price: Number(row.price),
        changePercent: Number(row.dailyChange) * 100,
        timestamp: Number(row.time),
      }
    })
    .filter(isFresh)
}

export async function getCryptoQuotes(
  symbols = CRYPTO_SYMBOLS,
  timeoutMs = 15_000,
) {
  try {
    const quotes = await getOkxQuotes(symbols, timeoutMs)
    if (quotes.length) return { provider: 'OKX', quotes }
  } catch (error) {
    logger.warn({ error }, 'OKX error')
  }
  const quotes = await getPoloniexQuotes(symbols, timeoutMs)
  if (!quotes.length) throw new Error('No fresh spot quotes available')
  return { provider: 'Poloniex', quotes }
}

// Pin the digest coins. Only resolve other tickers when the symbol identifies
// exactly one result, since CoinGecko can list unrelated tokens under one code.
const coinIds = new Map([
  ['BTC', 'bitcoin'],
  ['ETH', 'ethereum'],
  ['ADA', 'cardano'],
])
const gecko = 'https://api.coingecko.com/api/v3'

async function coinId(symbol: string) {
  const known = coinIds.get(symbol)
  if (known) return known
  const { coins }: { coins: { id: string; symbol: string }[] } =
    await fetchMarket(`${gecko}/search?query=${encodeURIComponent(symbol)}`)
  const matches = coins.filter((coin) => coin.symbol.toUpperCase() === symbol)
  if (matches.length !== 1 || !/^[a-z0-9_-]+$/.test(matches[0].id))
    throw new Error(`No unique CoinGecko match for ${symbol}`)
  return matches[0].id
}

export async function getCoinGeckoQuotes(symbols: string[]) {
  const ids = await Promise.all(symbols.map(coinId))
  const data: Record<
    string,
    { usd: number; last_updated_at: number; usd_24h_change?: number }
  > = await fetchMarket(
    `${gecko}/simple/price?ids=${ids.join(',')}&vs_currencies=usd&include_last_updated_at=true&include_24hr_change=true`,
  )
  const quotes = symbols
    .map((symbol, i) => {
      const row = data[ids[i]]
      return {
        symbol,
        price: row?.usd,
        timestamp: row?.last_updated_at * 1000,
        changePercent: row?.usd_24h_change ?? NaN,
      }
    })
    .filter(isFresh)
  if (!quotes.length) throw new Error('No fresh CoinGecko USD quotes available')
  return { provider: 'CoinGecko', quotes }
}

export async function getCoinGeckoHistory(
  symbol: string,
  from: number,
  to: number,
) {
  const id = await coinId(symbol)
  const { prices }: { prices: [number, number][] } = await fetchMarket(
    `${gecko}/coins/${id}/market_chart/range?vs_currency=usd&from=${Math.floor(from / 1000)}&to=${Math.floor(to / 1000)}&interval=daily`,
  )
  // These are UTC snapshots, not exchange OHLC candles.
  return prices.flatMap(([ms, close]) =>
    Number.isFinite(ms) &&
    ms % 86_400_000 === 0 &&
    ms <= Date.now() &&
    Number.isFinite(close) &&
    close > 0
      ? [{ time: new Date(ms).toISOString().slice(0, 10), close }]
      : [],
  )
}

export async function getDigestQuotes() {
  const spot = await getCryptoQuotes(CRYPTO_SYMBOLS, 5_000).catch(
    () => undefined,
  )
  if (!spot) return getCoinGeckoQuotes(CRYPTO_SYMBOLS)
  if (spot.provider === 'OKX' || spot.quotes.length === CRYPTO_SYMBOLS.length)
    return spot
  // A thinly traded Poloniex pair may be stale. Switch the whole section
  // only if all three USD prices are fresh, keeping one source and unit.
  const usd = await getCoinGeckoQuotes(CRYPTO_SYMBOLS).catch(() => undefined)
  return usd?.quotes.length === CRYPTO_SYMBOLS.length ? usd : spot
}

export const getCryptoCurrencySection =
  async (): Promise<CurrencyRateSection> => {
    const { provider, quotes } = await getDigestQuotes()

    return {
      title: 'Крипта',
      provider,
      columns: ['Монета', 'Цена / 24ч'],
      rows: quotes.map(({ symbol, price, changePercent }) => ({
        label: symbol,
        value: `$${formatCurrency(price, fractionDigits[symbol])}${Number.isFinite(changePercent) ? ` (${formatPercent(changePercent)})` : ''}`,
      })),
    }
  }
