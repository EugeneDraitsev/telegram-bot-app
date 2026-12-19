import { getCryptoQuotes } from '../../telegram-bot/currency/crypto-currency'
import { fetchDailyRates } from '../../telegram-bot/currency/history'
import { getYahooQuote } from '../../telegram-bot/currency/yahoo'

// The daily dataset includes cryptocurrencies too. Only use it for FX and metals.
const currencies = new Set([
  ...Intl.supportedValuesOf('currency'),
  'XAU',
  'XAG',
  'XPT',
  'XPD',
])

async function directFx(base: string, currency: string) {
  const quote = await getYahooQuote(`${base}${currency}=X`)
  if (
    quote.type !== 'CURRENCY' ||
    quote.currency !== currency ||
    quote.price <= 0
  ) {
    throw new Error(`Invalid FX rate for ${base}/${currency}`)
  }
  return quote
}

async function yahooFx(base: string, currency: string) {
  try {
    return await directFx(base, currency)
  } catch (error) {
    if (base === 'USD' || currency === 'USD') throw error
  }
  // Many crosses have no direct listing. Keep both timestamps for transparency.
  const [from, to] = await Promise.all([
    directFx('USD', base),
    directFx('USD', currency),
  ])
  return {
    source: 'Yahoo Finance',
    type: 'CROSS_RATE',
    symbol: `${base}/${currency}`,
    currency,
    price: to.price / from.price,
    via: [from, to],
  }
}

export async function fxQuote(base: string, currency: string) {
  if (!currencies.has(base) || !currencies.has(currency) || base === currency) {
    throw new Error('Use two distinct currency codes. For coins use crypto.')
  }
  try {
    return await yahooFx(base, currency)
  } catch {
    const { rates, asOf } = await fetchDailyRates('latest')
    const age = Date.now() - Date.parse(asOf)
    const price = rates[currency] / rates[base]
    if (!(
      age >= 0 &&
      age < 3 * 86_400_000 &&
      Number.isFinite(price) &&
      price > 0
    )) {
      throw new Error(`No recent rate for ${base}/${currency}`)
    }
    return {
      source: 'Fawaz Ahmed Currency API',
      type: 'DAILY_REFERENCE',
      symbol: `${base}/${currency}`,
      currency,
      price,
      asOf,
    }
  }
}

async function usdtQuote(symbol: string) {
  const {
    provider,
    quotes: [quote],
  } = await getCryptoQuotes([symbol], 4_000)
  return {
    source: provider,
    symbol: `${symbol}/USDT`,
    type: 'CRYPTOCURRENCY',
    price: quote.price,
    currency: 'USDT',
    asOf: new Date(quote.timestamp).toISOString(),
    change24hPercent: Number.isFinite(quote.changePercent)
      ? Number(quote.changePercent.toFixed(2))
      : undefined,
  }
}

export async function cryptoQuote(symbol: string, currency?: string) {
  if (!currency || currency === 'USDT') {
    try {
      return await usdtQuote(symbol)
    } catch (error) {
      if (currency === 'USDT') throw error
    }
  }
  // For fiat conversions start from an actual USD quote. USDT can deviate from USD.
  const quote = await getYahooQuote(`${symbol}-USD`)
  if (
    quote.type !== 'CRYPTOCURRENCY' ||
    quote.currency !== 'USD' ||
    quote.price <= 0
  ) {
    throw new Error(`Missing USD quote for ${symbol}`)
  }
  return quote
}

export async function convertQuote(
  quote:
    | Awaited<ReturnType<typeof getYahooQuote>>
    | Awaited<ReturnType<typeof usdtQuote>>,
  currency: string,
) {
  // London listings can be quoted in pence.
  const pence = quote.currency === 'GBp'
  const unit = pence ? 'GBP' : quote.currency
  if (!currencies.has(unit)) {
    throw new Error(`Cannot convert ${quote.symbol} from ${quote.currency}`)
  }
  const fx = unit === currency ? undefined : await fxQuote(unit, currency)
  return {
    currency,
    price: (quote.price * (fx?.price ?? 1)) / (pence ? 100 : 1),
    fx,
  }
}
