import type { CurrencyRateSection } from './types'
import { logger, renderSharpImage } from '@tg-bot/common'

export async function getCurrencyImage(
  sections: CurrencyRateSection[],
  backgroundImage?: Buffer,
): Promise<Buffer | null> {
  try {
    return await renderSharpImage(
      {
        currencySections: sections,
        currencyBackgroundImage: backgroundImage?.toString('base64'),
      },
      { customEndpoint: true },
    )
  } catch (error) {
    logger.warn({ error }, 'currency.image_failed')
    return null
  }
}
