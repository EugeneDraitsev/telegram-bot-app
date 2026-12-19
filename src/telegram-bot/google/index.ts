import type { Bot } from 'grammy/web'

import { commands, translations } from '../reply-command-names'
import { translate } from './translate'
import { searchYoutube } from './youtube'
import { getCommandData, searchImage } from '@tg-bot/common'

const setupGoogleCommands = (bot: Bot) => {
  bot.command(commands.image, async (ctx) => {
    const { text, replyId } = getCommandData(ctx.message)
    try {
      const { url, thumbnailUrl } = await searchImage(text)
      return await ctx
        .replyWithPhoto(url, {
          reply_parameters: { message_id: replyId },
        })
        .catch(() =>
          ctx.replyWithPhoto(thumbnailUrl, {
            reply_parameters: { message_id: replyId },
          }),
        )
        .catch(() =>
          ctx.reply(
            `Can't load ${url} to telegram (thumbnail: ${thumbnailUrl})`,
            {
              reply_parameters: { message_id: replyId },
            },
          ),
        )
    } catch (e) {
      return ctx.reply(e instanceof Error ? e.message : String(e), {
        reply_parameters: { message_id: replyId },
      })
    }
  })

  bot.command(commands.video, async (ctx) => {
    const { text, replyId } = getCommandData(ctx.message)
    return ctx.reply(await searchYoutube(text), {
      reply_parameters: { message_id: replyId },
    })
  })

  /*
   Translate commands
   */
  bot.command(commands.translate, async (ctx) => {
    const { text, replyId } = getCommandData(ctx.message)
    return ctx.reply(await translate(text), {
      reply_parameters: { message_id: replyId },
    })
  })

  for (const [cmd, lang] of Object.entries(translations)) {
    bot.command(cmd, async (ctx) => {
      const { text, replyId } = getCommandData(ctx.message)
      return ctx.reply(await translate(text, lang), {
        reply_parameters: { message_id: replyId },
      })
    })
  }
}

export default setupGoogleCommands
