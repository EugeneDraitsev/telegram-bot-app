import {
  getCoinGeckoQuotes,
  getCryptoQuotes,
} from '../../telegram-bot/currency/crypto-currency'
import { fetchDailyRates } from '../../telegram-bot/currency/history'
import {
  getYahooQuote,
  YahooUnavailable,
} from '../../telegram-bot/currency/yahoo'
import { cnbcQuote, frankfurter, fxPair, usdCoin } from './market-fallbacks'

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
    if (
      error instanceof YahooUnavailable ||
      base === 'USD' ||
      currency === 'USD'
    )
      throw error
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
    return referenceRate(base, currency)
  }
}

async function referenceRate(base: string, currency: string) {
  const pair = {
    type: 'DAILY_REFERENCE',
    symbol: `${base}/${currency}`,
    currency,
  }
  const now = Date.now()
  try {
    const bars = await frankfurter(base, currency, now - 2 * 86_400_000, now)
    const { time, close } = bars.at(-1)!
    return { ...pair, source: 'Frankfurter', price: close, asOf: time }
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
      ...pair,
      price,
      asOf,
    }
  }
}

async function spotQuote(symbol: string, currency: 'USD' | 'USDT') {
  const {
    provider,
    quotes: [quote],
  } =
    currency === 'USDT'
      ? await getCryptoQuotes([symbol], 4_000)
      : await getCoinGeckoQuotes([symbol])
  return {
    source: provider,
    symbol: currency === 'USDT' ? `${symbol}/USDT` : `${symbol}-USD`,
    type: 'CRYPTOCURRENCY',
    price: quote.price,
    currency,
    asOf: new Date(quote.timestamp).toISOString(),
    change24hPercent: Number.isFinite(quote.changePercent)
      ? Number(quote.changePercent.toFixed(2))
      : undefined,
  }
}

export async function marketQuote(symbol: string) {
  try {
    return await getYahooQuote(symbol)
  } catch (error) {
    if (!(error instanceof YahooUnavailable)) throw error
    const crypto = usdCoin(symbol)
    if (crypto) return spotQuote(crypto, 'USD')
    const fx = fxPair(symbol)
    if (fx && currencies.has(fx[1]) && currencies.has(fx[2]))
      return referenceRate(fx[1], fx[2])
    return cnbcQuote(symbol)
  }
}

export async function cryptoQuote(symbol: string, currency?: string) {
  if (!currency || currency === 'USDT') {
    try {
      return await spotQuote(symbol, 'USDT')
    } catch (error) {
      if (currency === 'USDT') throw error
    }
  }
  // For fiat conversions start from an actual USD quote. USDT can deviate from USD.
  const quote = currency
    ? await marketQuote(`${symbol}-USD`)
    : await spotQuote(symbol, 'USD').catch(() => getYahooQuote(`${symbol}-USD`))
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
  quote: { symbol: string; currency: string; price: number },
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
