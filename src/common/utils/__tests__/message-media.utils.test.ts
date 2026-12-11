import type { Message } from 'grammy/types'

import { collectMediaFileRefs } from '..'

describe('collectMediaFileRefs', () => {
  test('collects photo as image media ref', () => {
    const message = {
      photo: [
        { file_id: 'p_small', width: 100, height: 100, file_unique_id: 'p' },
        { file_id: 'p_big', width: 1000, height: 1000, file_unique_id: 'p' },
      ],
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      {
        fileId: 'p_big',
        fileUniqueId: 'p',
        mimeType: 'image/jpeg',
        mediaType: 'image',
        width: 1000,
        height: 1000,
      },
    ])
  })

  test('collects document with image mime type', () => {
    const message = {
      document: { file_id: 'doc_1', mime_type: 'image/png' },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      { fileId: 'doc_1', mimeType: 'image/png', mediaType: 'image' },
    ])
  })

  test('ignores document with non-image mime type', () => {
    const message = {
      document: { file_id: 'doc_pdf', mime_type: 'application/pdf' },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([])
  })

  test('collects voice message', () => {
    const message = {
      voice: { file_id: 'voice_1', mime_type: 'audio/ogg' },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      { fileId: 'voice_1', mimeType: 'audio/ogg', mediaType: 'audio' },
    ])
  })

  test('collects video', () => {
    const message = {
      video: { file_id: 'video_1', mime_type: 'video/mp4' },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      { fileId: 'video_1', mimeType: 'video/mp4', mediaType: 'video' },
    ])
  })

  test('finds video files and recordings in nested rich posts, deduplicating mirrors', () => {
    const message = {
      document: { file_id: 'file', mime_type: 'video/mp4' },
      reply_to_message: {
        rich_message: {
          blocks: [
            {
              type: 'collage',
              blocks: [
                { type: 'video', video: { file_id: 'file' } },
                { type: 'video', video: { file_id: 'clip', duration: 7 } },
              ],
            },
            { type: 'voice_note', voice_note: { file_id: 'note' } },
          ],
        },
      },
    } as unknown as Message
    expect(collectMediaFileRefs(message)).toEqual([
      { fileId: 'file', mimeType: 'video/mp4', mediaType: 'video' },
      {
        fileId: 'clip',
        mimeType: 'video/mp4',
        mediaType: 'video',
        durationSeconds: 7,
      },
      { fileId: 'note', mimeType: 'audio/ogg', mediaType: 'audio' },
    ])
  })

  test('collects a GIF animation as editable video', () => {
    const message = {
      animation: {
        file_id: 'gif_1',
        file_unique_id: 'gif-unique',
        mime_type: 'video/mp4',
        width: 480,
        height: 270,
        duration: 4,
      },
      // Telegram mirrors animations into document for backward compatibility
      document: {
        file_id: 'gif_1',
        file_unique_id: 'gif-unique',
        mime_type: 'video/mp4',
      },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      {
        fileId: 'gif_1',
        fileUniqueId: 'gif-unique',
        mimeType: 'video/mp4',
        mediaType: 'video',
        width: 480,
        height: 270,
        durationSeconds: 4,
      },
    ])
  })

  // A genuine .gif stays visible to the chat model; Omni rejects it later.
  test('keeps a genuine .gif animation as a single image ref', () => {
    const message = {
      animation: {
        file_id: 'gif_2',
        file_unique_id: 'gif-2-unique',
        mime_type: 'image/gif',
      },
      document: {
        file_id: 'gif_2',
        file_unique_id: 'gif-2-unique',
        mime_type: 'image/gif',
      },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      {
        fileId: 'gif_2',
        fileUniqueId: 'gif-2-unique',
        mimeType: 'image/gif',
        mediaType: 'image',
      },
    ])
  })

  test('collects raster sticker as image/webp', () => {
    const message = {
      sticker: { file_id: 'sticker_raster' },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      { fileId: 'sticker_raster', mimeType: 'image/webp', mediaType: 'image' },
    ])
  })

  test('collects video sticker as video/webm', () => {
    const message = {
      sticker: { file_id: 'sticker_video', is_video: true },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      { fileId: 'sticker_video', mimeType: 'video/webm', mediaType: 'video' },
    ])
  })

  test('skips animated sticker', () => {
    const message = {
      sticker: { file_id: 'sticker_animated', is_animated: true },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([])
  })

  test('returns initialRefs for undefined message', () => {
    const refs = collectMediaFileRefs(undefined)
    expect(refs).toEqual([])
  })

  test('collects video_note', () => {
    const message = {
      video_note: { file_id: 'vnote_1' },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      { fileId: 'vnote_1', mimeType: 'video/mp4', mediaType: 'video' },
    ])
  })

  test('collects media from reply_to_message', () => {
    const message = {
      reply_to_message: {
        voice: { file_id: 'reply_voice', mime_type: 'audio/ogg' },
      },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toEqual([
      { fileId: 'reply_voice', mimeType: 'audio/ogg', mediaType: 'audio' },
    ])
  })

  test('deduplicates by fileId', () => {
    const message = {
      video: { file_id: 'same_id', mime_type: 'video/mp4' },
      reply_to_message: {
        video: { file_id: 'same_id', mime_type: 'video/mp4' },
      },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toHaveLength(1)
  })

  test('collects multiple media types from one message', () => {
    const message = {
      photo: [
        { file_id: 'photo_1', width: 800, height: 600, file_unique_id: 'ph' },
      ],
      voice: { file_id: 'voice_1', mime_type: 'audio/ogg' },
      reply_to_message: {
        video: { file_id: 'video_1', mime_type: 'video/mp4' },
      },
    } as unknown as Message

    const refs = collectMediaFileRefs(message)
    expect(refs).toHaveLength(3)
    expect(refs.map((r) => r.mediaType).sort()).toEqual([
      'audio',
      'image',
      'video',
    ])
  })
})
