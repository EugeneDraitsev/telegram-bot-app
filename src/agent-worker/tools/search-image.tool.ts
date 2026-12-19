/**
 * Tool for searching images on the web
 */

import type { ReplyTool } from '../types'
import { getErrorMessage, searchImage } from '@tg-bot/common'

export const searchImageTool: ReplyTool = {
  declaration: {
    type: 'function',
    name: 'search_image',
    description:
      'Search for an existing image on the internet. Use when user wants to FIND, SHOW, or SEE an existing picture/photo. NOT for creating new images.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Search query for finding the image. Be specific. Use English for better results.',
        },
        caption: {
          type: 'string',
          description: 'Optional caption to send with the image',
        },
      },
      required: ['query'],
    },
  },
  execute: async (args) => {
    try {
      const query = (args.query as string).trim()
      if (!query) {
        throw new Error('Query cannot be empty')
      }

      const result = await searchImage(query)

      return {
        result: `Found image for: "${query}"`,
        responses: [
          {
            type: 'image',
            url: result.url,
            caption: (args.caption as string)?.trim() || undefined,
          },
        ],
      }
    } catch (error) {
      throw new Error(`Error searching image: ${getErrorMessage(error)}`)
    }
  },
}
