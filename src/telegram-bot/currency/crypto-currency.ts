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
  /** Last traded price in USDT. */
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

async function fetchMarket(url: string, timeoutMs: number) {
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

export const getCryptoCurrencySection =
  async (): Promise<CurrencyRateSection> => {
    const { provider, quotes } = await getCryptoQuotes()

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
