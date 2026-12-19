/**
 * Tool for generating animated text GIFs via the Giphy API.
 */

import type { ReplyTool } from '../types'
import { fetchGiphyGifs, getMediaUrl } from './search-gif.tool'
import { getErrorMessage, sample } from '@tg-bot/common'

const ANIMATE_RESULTS_LIMIT = 10

export async function animateGiphyText(text: string): Promise<string | null> {
  const data = await fetchGiphyGifs('text/animate', {
    m: text,
    limit: ANIMATE_RESULTS_LIMIT,
  })

  const picked = sample(data)
  return picked ? getMediaUrl(picked) : null
}

export const animateGifTool: ReplyTool = {
  execution: ['after-data', 'terminal'],
  declaration: {
    type: 'function',
    name: 'animate_text',
    description:
      'Generate an animated GIF from text using Giphy Animate. Great for greetings, announcements, or expressive short phrases.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Short text to animate (e.g. "Happy Birthday!", "LOL")',
        },
      },
      required: ['text'],
    },
  },
  execute: async (args) => {
    const text = (args.text as string).trim()
    if (!text) {
      throw new Error('Error animating text: Text cannot be empty')
    }

    try {
      const mediaUrl = await animateGiphyText(text)

      if (!mediaUrl) {
        throw new Error('No animated GIF generated for this text')
      }

      return {
        result: `Generated animated text GIF: ${mediaUrl}`,
        responses: [
          {
            type: 'animation',
            url: mediaUrl,
          },
        ],
      }
    } catch (error) {
      throw new Error(`Error animating text: ${getErrorMessage(error)}`)
    }
  },
}
