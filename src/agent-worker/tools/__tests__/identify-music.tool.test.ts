import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import * as recognition from '../../services/music-recognition'
import { runWithToolContext } from '../context'
import { identifyMusicTool } from '../identify-music.tool'
import type { MediaBuffer } from '@tg-bot/common'
import * as common from '@tg-bot/common'

const message = { chat: { id: 1 }, message_id: 1 } as Message
const video: MediaBuffer = {
  buffer: Buffer.from('forwarded'),
  mimeType: 'video/mp4',
  mediaType: 'video',
  context: { relation: 'reply-target', messageId: 9 },
}
const image: MediaBuffer = {
  buffer: Buffer.from('image'),
  mimeType: 'image/jpeg',
  mediaType: 'image',
}
const old: MediaBuffer = { ...video, origin: 'history' }
const run = (media: MediaBuffer[], args = {}) =>
  runWithToolContext(message, media, () => identifyMusicTool.execute(args))

afterEach(() => mock.restore())

test('identifies the forwarded video and reports how fast it plays', async () => {
  const recognize = spyOn(recognition, 'recognizeMusic')
    .mockResolvedValueOnce({ track: 'A — B', speed: 1.119 })
    .mockResolvedValueOnce({ track: 'A — B', speed: 1.0002 })
  await expect(run([image, video, old])).resolves.toBe(
    'Audio match: A — B. The recording plays it about 12% faster than the original.',
  )
  await expect(run([image, video, old], { mediaId: 3 })).resolves.toBe(
    'Audio match: A — B.',
  )
  expect(recognize.mock.calls).toEqual([[video], [old]])
})

test('never presents a missing match or a failure as a track', async () => {
  const warn = spyOn(common.logger, 'warn').mockImplementation(() => {})
  spyOn(recognition, 'recognizeMusic')
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('Shazam request failed'))
  await expect(run([video])).resolves.toContain('The track is unknown')
  await expect(run([video])).rejects.toThrow('The track is unknown')
  expect(warn).toHaveBeenCalledTimes(1)
})

test('needs exactly one recording', async () => {
  const recognize = spyOn(recognition, 'recognizeMusic')
  await expect(run([image, old])).rejects.toThrow('No recording')
  await expect(run([video, video])).rejects.toThrow('Pass one mediaId')
  await expect(run([image], { mediaId: 1 })).rejects.toThrow('is image')
  expect(recognize).not.toHaveBeenCalled()
})
