import type { ModelMessage, UserModelMessage } from 'ai'
import type { Message } from 'grammy/types'

import { inspectRecording } from '../services/recording-understanding'
import type { RegisteredToolMedia } from '../tools/context'
import {
  getCommandMediaRefs,
  getMessageContextText,
  getMessageText,
  type getMultimodalMediaData,
  getQuoteText,
  type MediaBuffer,
  type MediaMessageContext,
} from '@tg-bot/common'

type UserContentPart = Exclude<UserModelMessage['content'], string>[number]

function pushImageContent(parts: UserContentPart[], media: MediaBuffer) {
  parts.push({
    type: 'image',
    image: media.buffer,
    mediaType: media.mimeType,
  })
}

type RequestMedia = MediaBuffer & { transcript?: string }

function getMediaGroupKey(media: MediaBuffer, index: number): string {
  const context = media.context
  if (context?.messageId !== undefined) {
    return `${context.relation}:${context.messageId}`
  }
  return `media-${index}-${media.label || media.origin || 'request'}`
}

function formatMessageContext(
  context: MediaMessageContext | undefined,
  media: MediaBuffer,
): string {
  if (!context) {
    return [
      `MESSAGE_CONTEXT relation=${media.origin === 'history' ? 'history-message' : 'request-media'}`,
      media.label ? `label=${JSON.stringify(media.label)}` : undefined,
    ]
      .filter(Boolean)
      .join('\n')
  }

  return [
    `MESSAGE_CONTEXT relation=${context.relation}`,
    context.messageId === undefined
      ? undefined
      : `message_id=${context.messageId}`,
    context.text ? `text=${JSON.stringify(context.text)}` : undefined,
    context.author ? `author=${JSON.stringify(context.author)}` : undefined,
    context.referencedByMessageId === undefined
      ? undefined
      : `referenced_by_message_id=${context.referencedByMessageId}`,
    context.referencedByText
      ? `referenced_by_text=${JSON.stringify(context.referencedByText)}`
      : undefined,
    context.referencedByAuthor
      ? `referenced_by_author=${JSON.stringify(context.referencedByAuthor)}`
      : undefined,
  ]
    .filter(Boolean)
    .join('\n')
}

function buildMediaParts(
  indexedMedia: Array<{ media: RequestMedia; mediaId: number }>,
): UserContentPart[] {
  const parts: UserContentPart[] = []
  const mediaGroups = new Map<string, typeof indexedMedia>()
  for (const item of indexedMedia) {
    const key = getMediaGroupKey(item.media, item.mediaId)
    mediaGroups.set(key, [...(mediaGroups.get(key) ?? []), item])
  }

  if (indexedMedia.length) {
    parts.push({
      type: 'text',
      text: 'MEDIA_CONTEXT: each MEDIA belongs to the MESSAGE_CONTEXT immediately above it. Use media_id when a generation tool asks which media to use.',
    })
  }

  for (const group of mediaGroups.values()) {
    const first = group[0]
    if (!first) continue
    parts.push({
      type: 'text',
      text: formatMessageContext(first.media.context, first.media),
    })

    for (const { media, mediaId } of group) {
      parts.push({
        type: 'text',
        text: [
          `MEDIA media_id=${mediaId} type=${media.mediaType} mime_type=${media.mimeType}`,
          media.label ? `label=${JSON.stringify(media.label)}` : undefined,
        ]
          .filter(Boolean)
          .join('\n'),
      })
      if (media.mediaType === 'image') {
        pushImageContent(parts, media)
      } else if (media.mediaType === 'audio') {
        parts.push({
          type: 'text',
          text: media.transcript
            ? `Voice transcript: ${JSON.stringify(media.transcript)}`
            : 'Voice transcript unavailable. Ask for the missing words if needed.',
        })
      } else {
        parts.push({
          type: 'text',
          text: media.transcript
            ? `Video observations and speech: ${JSON.stringify(media.transcript)}`
            : 'Video inspection unavailable. Do not guess its contents. The original is still available to media-generation tools.',
        })
      }
    }
  }

  return parts
}

