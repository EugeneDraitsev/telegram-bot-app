import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { verifyStatisticsAccessToken } from '../../src/common/utils/statistics-access.utils'
import { AGENT_COMMANDS } from '../../src/telegram-bot/agent'
import {
  REPLY_COMMANDS,
  translations,
} from '../../src/telegram-bot/reply-command-names'

// Exercise every registered reply handler. A RegExp checks a text reply,
// a filename checks an uploaded PNG, and a method checks other API calls.
const replies: Record<string, RegExp | string> = {
  '/s': 'stats.png',
  '/x': 'ai-operations.png',
  '/h тест': /ху/,
  '/y ясно': /\S/,
  '/8': 'sendSticker',
  '/dice': 'sendDice',
  '/ps ghbdtn': /привет/,
  '/shrug': /ツ/,
  '/w test': /^https:\/\/example\.org\/article$/,
  '/p овен': /Sample horoscope/,
  '/f': /12°C/,
  '/v trees': /^https:\/\/youtu\.be\/video$/,
  '/g tree': 'sendPhoto',
  '/all': /@sampleuser/,
  '/all_opt_out': /removed/,
  '/all_opt_in': /added/,
  '/toggle': /administrators/,
  '/allowai': /only the bot owner/i,
  '/disallowai': /only the bot owner/i,
  '/c': 'rates.png',
  '/cs': 'rates.png',
  '/ci': 'rates.png',
  '/cf': 'sendRichMessage',
  '/z': 'sendRichMessage',
}
for (const name of ['t', ...Object.keys(translations)])
  replies['/' + name + ' hello'] = /Sample translation/
assert.deepEqual(
  Object.keys(replies)
    .map((text) => text.slice(1).split(' ')[0])
    .sort(),
  [...REPLY_COMMANDS].sort(),
)

// Normalization, private widget, renderer errors and missing metrics.
Object.assign(replies, {
  '/x@sample_bot 6': 'ai-operations.png',
  '/x 3': 'sendWidget',
  '/s@sample_bot': /24h Sample chat statistics/,
  '/x 1': /No v2 metrics in the last 1h/,
  '/x 2': /AI operations · last 2h[\s\S]*4 skipped before AI/,
  '/x 4': /4 skipped before AI[\s\S]*0 AI operations/,
})

const cases = [
  ...Object.keys(replies).map((text) => ({ text, queue: 'reply' })),
  ...AGENT_COMMANDS.map((name) => ({
    text: '/' + name + ' hello',
    queue: 'agent',
  })),
  // The worker must stay silent for /x in a chat without AI access.
  { text: '/x', queue: 'reply', denied: true },
  { text: '/s@other_bot', queue: '' },
  { text: '/unknown hello', queue: 'agent' },
  { text: 'hello', queue: 'agent' },
]
export const updates = cases.map((entry, index) => {
  const text = entry.text.replace('/x@', '/X@')
  const chat =
    text === '/x 3'
      ? { id: 42, type: 'private', first_name: 'Sample' }
      : {
          id: 'denied' in entry ? -999 : -123,
          type: 'supergroup',
          title: 'Sample',
        }
  return {
    update_id: index + 1,
    message: {
      message_id: index + 1,
      chat,
      text,
      from: { id: 42, is_bot: false, first_name: 'Sample' },
      date: Math.floor(Date.now() / 1000),
      entities: text.startsWith('/')
        ? [
            {
              type: 'bot_command',
              offset: 0,
              length: text.split(' ')[0].length,
            },
          ]
        : [],
    },
  }
})

