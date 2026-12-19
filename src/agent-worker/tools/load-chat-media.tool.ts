import type { AgentTool } from '../types'
import {
  MAX_MODEL_INSPECTION_MEDIA,
  queueModelInspectionMedia,
  registerToolMediaBuffers,
  requireToolContext,
} from './context'
import {
  getErrorMessage,
  getMessageMediaRefs,
  getRawHistory,
  resolveMediaBuffers,
} from '@tg-bot/common'

function getMessageId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('messageId must be a positive Telegram message_id')
  }
  return value
}

export const loadChatMediaTool: AgentTool<string> = {
  execution: ['serial'],
  declaration: {
    type: 'function',
    name: 'load_chat_media',
    description: `Load images and videos from one exact Telegram message in retained chat history only when needed for the current request. Choose messageId from structured history, never guess it. Up to ${MAX_MODEL_INSPECTION_MEDIA} distinct items can be inspected per request. Use the returned media_id values for later media tools.`,
    parameters: {
      type: 'object',
      properties: {
        messageId: {
          type: 'integer',
          minimum: 1,
          description:
            'Exact Telegram message_id shown in recent history or returned by get_chat_history. Never invent a message id.',
        },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  execute: async (args) => {
    const { message, api, historyMessages } = requireToolContext()
    const chatId = message.chat?.id
    const getFile = api?.getFile?.bind(api)
    if (!chatId) throw new Error('No chat ID available')
    if (!getFile) throw new Error('Telegram media download is unavailable')

    try {
      const messageId = getMessageId(args.messageId)
      let sourceMessage = historyMessages.find(
        (historyMessage) => historyMessage.message_id === messageId,
      )
      if (!sourceMessage) {
        const history = await getRawHistory(chatId, message)
        sourceMessage = history.find(
          (historyMessage) => historyMessage.message_id === messageId,
        )
      }
      if (!sourceMessage) {
        throw new Error(
          `message_id ${messageId} is not available in retained chat history`,
        )
      }

      const refs = getMessageMediaRefs(sourceMessage).filter(
        (ref) => ref.mediaType === 'image' || ref.mediaType === 'video',
      )
      if (!refs.length) {
        throw new Error(
          `message_id ${messageId} contains no supported images or videos`,
        )
      }

      const media = await resolveMediaBuffers(refs, { getFile })
      if (!media.length) {
        throw new Error(
          `media from message_id ${messageId} could not be loaded`,
        )
      }

      const registered = registerToolMediaBuffers(
        media.map((item) => ({ ...item, origin: 'history' as const })),
      )
      const limitReachedMediaIds = queueModelInspectionMedia(registered)
      return registered
        .map(({ media: item, mediaId }) =>
          [
            `media_id=${mediaId}`,
            `message_id=${messageId}`,
            `type=${item.mediaType}`,
            `mime_type=${item.mimeType}`,
            limitReachedMediaIds.has(mediaId)
              ? `model_inspection=registered_but_not_shown reason=attachment_limit_reached limit=${MAX_MODEL_INSPECTION_MEDIA}`
              : 'model_inspection=available',
          ].join(' '),
        )
        .join('\n')
    } catch (error) {
      throw new Error(`Error loading chat media: ${getErrorMessage(error)}`)
    }
  },
}
