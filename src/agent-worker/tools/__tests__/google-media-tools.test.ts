import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import * as googleMedia from '../../services/google-media'
import { getCollectedResponses, runWithToolContext } from '../context'
import { generateMusicTool } from '../lyria-music.tool'
import { generateVideoTool } from '../omni-video.tool'
import type { MediaBuffer } from '@tg-bot/common'
import * as common from '@tg-bot/common'

const mockTimedCall = mock()

// Spies, not ReturnType<typeof mock>: Bun module mocks leak into later test files.
const mockGetLyriaRetryTimeoutMs = spyOn(googleMedia, 'getLyriaRetryTimeoutMs')
const mockGenerateOmniVideo = spyOn(googleMedia, 'generateOmniVideo')
const mockGenerateLyriaMusic = spyOn(googleMedia, 'generateLyriaMusic')
const mockPrepareOmniMedia = spyOn(googleMedia, 'prepareOmniMedia')
const mockShortenOmniVideos = spyOn(googleMedia, 'shortenOmniVideos')
const mockPrepareLyriaMedia = spyOn(googleMedia, 'prepareLyriaMedia')

const lyriaUnavailable = () =>
  new googleMedia.LyriaModelUnavailableError(undefined)

afterAll(() => {
  mock.restore()
})

const message = {
  chat: { id: 123 },
  message_id: 55,
} as Message

const requestImage: MediaBuffer = {
  buffer: Buffer.from('image'),
  mimeType: 'image/jpeg',
  mediaType: 'image',
}

const historyImage: MediaBuffer = {
  buffer: Buffer.from('history-image'),
  mimeType: 'image/jpeg',
  mediaType: 'image',
  origin: 'history',
}

const requestVideo: MediaBuffer = {
  buffer: Buffer.from('clip'),
  mimeType: 'video/mp4',
  mediaType: 'video',
}