const queues = new Map<string, string>()
const expected: typeof updates = []
let calls = 0
const leases = new Map<string, string>()
export function checkQueues() {
  const jobs: string[] = []
  for (const [i, update] of updates.entries()) {
    const { message } = update
    const id = message.chat.id + ':' + message.message_id
    const take = (key: string) => {
      const body = queues.get(key + ':' + id)
      assert.ok(body, 'Missing ' + key + ' for ' + message.text)
      queues.delete(key + ':' + id)
      return JSON.parse(body)
    }
    const { queue } = cases[i]
    const command = message.text.split(/[ @]/)[0].toLowerCase()
    const registered =
      queue && command.startsWith('/') && command !== '/unknown'
    assert.deepEqual(take('activity'), {
      message,
      command: registered ? command : '',
    })
    if (!queue) continue
    const job = take(queue)
    if (queue === 'reply') {
      const text = cases[i].text
      assert.deepEqual(job, { ...update, message: { ...message, text } })
      jobs.push(JSON.stringify(job))
      if (!('denied' in cases[i])) expected.push(job)
    } else {
      assert.deepEqual(
        job,
        registered
          ? {
              message: { ...message, text: 'hello' },
              commandName: command.slice(1),
            }
          : { message },
      )
    }
  }
  assert.equal(queues.size, 0)
  assert.equal(expected.length, Object.keys(replies).length)
  jobs.push(jobs[0]) // Redeliver /s with a new SQS message id.
  console.log(
    'Verified FIFO routing for',
    REPLY_COMMANDS.length,
    'reply and',
    AGENT_COMMANDS.length,
    'agent commands',
  )
  return jobs
}

export function checkReplies() {
  assert.equal(calls, expected.length)
  assert.equal(
    [...leases.values()].filter((v) => v === 'completed').length,
    expected.length + 1, // The denied /x job completes without sending anything.
  )
  assert.equal(queues.size, expected.length)
  for (const body of queues.values())
    assert.equal(JSON.parse(body).historyOnly, true)
  console.log(
    'Verified',
    calls,
    'replies, history, denied /x and duplicate suppression',
  )
}

