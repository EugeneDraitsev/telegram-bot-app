import { spyOn } from 'bun:test'

import { resolveDeploymentBotInfo } from './deploy.mjs'
import { createBot } from '@tg-bot/common'

test('resolves getMe at deploy time and initializes cold bots with that identity', async () => {
  const env = process.env
  process.env = { ...env, TOKEN: '12345:test' }
  const info = {
    id: 12345,
    is_bot: true,
    username: 'test_bot',
    first_name: 'Test',
  }
  const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ ok: true, result: info }),
  )
  try {
    process.env.TELEGRAM_BOT_INFO = await resolveDeploymentBotInfo('12345:test')
    const bot = createBot({ saveHistory: false })
    expect(bot.isInited()).toBe(true)
    await bot.init()
    expect(bot.botInfo).toEqual<typeof info>(info)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    process.env.TOKEN = '54321:other'
    expect(createBot().isInited()).toBe(false)
  } finally {
    fetchMock.mockRestore()
    process.env = env
  }
})
