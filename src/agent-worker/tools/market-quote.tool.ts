import { searchYahoo } from '../../telegram-bot/currency/yahoo'
import {
  convertQuote,
  cryptoQuote,
  fxQuote,
  marketQuote,
} from '../services/market-quote'
import type { AgentTool } from '../types'
import { requireToolContext } from './context'

export const marketQuoteTool: AgentTool<string> = {
  declaration: {
    type: 'function',
    name: 'get_market_quote',
    description:
      'Look up the latest reported quote, convert currencies or find a ticker. One instrument per call. Call in parallel for comparisons. Exchanges may be closed or delayed.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['fx', 'crypto', 'market', 'search'],
          description:
            'fx for fiat and metals (XAU, XAG per troy ounce), crypto for coins, market for a Yahoo Finance ticker, search to find matching symbols by name.',
        },
        symbol: {
          type: 'string',
          description:
            'Base code for fx (EUR) or crypto (ADA for Cardano). For market use the exact ticker, e.g. NVDA, UBI.PA, SPY, ^GSPC, BZ=F or GC=F. For search use only the instrument name.',
        },
        currency: {
          type: 'string',
          description:
            'Target fiat currency, e.g. PLN. Required for fx. Omit for native units or a crypto spot quote (usually USDT).',
        },
        amount: {
          type: 'number',
          description: 'Optional number of base units to convert.',
        },
      },
      required: ['kind', 'symbol'],
    },
  },
  execute: async ({ kind, symbol, currency, amount }) => {
    requireToolContext()
    if (typeof symbol !== 'string' || !symbol.trim() || symbol.length > 80) {
      throw new Error('Provide a ticker or short instrument name')
    }
    if (kind === 'search') {
      return JSON.stringify({ matches: await searchYahoo(symbol.trim()) })
    }
    const base = symbol.trim().toUpperCase()
    const target =
      typeof currency === 'string' ? currency.trim().toUpperCase() : ''
    const fiat = /^[A-Z]{3}$/
    if (
      amount != null &&
      (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0)
    ) {
      throw new Error('Amount must be positive')
    }
    if (kind === 'fx') {
      if (!fiat.test(base) || !fiat.test(target))
        throw new Error('Supply base and target currency codes separately')
      const quote = await fxQuote(base, target)
      return JSON.stringify({
        ...quote,
        amount,
        total: amount ? amount * quote.price : undefined,
      })
    }
    if (kind !== 'crypto' && kind !== 'market')
      throw new Error('Invalid quote kind')
    const validSymbol =
      kind === 'crypto' ? /^[A-Z0-9]{1,20}$/ : /^[A-Z0-9^][A-Z0-9.^=&_-]{0,39}$/
    if (!validSymbol.test(base))
      throw new Error('Use an exact ticker or search by name first')
    if (
      target &&
      !fiat.test(target) &&
      !(kind === 'crypto' && target === 'USDT')
    ) {
      throw new Error('Use a fiat currency code for conversion')
    }
    const quote =
      kind === 'crypto'
        ? await cryptoQuote(base, target)
        : await marketQuote(base)
    // Yahoo lists the exchange currency even for index levels and yield series.
    if (quote.type === 'INDEX') {
      if (target || amount)
        throw new Error('Request the index level without currency or amount')
      return JSON.stringify({ ...quote, currency: undefined })
    }
    const converted =
      target && target !== quote.currency
        ? await convertQuote(quote, target)
        : undefined
    return JSON.stringify({
      ...quote,
      amount,
      total: amount ? amount * quote.price : undefined,
      converted: converted && {
        ...converted,
        total: amount ? amount * converted.price : undefined,
      },
    })
  },
}
