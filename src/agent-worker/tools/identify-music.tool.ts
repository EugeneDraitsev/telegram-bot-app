import { recognizeMusic } from '../services/music-recognition'
import type { AgentTool } from '../types'
import { requireToolContext } from './context'
import { selectMediaForTool } from './media-selection'
import { logger } from '@tg-bot/common'

export const identifyMusicTool: AgentTool<string> = {
  execution: ['serial'],
  declaration: {
    type: 'function',
    name: 'identify_music',
    description:
      'Name the song that plays in a video or voice recording by matching its audio against Shazam. Use it when the user asks what music, song or track is playing. It compares the sound itself, so it also works without lyrics.',
    parameters: {
      type: 'object',
      properties: {
        mediaId: {
          type: 'integer',
          minimum: 1,
          description:
            'media_id of one recording. Omit it when the current message, reply or album has only one. Load a historical video with load_chat_media first.',
        },
      },
      additionalProperties: false,
    },
  },
  execute: async ({ mediaId }) => {
    const { media } = selectMediaForTool(
      requireToolContext().mediaBuffers,
      mediaId === undefined ? undefined : [mediaId],
      ['audio', 'video'],
    )
    const [recording] = media
    if (!recording) throw new Error('No recording is attached to this request')
    if (media.length > 1) {
      throw new Error('Several recordings are attached. Pass one mediaId.')
    }

    let match
    try {
      match = await recognizeMusic(recording)
    } catch (error) {
      logger.warn({ error }, 'music.recognition_failed')
      throw new Error(
        'Music recognition failed: the recording has no readable audio or the service is unavailable. The track is unknown.',
      )
    }
    if (!match) {
      return 'No reliable audio match. The track is unknown: it can be a remix, a cover, slowed down, too short or hidden under speech.'
    }
    const percent = Math.round((match.speed - 1) * 100)
    return [
      `Audio match: ${match.track}.`,
      percent
        ? `The recording plays it about ${Math.abs(percent)}% ${percent > 0 ? 'faster' : 'slower'} than the original.`
        : '',
    ]
      .join(' ')
      .trim()
  },
}
