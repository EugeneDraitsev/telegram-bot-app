// Test-only entry point. Run the real SQS handler, including grammY's HTTP
// serialization. Keep all traffic on the fixture server.
import assert from 'node:assert/strict'

import type { Context, SQSEvent } from 'aws-lambda'

import telegramReplyWorker from '../../src/telegram-bot/telegram-reply-worker'

function provider({ hostname, pathname }: URL) {
  switch (hostname) {
    case 'translation.googleapis.com':
      return pathname.endsWith('/detect')
        ? { data: { detections: [[{ language: 'en' }]] } }
        : { data: { translations: [{ translatedText: 'Sample translation' }] } }
    case 'www.googleapis.com':
      return { items: [{ id: { videoId: 'video' } }] }
    case 'api.search.brave.com':
      return {
        results: [{ properties: { url: 'https://example.org/image.png' } }],
      }
    case 'en.wikipedia.org':
      return ['test', [], [], ['https://example.org/article']]
    case 'horoscopes.rambler.ru':
      return { content: { text: [{ content: 'Sample horoscope' }] } }
    case 'api.openweathermap.org':
      return {
        name: 'Sample',
        main: { temp: 12, feels_like: 10, humidity: 50 },
        wind: { speed: 3 },
      }
    case 'v6.exchangerate-api.com':
      return {
        conversion_rates: {
          USD: 1.1,
          BYN: 3,
          RUB: 85,
          SEK: 11,
          PLN: 4,
          UAH: 45,
        },
      }
    case 'quote.cnbc.com':
      return { FormattedQuoteResult: { FormattedQuote: [{ last: '72' }] } }
    case 'www.okx.com':
      return { data: [{ instId: 'BTC-USDT', last: '90000', open24h: '89000' }] }
    case 'api.tavily.com':
      return { results: [] }
    default:
      throw new Error('Unexpected request to ' + hostname)
  }
}

async function run() {
  const endpoint = process.env.AWS_ENDPOINT_URL!
  assert.equal(new URL(endpoint).hostname, '127.0.0.1')
  const original = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === endpoint) return original(input, init)
      if (url.hostname === 'api.telegram.org')
        return original(endpoint + url.pathname, init)
      return Response.json(provider(url))
    },
    original,
  )

  const jobs: string[] = await Bun.stdin.json()
  for (const [index, body] of jobs.entries()) {
    const messageId = String(index + 1)
    const result = await telegramReplyWorker(
      { Records: [{ messageId, body }] } as SQSEvent,
      { awsRequestId: 'invocation-' + messageId } as Context,
    )
    assert.deepEqual(result, { batchItemFailures: [] })
  }
}

void run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
