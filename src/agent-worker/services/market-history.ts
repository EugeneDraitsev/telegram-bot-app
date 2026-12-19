import {
  fetchYahooChart,
  YahooUnavailable,
} from '../../telegram-bot/currency/yahoo'
import { dailyFallback } from './market-fallbacks'

export const intervals = ['1d', '1h', '15m', '5m', '1m']
const dayMs = 86_400_000

function dateMs(value: unknown) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  if (
    !Number.isFinite(ms) ||
    new Date(ms).toISOString().slice(0, 10) !== value
  ) {
    throw new Error('Use an actual calendar date in YYYY-MM-DD format')
  }
  return ms
}

interface MarketBar {
  time: string
  close: number
  open?: number | null
  high?: number | null
  low?: number | null
  volume?: number | null
}

interface Feed {
  source: string
  name?: string
  type: string
  unit: string
  timeZone: string
  observation?: string
  bars: MarketBar[]
}

async function historyFeed(
  symbol: string,
  interval: string,
  start: number,
  end: number,
  now: number,
): Promise<Feed> {
  const from = start - 2 * dayMs
  const to = Math.min(now, end + 2 * dayMs)
  const chart = await fetchYahooChart(symbol, {
    period1: String(Math.floor(from / 1000)),
    period2: String(Math.floor(to / 1000)),
    interval,
  }).catch((error: unknown) => {
    if (interval !== '1d' || !(error instanceof YahooUnavailable)) throw error
    return dailyFallback(symbol, from, to)
  })
  if ('bars' in chart) return chart
  const { meta, timestamp = [], indicators } = chart
  const quote = indicators?.quote?.[0]
  if (!quote?.close || !meta.exchangeTimezoneName)
    throw new Error(`No history for ${symbol}`)
  const localDay = new Intl.DateTimeFormat('sv-SE', {
    timeZone: meta.exchangeTimezoneName,
  })

  const bars: MarketBar[] = []
  const intervalSeconds =
    interval === '1h' ? 3600 : Number.parseInt(interval, 10) * 60
  for (const [i, seconds] of timestamp.entries()) {
    if (
      !Number.isFinite(seconds) ||
      seconds * 1000 > now ||
      !Number.isFinite(quote.close[i])
    )
      continue
    // Yahoo can append the latest trade as a zero-volume point inside the open bar.
    if (
      interval !== '1d' &&
      i === timestamp.length - 1 &&
      i > 0 &&
      seconds - timestamp[i - 1] < intervalSeconds &&
      Number.isFinite(quote.close[i - 1]) &&
      quote.volume?.[i] === 0 &&
      quote.open?.[i] === quote.close[i]
    )
      continue
    const time =
      interval === '1d'
        ? localDay.format(seconds * 1000)
        : new Date(seconds * 1000).toISOString().slice(0, 16) + 'Z'
    bars.push({
      time,
      close: quote.close[i]!,
      open: quote.open?.[i],
      high: quote.high?.[i],
      low: quote.low?.[i],
      volume: quote.volume?.[i],
    })
  }
  return {
    bars,
    source: 'Yahoo Finance',
    name: meta.longName ?? meta.shortName,
    type: meta.instrumentType,
    unit: meta.instrumentType === 'INDEX' ? 'index' : meta.currency,
    timeZone: meta.exchangeTimezoneName,
  }
}

export type MarketSeries = Awaited<ReturnType<typeof getMarketHistory>>

export async function getMarketHistory(args: Record<string, unknown>) {
  const symbol =
    typeof args.symbol === 'string' ? args.symbol.trim().toUpperCase() : ''
  if (!/^[A-Z0-9^][A-Z0-9.^=&_-]{0,39}$/.test(symbol))
    throw new Error('Supply one Yahoo Finance ticker')
  const interval = args.interval ?? '1d'
  if (typeof interval !== 'string' || !intervals.includes(interval))
    throw new Error('Unsupported bar interval')
  const { from, to, days, sessions } = args
  if (
    [from, days, sessions].filter((v) => v != null).length > 1 ||
    (sessions != null && interval !== '1d')
  ) {
    throw new Error(
      'Choose one of from, days or sessions. Sessions require daily bars.',
    )
  }
  const count = sessions ?? days ?? 30
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 36_600
  ) {
    throw new Error('Supply a positive day or session count up to 36600')
  }
  const now = Date.now()
  const end = to == null ? now : dateMs(to)
  const span = sessions == null ? count : count * 2 + 14
  const start = from == null ? end - (span - 1) * dayMs : dateMs(from)
  if (start > end || start > now + dayMs)
    throw new Error('Invalid or future date range')

  // Fetch a margin for UTC offsets. Select actual exchange dates only after we know its time zone.
  const { bars: input, ...feed } = await historyFeed(
    symbol,
    interval,
    start,
    end,
    now,
  )
  const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: feed.timeZone })
  const lastDay = localDay.format(now)
  const until = to == null ? lastDay : (to as string)
  const since =
    from == null
      ? new Date(dateMs(until) - (span - 1) * dayMs).toISOString().slice(0, 10)
      : (from as string)

  const rows = new Map<string, MarketBar>()
  const tradingDay = (time: string) =>
    interval === '1d' ? time : localDay.format(Date.parse(time))
  for (const bar of input) {
    const date = tradingDay(bar.time)
    if (date >= since && date <= until && date <= lastDay)
      rows.set(bar.time, bar)
  }
  const sorted = Array.from(rows.values()).sort((a, b) =>
    a.time.localeCompare(b.time),
  )
  const bars = sessions == null ? sorted : sorted.slice(-count)
  if (!bars.length)
    throw new Error(
      `No prices for ${symbol} in this period. Check trading dates or use a coarser interval.`,
    )
  return {
    ...feed,
    symbol,
    interval,
    bars,
    timeZone: interval === '1d' ? feed.timeZone : 'UTC',
    ...(sessions != null && bars.length < count
      ? { requestedSessions: count }
      : {}),
    latestBarMayBePartial: tradingDay(bars.at(-1)!.time) === lastDay,
  }
}
