import type { Bot } from 'grammy/web'

import { commands } from '../reply-command-names'
import { throwDice } from './dice'
import { huify } from './huiator'
import { puntoSwitcher } from './punto-switcher'
import { yasnyfy } from './yasno'
import { getCommandData, getMagic8BallStickerId } from '@tg-bot/common'

const setupTextCommands = (bot: Bot) => {
  bot.command(commands.huify, (ctx) => {
    const { text, replyId } = getCommandData(ctx.message)
    const huext = huify(text)
    const result =
      text === huext ? 'https://www.youtube.com/watch?v=uEhw8urePQM' : huext
    return ctx.reply(result, {
      reply_parameters: { message_id: replyId },
    })
  })

  bot.command(commands.yasno, (ctx) => {
    const { text, replyId } = getCommandData(ctx.message)
    const yasno = yasnyfy(text)
    const plainText = yasno.replace(/\\([*_[\]()~`>#+\-=|{}.!])/g, '$1')
    return ctx
      .reply(yasno, {
        reply_parameters: { message_id: replyId },
        parse_mode: 'MarkdownV2',
      })
      .catch(() =>
        ctx.reply(plainText, {
          reply_parameters: { message_id: replyId },
        }),
      )
  })

  bot.command(commands.dice, (ctx) => {
    const { text } = getCommandData(ctx.message)
    const diceRoll = Number.parseInt(text, 10)
    if (diceRoll) {
      return ctx.reply(throwDice(Number.parseInt(text, 10) || 6), {
        reply_parameters: { message_id: ctx.message?.message_id || 0 },
        parse_mode: 'HTML',
      })
    }
    return ctx.replyWithDice('🎲')
  })

  bot.command(commands.eightBall, (ctx) => {
    const { replyId } = getCommandData(ctx.message)
    return ctx.replyWithSticker(getMagic8BallStickerId(), {
      reply_parameters: { message_id: replyId },
    })
  })

  bot.command(commands.shrug, (ctx) => {
    const { replyId } = getCommandData(ctx.message)
    return ctx.reply('`¯\\\\_(ツ)_/¯`', {
      reply_parameters: { message_id: replyId },
      parse_mode: 'MarkdownV2',
    })
  })

  bot.command(commands.switchLayout, (ctx) => {
    const { text, replyId } = getCommandData(ctx.message)
    return ctx.reply(puntoSwitcher(text), {
      reply_parameters: { message_id: replyId },
    })
  })
}

export default setupTextCommands
