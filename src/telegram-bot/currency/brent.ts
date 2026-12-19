import { fetchCnbcBars, fetchCnbcListing } from './cnbc'
import { getYahooQuote } from './yahoo'
import { logger } from '@tg-bot/common'

const timeout = 10_000

const getErrorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Daily Brent closes of the last `days` days, oldest first, from the source
 * of the live price. Resolves to an empty list when CNBC fails.
 */
export const fetchBrentHistory = async (
  days: number,
): Promise<Array<{ date: string; close: number }>> => {
  try {
    const now = Date.now()
    const { bars } = await fetchCnbcBars(
      '@LCO.1',
      now - days * DAY_MS,
      now + DAY_MS,
      timeout,
    )
    return bars.map(({ time, close }) => ({ date: time, close }))
  } catch (e) {
    logger.warn({ error: getErrorMessage(e) }, 'CNBC Brent history failed')
    return []
  }
}

export const fetchBrentPrice = async () => {
  try {
    const { last } = await fetchCnbcListing('@LCO.1', timeout)
    if (last && Number.isFinite(Number(last))) return Number(last)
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