export function buildInitialInput(
  message: Message,
  textContent: string,
  mediaBuffers: RequestMedia[] | undefined,
  mediaRefs = getCommandMediaRefs(message),
): ModelMessage[] {
  const indexedMedia = (mediaBuffers ?? [])
    .map((media, index) => ({ media, mediaId: index + 1 }))
    .filter(({ media }) => media.origin !== 'history')
  const parts = buildMediaParts(indexedMedia)
  const hasReplyMedia = indexedMedia.some(
    ({ media }) => media.context?.relation === 'reply-target',
  )
  const quote = getQuoteText(message)
  if (message.reply_to_message && !hasReplyMedia && !quote) {
    const replyText = getMessageContextText(message.reply_to_message)
    const replyId = message.reply_to_message.message_id
    const replyLabel =
      typeof replyId === 'number'
        ? `Telegram reply target message_id=${replyId}`
        : 'Telegram reply target'

    parts.push({
      type: 'text',
      text: `${replyLabel}: ${replyText || '[No message text]'}`,
    })
  }

  const missing = mediaRefs.filter(
    (ref) => !indexedMedia.some(({ media }) => media.fileId === ref.fileId),
  )
  for (const ref of missing) {
    const kind = ref.mediaType === 'image' ? 'Image' : 'Recording'
    parts.push({
      type: 'text',
      text: `${kind} download unavailable: type=${ref.mediaType} relation=${ref.context?.relation ?? 'unknown'} message_id=${ref.context?.messageId ?? 'unknown'}. Tell the user if this limits the answer. Do not guess its contents or substitute another file.`,
    })
  }

  // The full reply target is in the context. Keep the selection beside the question.
  if (quote) {
    parts.push({
      type: 'text',
      text: `SELECTED_QUOTE: ${JSON.stringify(quote)}`,
    })
  }

  // The actual command is in the context. Leave its intent to the agent.
  const request = textContent.trim() ? textContent : '[No additional text]'
  parts.push({ type: 'text', text: `CURRENT_USER_REQUEST:\n${request}` })

  return [{ role: 'user', content: parts }]
}

export type LoadMedia = () => ReturnType<typeof getMultimodalMediaData>

/** Keep the same media ids, inspection deadline and command checks on later rounds. */
export function createMediaLoader({
  message,
  mediaBuffers,
  loadMedia,
  workerDeadline,
  allowCommand,
}: {
  message: Message
  mediaBuffers?: MediaBuffer[]
  loadMedia?: LoadMedia
  workerDeadline: number
  allowCommand?: (notes: string[]) => Promise<boolean>
}) {
  const request =
    getMessageText(message) || getMessageText(message.reply_to_message)
  const prepareMedia = async (
    media: MediaBuffer[],
    selectedHistory = false,
  ) => {
    const prepared: RequestMedia[] = []
    // Inspect each deduplicated attachment once, in small batches for albums.
    const batchSize = 3
    for (let offset = 0; offset < media.length; offset += batchSize) {
      const batch = media.slice(offset, offset + batchSize)
      const items = await Promise.all(
        batch.map(async (item): Promise<RequestMedia> => {
          if (
            item.mediaType === 'image' ||
            (item.origin === 'history' && !selectedHistory)
          )
            return item
          return {
            ...item,
            transcript: await inspectRecording(item, request, workerDeadline),
          }
        }),
      )
      prepared.push(...items)
    }
    if (allowCommand) {
      const notes = prepared.flatMap((media) =>
        media.transcript
          ? [
              `${formatMessageContext(media.context, media)}\n${media.transcript}`,
            ]
          : [],
      )
      if (notes.length && !(await allowCommand(notes))) return undefined
    }
    return prepared
  }

  return {
    async loadRequest() {
      const loaded =
        !mediaBuffers && loadMedia
          ? await loadMedia()
          : {
              mediaRefs: getCommandMediaRefs(message),
              mediaBuffers: mediaBuffers ?? [],
            }
      const buffers = await prepareMedia(loaded.mediaBuffers)
      return buffers && { refs: loaded.mediaRefs, buffers }
    },
    async prepareHistory(
      selected: RegisteredToolMedia[],
    ): Promise<ModelMessage | undefined> {
      const prepared = await prepareMedia(
        selected.map(({ media }) => media),
        true,
      )
      if (!prepared) return undefined
      const content = buildMediaParts(
        selected.map(({ mediaId }, index) => ({
          mediaId,
          media: prepared[index],
        })),
      )
      return { role: 'user', content }
    },
  }
}
