/**
 * Magic 8 Ball tool - random prediction with sticker
 */

import type { ReplyTool } from '../types'
import { getMagic8BallStickerId } from '@tg-bot/common'

export const magic8BallTool: ReplyTool = {
  execution: ['terminal'],
  declaration: {
    type: 'function',
    name: 'magic_8_ball',
    description:
      "Magic 8 Ball - send a random prediction sticker as a SEPARATE message. Use when user asks a yes/no question and wants a mystical answer, or uses 🎱 emoji. Don't add commentary.",
    parameters: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'The question user is asking (optional)',
        },
      },
    },
  },
  execute: async (args) => {
    const question = args.question as string | undefined
    const questionText = question ? ` to "${question}"` : ''
    return {
      result: `Magic 8 Ball has spoken${questionText}! Sent prediction sticker.`,
      responses: [
        {
          type: 'sticker',
          fileId: getMagic8BallStickerId(),
        },
      ],
    }
  },
}