describe('Google media agent tools', () => {
  beforeEach(() => {
    mockGenerateOmniVideo.mockReset()
    mockGenerateOmniVideo.mockResolvedValue({
      buffer: Buffer.from('video'),
      mimeType: 'video/mp4',
    })
    mockGenerateLyriaMusic.mockReset()
    mockGenerateLyriaMusic.mockResolvedValue({
      buffer: Buffer.from('music'),
      mimeType: 'audio/mpeg',
      text: '[Verse]\nhello',
    })
    mockPrepareOmniMedia.mockClear()
    mockPrepareOmniMedia.mockImplementation((media) => media ?? [])
    mockShortenOmniVideos.mockClear()
    mockShortenOmniVideos.mockImplementation(async (media) => media)

    mockGetLyriaRetryTimeoutMs.mockClear()
    mockGetLyriaRetryTimeoutMs.mockReturnValue(300_000)
    mockPrepareLyriaMedia.mockClear()
    mockPrepareLyriaMedia.mockImplementation((media) => media ?? [])
  })

  test('allows longer music generation without changing the video budget', () => {
    // The video tool also budgets for trimming a long input clip.
    expect(generateVideoTool.timeoutMs).toBe(230_000)
    expect(generateMusicTool.timeoutMs).toBe(310_000)
  })

  test('uses current media but not history media by default', async () => {
    const responses = await runWithToolContext(
      message,
      [requestImage, historyImage],
      async () => {
        await generateVideoTool.execute({
          prompt: 'Neon fox',
          caption: 'Неоновая лиса мчится сквозь снежную ночь.',
          durationSeconds: 5,
        })
        return getCollectedResponses()
      },
    )

    expect(mockGenerateOmniVideo).toHaveBeenCalledWith({
      prompt: 'Neon fox',
      durationSeconds: 5,
      aspectRatio: '9:16',
      media: [requestImage],
    })
    expect(mockPrepareOmniMedia).toHaveBeenCalledWith([requestImage], false)
    expect(responses).toEqual([
      expect.objectContaining({
        type: 'video',
        buffer: Buffer.from('video'),
        fileName: 'omni-video.mp4',
        caption: 'Неоновая лиса мчится сквозь снежную ночь.',
      }),
    ])
  })

  test('edits a selected video and clamps the requested duration', async () => {
    await runWithToolContext(message, [requestVideo], () =>
      generateVideoTool.execute({
        prompt: 'Make it anime. Keep everything else the same.',
        caption: 'Видео в аниме-стиле.',
        durationSeconds: 30,
      }),
    )

    expect(mockGenerateOmniVideo).toHaveBeenCalledWith({
      prompt: 'Make it anime. Keep everything else the same.',
      durationSeconds: 15,
      aspectRatio: '9:16',
      media: [requestVideo],
    })
    expect(mockPrepareOmniMedia).toHaveBeenCalledWith([requestVideo], false)
  })

  test('follows the orientation of the selected media', async () => {
    const landscapeImage: MediaBuffer = {
      ...requestImage,
      width: 1280,
      height: 720,
    }

    await runWithToolContext(message, [landscapeImage], () =>
      generateVideoTool.execute({
        prompt: 'Animate this photo',
        caption: 'Фото оживает.',
      }),
    )
    expect(mockGenerateOmniVideo).toHaveBeenCalledWith(
      expect.objectContaining({ aspectRatio: '16:9' }),
    )

    await runWithToolContext(
      message,
      [{ ...requestVideo, width: 720, height: 1280 }],
      () =>
        generateVideoTool.execute({
          prompt: 'Continue the scene',
          caption: 'Сцена продолжается.',
        }),
    )
    expect(mockGenerateOmniVideo).toHaveBeenLastCalledWith(
      expect.objectContaining({ aspectRatio: '9:16' }),
    )
  })

  test('discloses a rebuilt video in the caption', async () => {
    mockGenerateOmniVideo.mockResolvedValue({
      buffer: Buffer.from('video'),
      mimeType: 'video/mp4',
      fromFrames: true,
    })

    const responses = await runWithToolContext(
      message,
      [requestVideo],
      async () => {
        await generateVideoTool.execute({
          prompt: 'Continue the scene',
          caption: 'Машина едет ночью.',
          frameFallbackNote: 'Собрал по двум кадрам твоего видео.',
        })
        return getCollectedResponses()
      },
    )

    // A terminal tool ends the loop, so the note has to ride the caption.
    expect(responses[0]).toEqual(
      expect.objectContaining({
        caption: 'Машина едет ночью.\n\nСобрал по двум кадрам твоего видео.',
      }),
    )
  })

  test('falls back to its own note when the model gave none', async () => {
    mockGenerateOmniVideo.mockResolvedValue({
      buffer: Buffer.from('video'),
      mimeType: 'video/mp4',
      fromFrames: true,
    })

    const responses = await runWithToolContext(
      message,
      [requestVideo],
      async () => {
        await generateVideoTool.execute({
          prompt: 'Continue the scene',
          caption: 'A car at night.',
        })
        return getCollectedResponses()
      },
    )

    expect(responses[0]).toEqual(
      expect.objectContaining({
        caption: expect.stringContaining(
          'Rebuilt from the first and last frame',
        ),
      }),
    )
  })

  test('crops a trimmed input video to the orientation it will generate', async () => {
    await runWithToolContext(message, [requestVideo], () =>
      generateVideoTool.execute({
        prompt: 'Continue the scene',
        caption: 'Сцена продолжается.',
        aspectRatio: '16:9',
      }),
    )

    expect(mockShortenOmniVideos).toHaveBeenCalledWith([requestVideo], '16:9')
  })

  test('keeps an explicitly requested orientation and the vertical default', async () => {
    const landscapeImage: MediaBuffer = {
      ...requestImage,
      width: 1280,
      height: 720,
    }

    await runWithToolContext(message, [landscapeImage], () =>
      generateVideoTool.execute({
        prompt: 'Animate this photo vertically',
        caption: 'Вертикальное видео.',
        aspectRatio: '9:16',
      }),
    )
    expect(mockGenerateOmniVideo).toHaveBeenCalledWith(
      expect.objectContaining({ aspectRatio: '9:16' }),
    )

    await runWithToolContext(message, [], () =>
      generateVideoTool.execute({
        prompt: 'Ocean at sunset',
        caption: 'Океан',
      }),
    )
    expect(mockGenerateOmniVideo).toHaveBeenLastCalledWith(
      expect.objectContaining({ aspectRatio: '9:16' }),
    )
  })

  test('defaults to an 8-second clip', async () => {
    await runWithToolContext(message, [], () =>
      generateVideoTool.execute({
        prompt: 'Ocean at sunset',
        caption: 'Океан',
      }),
    )

    expect(mockGenerateOmniVideo).toHaveBeenCalledWith(
      expect.objectContaining({ durationSeconds: 8 }),
    )
  })

  test('delivers /lyriapro as a Lyria 4 song with optional lyrics', async () => {
    const responses = await runWithToolContext(
      message,
      [requestImage, historyImage],
      async () => {
        await generateMusicTool.execute({
          prompt: 'A full synth-pop song',
          title: 'Город после полуночи',
          caption: 'Меланхоличный синти-поп о ночном городе.',
          includeLyrics: true,
          mediaIds: [],
        })
        return getCollectedResponses()
      },
      undefined,
      'lyriapro',
    )

    expect(mockGenerateLyriaMusic).toHaveBeenCalledWith({
      prompt: 'A full synth-pop song',
      model: 'lyria-4',
      media: [],
    })
    expect(responses).toEqual([
      expect.objectContaining({
        type: 'audio',
        buffer: Buffer.from('music'),
        fileName: 'lyria-song.mp3',
        title: 'Город после полуночи',
        caption: 'Меланхоличный синти-поп о ночном городе.',
        delivery: 'audio',
      }),
      { type: 'text', text: '[Verse]\nhello' },
    ])
  })

  test('uses Lyria 4 and voice delivery for chat requests regardless of a mode argument', async () => {
    const responses = await runWithToolContext(message, [], async () => {
      await generateMusicTool.execute({
        prompt: 'A full-length multi-section synth-pop song',
        title: 'Neon Night',
        caption: 'A sweeping synth-pop track.',
        mode: 'pro',
      })
      return getCollectedResponses()
    })

    expect(mockGenerateLyriaMusic).toHaveBeenCalledWith({
      prompt: 'A full-length multi-section synth-pop song',
      model: 'lyria-4',
      media: [],
    })
    expect(responses).toEqual([
      expect.objectContaining({
        type: 'audio',
        fileName: 'lyria-clip.mp3',
        delivery: 'voice',
      }),
    ])
  })

  test('uses Lyria 4 for /lyria without selecting history images by default', async () => {
    await runWithToolContext(
      message,
      [historyImage],
      () => generateMusicTool.execute({ prompt: 'A 45-second piano clip' }),
      undefined,
      'lyria',
    )
    expect(mockGenerateLyriaMusic).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'lyria-4', media: [] }),
    )
  })

  test.each(['lyria', 'lyriapro'])(
    'sends images directly to Lyria 3.5 for /%s without a duplicate fallback',
    async (command) => {
      mockGenerateLyriaMusic.mockRejectedValueOnce(lyriaUnavailable())
      await expect(
        runWithToolContext(
          message,
          [requestImage, historyImage],
          () =>
            generateMusicTool.execute({
              prompt: 'Music for the older image',
              mediaIds: [2],
            }),
          undefined,
          command,
        ),
      ).rejects.toThrow('Lyria model is not available')
      expect(mockGenerateLyriaMusic).toHaveBeenCalledTimes(1)
      expect(mockGenerateLyriaMusic).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'lyria-3.5', media: [historyImage] }),
      )
    },
  )

  test('bills a fallback generation to the model that actually ran', async () => {
    mockTimedCall.mockClear()
    const timedCall = spyOn(common, 'timedCall').mockImplementation(
      (options, fn) => {
        mockTimedCall(options)
        return fn()
      },
    )
    mockGenerateLyriaMusic
      .mockRejectedValueOnce(lyriaUnavailable())
      .mockResolvedValueOnce({
        buffer: Buffer.from('music'),
        mimeType: 'audio/mpeg',
        text: '[Verse]\nhello',
      })

    const responses = await runWithToolContext(message, [], async () => {
      await generateMusicTool.execute({
        prompt: 'A synth-pop song',
        title: 'Neon Night',
        caption: 'A sweeping synth-pop track.',
      })
      return getCollectedResponses()
    })

    expect(mockGenerateLyriaMusic).toHaveBeenCalledTimes(2)
    expect(mockGenerateLyriaMusic.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ model: 'lyria-4' }),
    )
    expect(mockGenerateLyriaMusic.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ model: 'lyria-3.5' }),
    )

    const modelCalls = mockTimedCall.mock.calls
      .map(([options]) => options as Record<string, unknown>)
      .filter((options) => options.name === 'music_generation')
    expect(modelCalls).toEqual([
      expect.objectContaining({ model: 'google/lyria-4' }),
      expect.objectContaining({
        model: 'google/lyria-3.5',
        fallbackFrom: 'google/lyria-4',
      }),
    ])
    expect(modelCalls[0]?.fallbackFrom).toBeUndefined()
    expect(responses).toEqual([
      expect.objectContaining({ type: 'audio', fileName: 'lyria-clip.mp3' }),
    ])
    timedCall.mockRestore()
  })

  test('caps the fallback generation with the time the tool has left', async () => {
    mockGetLyriaRetryTimeoutMs.mockReturnValue(90_000)
    mockGenerateLyriaMusic
      .mockRejectedValueOnce(lyriaUnavailable())
      .mockResolvedValueOnce({
        buffer: Buffer.from('music'),
        mimeType: 'audio/mpeg',
      })

    await runWithToolContext(message, [], () =>
      generateMusicTool.execute({
        prompt: 'A synth-pop song',
        title: 'Neon Night',
        caption: 'A sweeping synth-pop track.',
      }),
    )

    expect(mockGenerateLyriaMusic.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ timeoutMs: undefined }),
    )
    expect(mockGenerateLyriaMusic.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ model: 'lyria-3.5', timeoutMs: 90_000 }),
    )
  })

  test('skips a fallback the tool timeout would discard anyway', async () => {
    mockGetLyriaRetryTimeoutMs.mockReturnValue(9_000)
    mockGenerateLyriaMusic.mockRejectedValue(lyriaUnavailable())

    await expect(
      runWithToolContext(message, [], () =>
        generateMusicTool.execute({
          prompt: 'A synth-pop song',
          title: 'Neon Night',
          caption: 'A sweeping synth-pop track.',
        }),
      ),
    ).rejects.toThrow('Error generating music')
    expect(mockGenerateLyriaMusic).toHaveBeenCalledTimes(1)
  })

  test('hands a refused prompt back for a rewrite and frees the result slot', async () => {
    mockGenerateLyriaMusic.mockRejectedValueOnce(
      new googleMedia.LyriaPromptRefusedError(
        'Input blocked: The prompt contains sensitive words.',
      ),
    )

    const responses = await runWithToolContext(message, [], async () => {
      const refusal = generateMusicTool.execute({
        prompt: 'Битбокс с хуком «Вадя терминатор»',
        title: 'Вадя терминатор',
        caption: 'Убойный битбокс.',
      })
      await expect(refusal).rejects.toThrow(
        "Google's content filter refused this music prompt, so no track was delivered: Input blocked: The prompt contains sensitive words.",
      )
      await expect(refusal).rejects.toThrow(
        'call generate_music_with_lyria again now',
      )
      expect(getCollectedResponses()).toEqual([])

      await expect(
        generateMusicTool.execute({
          prompt: 'Битбокс с хуком «Вадя железный боец»',
          title: 'Вадя железный боец',
          caption:
            'Убойный битбокс. «Терминатора» фильтр не пропустил, сделал «железного бойца».',
        }),
      ).resolves.toBe('Generated track: Вадя железный боец')
      return getCollectedResponses()
    })

    expect(mockGenerateLyriaMusic).toHaveBeenCalledTimes(2)
    expect(responses).toEqual([
      expect.objectContaining({
        type: 'audio',
        delivery: 'voice',
        caption:
          'Убойный битбокс. «Терминатора» фильтр не пропустил, сделал «железного бойца».',
      }),
    ])
  })

  test('keeps the result slot after a failure that is not a prompt refusal', async () => {
    mockGenerateLyriaMusic.mockRejectedValueOnce(
      new Error('Google media generation failed (HTTP 500): Internal error'),
    )

    await runWithToolContext(message, [], async () => {
      await expect(
        generateMusicTool.execute({ prompt: 'A synth-pop song' }),
      ).rejects.toThrow('Internal error')
      await expect(
        generateMusicTool.execute({ prompt: 'A synth-pop song' }),
      ).rejects.toThrow(
        'Only one generated media result can be created per request',
      )
    })

    expect(mockGenerateLyriaMusic).toHaveBeenCalledTimes(1)
  })

  test('uses exact history media only when the model selects its media_id', async () => {
    await runWithToolContext(message, [requestImage, historyImage], () =>
      generateVideoTool.execute({
        prompt: 'Animate the older photo',
        caption: 'Старая фотография оживает.',
        mediaIds: [2],
      }),
    )

    expect(mockGenerateOmniVideo).toHaveBeenCalledWith(
      expect.objectContaining({ durationSeconds: 8, media: [historyImage] }),
    )
    expect(mockPrepareOmniMedia).toHaveBeenCalledWith([historyImage], true)
  })

  test('does not expose technical prompts as missing metadata', async () => {
    const videoResponses = await runWithToolContext(message, [], async () => {
      await generateVideoTool.execute({ prompt: 'technical video prompt' })
      return getCollectedResponses()
    })
    const musicResponses = await runWithToolContext(message, [], async () => {
      await generateMusicTool.execute({ prompt: 'technical music prompt' })
      return getCollectedResponses()
    })

    expect(videoResponses[0]).toEqual(
      expect.objectContaining({ caption: undefined }),
    )
    expect(musicResponses[0]).toEqual(
      expect.objectContaining({
        title: undefined,
        caption: undefined,
        delivery: 'voice',
      }),
    )
  })

  test('rejects a second generated media tool while the first is running', async () => {
    await runWithToolContext(message, [], async () => {
      const videoPromise = generateVideoTool.execute({
        prompt: 'Neon fox',
        caption: 'A running fox',
      })

      await expect(
        generateMusicTool.execute({
          prompt: 'Neon fox soundtrack',
          title: 'Night Run',
          caption: 'A fast synth track',
        }),
      ).rejects.toThrow(
        'Only one generated media result can be created per request',
      )
      await videoPromise
    })

    expect(mockGenerateOmniVideo).toHaveBeenCalledTimes(1)
    expect(mockGenerateLyriaMusic).not.toHaveBeenCalled()
  })

  test('does not start another generated media tool after a failure', async () => {
    mockGenerateOmniVideo.mockRejectedValueOnce(new Error('Omni failed'))

    await runWithToolContext(message, [], async () => {
      await expect(
        generateVideoTool.execute({ prompt: 'Failing video' }),
      ).rejects.toThrow('Omni failed')
      await expect(
        generateMusicTool.execute({ prompt: 'Try music instead' }),
      ).rejects.toThrow(
        'Only one generated media result can be created per request',
      )
    })

    expect(mockGenerateOmniVideo).toHaveBeenCalledTimes(1)
    expect(mockGenerateLyriaMusic).not.toHaveBeenCalled()
  })

  test('rejects invalid selected media before claiming the result slot', async () => {
    mockPrepareOmniMedia.mockImplementationOnce(() => {
      throw new Error(
        'Gemini Omni Flash selected media exceeds the 14 MiB raw inline limit',
      )
    })

    await runWithToolContext(message, [requestImage], async () => {
      await expect(
        generateVideoTool.execute({
          prompt: 'Animate this',
          caption: 'Animation',
          mediaIds: [1],
        }),
      ).rejects.toThrow('selected media exceeds the 14 MiB raw inline limit')

      await expect(
        generateMusicTool.execute({
          prompt: 'Soundtrack',
          title: 'Afterward',
          caption: 'A soundtrack',
          mediaIds: [],
        }),
      ).resolves.toBe('Generated track: Afterward')
    })

    expect(mockGenerateOmniVideo).not.toHaveBeenCalled()
    expect(mockGenerateLyriaMusic).toHaveBeenCalledTimes(1)
  })
})
