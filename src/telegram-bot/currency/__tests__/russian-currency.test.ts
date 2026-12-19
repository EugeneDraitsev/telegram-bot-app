import { spyOn } from 'bun:test'

import * as brent from '../brent'
import { getRussianCurrencySection } from '../russian-currency'

describe('getRussianCurrencySection', () => {
  test('formats ruble values with dollar prefix', async () => {
    using price = spyOn(brent, 'fetchBrentPrice').mockResolvedValue(79.54)

    const section = await getRussianCurrencySection(
      Promise.resolve({
        provider: 'ExchangeRate',
        rates: {
          EUR: 1,
          RUB: 84.15,
          USD: 1.1469,
        },
      }),
    )

    expect(price).toHaveBeenCalledTimes(1)
    expect(section.rows).toEqual([
      { label: 'USD/RUB', value: '$73.37' },
      { label: 'EUR/RUB', value: '$84.15' },
      { label: '\u{1F6E2}Brent', value: '$79.54' },
    ])
  })
})
