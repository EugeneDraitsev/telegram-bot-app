import type { Bot } from 'grammy/web'

import { setupAgenticConfig } from './configuration-commands'
import setupCurrencyCommands from './currency'
import setupExternalApisCommands from './external-apis'
import setupGoogleCommands from './google'
import setupTextCommands from './text'
import setupUsersCommands from './users'

export function setupReplyCommands(bot: Bot) {
  setupTextCommands(bot)
  setupGoogleCommands(bot)
  setupCurrencyCommands(bot)
  setupUsersCommands(bot)
  setupExternalApisCommands(bot)
  setupAgenticConfig(bot)
}
