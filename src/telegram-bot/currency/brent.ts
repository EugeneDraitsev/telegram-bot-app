import { getYahooQuote } from './yahoo'
import { logger } from '@tg-bot/common'

const timeout = 10_000
const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }

const getErrorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

const fetchCnbc = async () => {
  const res = await fetch(
    'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=@LCO.1&output=json',
    // Добавили User-Agent сюда тоже, чтобы серверные запросы меньше блокировали
    { headers, signal: globalThis.AbortSignal.timeout(timeout) },
  )

  if (!res.ok) throw new Error(`CNBC HTTP Error: ${res.status}`)

  const data = await res.json()
  const price = data?.FormattedQuoteResult?.FormattedQuote?.[0]?.last
  logger.info(`[Source: CNBC] Price: ${price}`)
  return price ? Number(price) : undefined
}

const DAY_MS = 24 * 60 * 60 * 1000
const formatCnbcTime = (time: number) =>
  `${new Date(time).toISOString().slice(0, 10).replaceAll('-', '')}000000`

/**
 * Daily Brent closes of the last `days` days, oldest first, from the source
 * of the live price. Resolves to an empty list when CNBC fails.
 */
export const fetchBrentHistory = async (
  days: number,
): Promise<Array<{ date: string; close: number }>> => {
  try {
    const now = Date.now()
    const res = await fetch(
      `https://ts-api.cnbc.com/harmony/app/bars/@LCO.1/1D/${formatCnbcTime(now - days * DAY_MS)}/${formatCnbcTime(now + DAY_MS)}/adjusted/EST5EDT.json`,
      { headers, signal: globalThis.AbortSignal.timeout(timeout) },
    )

    if (!res.ok) throw new Error(`CNBC HTTP Error: ${res.status}`)

    const bars: Array<{ close: string; tradeTime: string }> =
      (await res.json())?.barData?.priceBars ?? []

    return bars.map(({ close, tradeTime }) => ({
      // tradeTime looks like 20261105000000.
      date: `${tradeTime.slice(0, 4)}-${tradeTime.slice(4, 6)}-${tradeTime.slice(6, 8)}`,
      close: Number(close),
    }))
  } catch (e) {
    logger.warn({ error: getErrorMessage(e) }, 'CNBC Brent history failed')
    return []
  }
}

export const fetchBrentPrice = async () => {
  try {
    const priceCnbc = await fetchCnbc()
    if (priceCnbc !== undefined) return priceCnbc
  } catch (e) {
    logger.warn(
      { error: getErrorMessage(e) },
      'CNBC failed, falling back to Yahoo...',
    )
  }

  try {
    return (await getYahooQuote('BZ=F')).price
  } catch (e) {
    logger.error({ error: getErrorMessage(e) }, 'Yahoo also failed...')
  }

  return undefined
}