async function telegram(request: Request, method: string) {
  if (method === 'getChatMember')
    return Response.json({ ok: true, result: { status: 'member' } })
  const form = request.headers
    .get('content-type')
    ?.includes('multipart/form-data')
    ? await request.formData()
    : undefined
  const payload = form ? Object.fromEntries(form) : await request.json()
  const { message } = expected[calls]
  const { text } = message
  if (/^\/[sx](?:[ @]|$)/.test(text))
    assert.equal(
      (form ? JSON.parse(payload.reply_parameters) : payload.reply_parameters)
        .message_id,
      message.message_id,
    )
  assert.equal(Number(payload.chat_id), message.chat.id)
  const check = replies[text]
  if (check instanceof RegExp) {
    assert.equal(method, 'sendMessage', text)
    assert.match(payload.text, check, text)
  } else if (check.endsWith('.png')) {
    assert.equal(method, 'sendPhoto', text)
    assert.ok(form)
    const file = form.get(String(payload.photo).replace(/^attach:\/\//, ''))
    assert.ok(file instanceof File)
    const png = Buffer.from(await file.arrayBuffer())
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(file.name, check)
    const rates = file.name === 'rates.png'
    assert.equal(png.readUInt32BE(16), rates ? 520 : 1200)
    const stats = text === '/s'
    if (!rates) assert.equal(png.readUInt32BE(20), stats ? 400 : 980)
    if (stats) {
      assert.match(payload.caption, /^24h Sample chat statistics: /)
      const url = new URL(payload.caption.split(' ').at(-1))
      assert.equal(url.pathname, '/chat/-123')
      assert.ok(
        verifyStatisticsAccessToken(-123, url.searchParams.get('access')),
      )
    } else if (!rates) {
      assert.equal(
        payload.caption,
        'AI operations · last ' +
          (text === '/x' ? 24 : 6) +
          'h · 100% healthy · 1 ops',
      )
    }
    console.log(text, file.name, png.length, 'bytes')
  } else {
    assert.equal(method, check, text)
  }
  if (method === 'sendWidget')
    assert.match(payload.html, /3h[\s\S]*4 skipped before AI/)
  if (method === 'sendDice') assert.equal(payload.emoji, '🎲')
  if (method === 'sendSticker') assert.ok(payload.sticker)
  if (text === '/g tree')
    assert.equal(payload.photo, 'https://example.org/image.png')
  if (method === 'sendRichMessage')
    assert.match(JSON.stringify(payload), text === '/z' ? /sampleuser/ : /BTC/)
  calls++
  return Response.json({
    ok: true,
    result: {
      chat: message.chat,
      message_id: 1000 + message.message_id,
      date: message.date,
    },
  })
}

function redis([operation, key, value, ...args]: string[]) {
  switch (operation.toLowerCase()) {
    case 'set': {
      const old = leases.get(key)
      if (args.includes('nx') && old) return { result: null }
      if (args.includes('xx') && !old) return { result: null }
      leases.set(key, value)
      return { result: old ?? 'OK' }
    }
    case 'getdel': {
      const result = leases.get(key)
      leases.delete(key)
      return { result }
    }
    case 'zrange':
      if (['/x 1', '/x 4'].includes(expected[calls].message.text))
        return { result: [] }
      return {
        result: [
          JSON.stringify({
            name: 'lookup',
            source: 'agentic',
            type: 'tool_call',
            success: true,
            chatId: -123,
            durationMs: 100,
            timestamp: Date.now() - 1000,
          }),
        ],
      }
    case 'zadd':
    case 'expire':
      return { result: 1 }
    case 'zcount':
      return {
        result:
          key.endsWith(':skip:sticker') &&
          ['/x 2', '/x 3', '/x 4'].includes(expected[calls].message.text)
            ? 4
            : 0,
      }
    case 'zremrangebyscore':
      return { result: 0 }
    default:
      throw new Error('Unexpected Redis operation ' + operation)
  }
}

const user = {
  chatId: { S: '-123' },
  userId: { N: '42' },
  msgCount: { N: '7' },
  username: { S: 'sampleuser' },
  optedOut: { BOOL: false },
}
export async function fixture(
  request: Request,
  path: string,
  render: (event: unknown) => Promise<unknown>,
) {
  const target = request.headers.get('x-amz-target')
  if (path.startsWith('/bot1:sample/'))
    return telegram(request, path.split('/').at(-1)!)
  const body = await request.json()
  if (path === '/pipeline') return Response.json(body.map(redis))
  if (Array.isArray(body)) return Response.json(redis(body))
  if (target?.endsWith('.SendMessage')) {
    const { QueueUrl, MessageBody, MessageGroupId, MessageDeduplicationId } =
      body
    const queue = new URL(QueueUrl).pathname.slice(1)
    const { message } = JSON.parse(MessageBody)
    assert.equal(MessageGroupId, String(message.chat.id))
    assert.equal(
      MessageDeduplicationId,
      [queue, MessageGroupId, message.message_id].join(':'),
    )
    assert.ok(!queues.has(MessageDeduplicationId))
    queues.set(MessageDeduplicationId, MessageBody)
    return Response.json({
      MessageId: MessageDeduplicationId,
      MD5OfMessageBody: createHash('md5').update(MessageBody).digest('hex'),
    })
  }
  if (body.TableName === 'connections')
    return Response.json({ Items: [], Count: 0 })
  if (target?.endsWith('.TransactWriteItems')) {
    assert.equal(body.TransactItems[0].Put.Item.chatId.S, '-123')
    return Response.json({})
  }
  if (target?.endsWith('.GetItem'))
    return Response.json({
      Item:
        body.TableName === 'chat-user-statistics'
          ? user
          : {
              aiAllowed: { BOOL: body.Key.chatId.S !== '-999' },
              agenticEnabled: { BOOL: true },
            },
    })
  if (target?.endsWith('.UpdateItem')) {
    user.optedOut = body.ExpressionAttributeValues[':optedOut']
    return Response.json({})
  }
  if (target?.endsWith('.Query')) {
    assert.equal(body.ExpressionAttributeValues[':chatId'].S, '-123')
    if (body.TableName === 'chat-user-statistics')
      return Response.json({ Items: [user] })
    return Response.json({
      Items: [
        { userInfo: { M: { id: { N: '42' }, first_name: { S: 'Sample' } } } },
      ],
    })
  }
  if (path.endsWith('/functions/renderer/invocations')) {
    if (['/s@sample_bot', '/x 2'].includes(expected[calls]?.message.text))
      return Response.json({ statusCode: 500 })
    if (body.currencySections)
      assert.ok(
        body.currencySections.every((s: { rows: unknown[] }) => s.rows.length),
      )
    else if (!body.metricsReport)
      assert.equal(body.queryStringParameters.chatId, -123)
    return Response.json(await render(body))
  }
  throw new Error('Unexpected request ' + path + ' ' + target)
}
