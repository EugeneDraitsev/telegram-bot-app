// Test-only entry point. Run the real SQS handler, including grammY's HTTP
// serialization. Keep all traffic on the fixture server.
import assert from 'node:assert/strict'

import type { Context, SQSEvent } from 'aws-lambda'

import scheduler from '../../src/telegram-bot/currency-scheduler'
import telegramReplyWorker from '../../src/telegram-bot/telegram-reply-worker'
import trimVideo from '../../src/video-trimmer'
import { runFfmpeg } from '@tg-bot/common'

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
      return {
        FormattedQuoteResult: {
          FormattedQuote: [{ symbol: '@LCO.1', last: '72' }],
        },
      }
    case 'www.okx.com':
      return {
        code: '0',
        data: [
          {
            instId: 'BTC-USDT',
            last: '90000',
            open24h: '89000',
            ts: String(Date.now()),
          },
        ],
      }
    case 'api.tavily.com':
      return { results: [] }
    default:
      throw new Error('Unexpected request to ' + hostname)
  }
}

async function run() {
  const endpoint = process.env.AWS_ENDPOINT_URL!
  assert.equal(new URL(endpoint).hostname, '127.0.0.1')
  let scheduled = false
  let photoSent = false
  const original = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin === endpoint) return original(input, init)
      if (url.hostname === 'api.telegram.org') {
        if (url.pathname.endsWith('/getFile'))
          return Response.json({ result: { file_path: 'video/test.mp4' } })
        if (url.pathname.endsWith('/video/test.mp4')) {
          const video = await runFfmpeg([
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            'testsrc2=s=64x64:r=5:d=1',
            '-c:v',
            'libx264',
            '-movflags',
            'frag_keyframe+empty_moov',
            '-f',
            'mp4',
            'pipe:1',
          ])
          return new Response(new Uint8Array(video))
        }
        if (scheduled) {
          assert.equal(url.pathname, '/bot1:sample/sendPhoto')
          photoSent = true
          return Response.json({ ok: true, result: { message_id: 1 } })
        }
        return original(endpoint + url.pathname, init)
      }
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
  scheduled = true
  await scheduler()
  assert.ok(photoSent)
  const video = await trimVideo({ fileId: 'sample' })
  assert.equal(
    video.statusCode,
    200,
    video.statusCode === 200 ? '' : video.body,
  )
  assert.equal(
    Buffer.from(video.body, 'base64').toString('ascii', 4, 8),
    'ftyp',
  )
  console.log('Verified scheduled photo and FFmpeg MP4 output')
}

void run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
