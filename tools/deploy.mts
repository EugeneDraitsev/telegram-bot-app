import { spawnSync } from 'node:child_process'
import { Bot } from 'grammy/web'

// Resolve the bot identity once per deployment, before Lambda handles any updates.
export async function resolveDeploymentBotInfo(token: string): Promise<string> {
  const bot = new Bot(token)
  try {
    await bot.init(
      AbortSignal.timeout(15_000) as Parameters<typeof bot.init>[0],
    )
    return JSON.stringify(bot.botInfo)
  } catch {
    throw new Error('Telegram getMe failed while preparing the deployment')
  }
}

if (import.meta.main) {
  const botInfo = await resolveDeploymentBotInfo(process.env.TOKEN || '')
  const result = spawnSync(
    process.execPath,
    ['run', 'sls', 'deploy', ...process.argv.slice(2)],
    {
      stdio: 'inherit',
      env: { ...process.env, TELEGRAM_BOT_INFO: botInfo },
    },
  )
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
