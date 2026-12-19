import type { Message } from 'grammy/types'

import { prepareAgentCommandMessage } from '../commands'

describe('prepareAgentCommandMessage', () => {
  test.each(['e', 'ee', 'ge', 'gp', 'de'])(
    'turns /%s into an explicit image request',
    (commandName) => {
      const message = { text: 'a red fox' } as never

      expect(prepareAgentCommandMessage(message, commandName)).toEqual<
        Partial<Message>
      >({
        text: 'Generate or edit an image for this request:\na red fox',
      })
    },
  )

  test('preserves caption-based media commands', () => {
    const photo = [{ file_id: 'p', file_unique_id: 'u', width: 1, height: 1 }]
    const message = { caption: 'make it blue', photo } as Message

    expect(prepareAgentCommandMessage(message, 'e')).toEqual<Partial<Message>>({
      caption: 'Generate or edit an image for this request:\nmake it blue',
      photo,
    })
  })

  test('does not rewrite text commands', () => {
    const message = { text: 'explain this' } as never

    expect(prepareAgentCommandMessage(message, 'o')).toBe(message)
  })

  test.each([
    [
      'omni',
      'Generate, animate, edit, or continue a video for this request with the generate_video_with_omni tool. Default to an 8-second vertical video with native audio unless the user specifies another 3-15 second duration or another aspect ratio',
    ],
    [
      'lyria',
      'Generate a music clip of about 45 seconds for this request with the generate_music_with_lyria tool',
    ],
    [
      'lyriapro',
      'Use /lyriapro mode to generate a full-length structured song with the generate_music_with_lyria tool',
    ],
    [
      'gif',
      'Generate an animated GIF for this request with the generate_gif tool',
    ],
  ])('turns /%s into an explicit media request', (commandName, instruction) => {
    const message = { text: 'neon cats' } as never

    expect(prepareAgentCommandMessage(message, commandName)).toEqual<
      Partial<Message>
    >({
      text: `${instruction}:\nneon cats`,
    })
  })

  test('makes an empty /omni command use replied-to media', () => {
    const message = { text: '' } as never

    expect(prepareAgentCommandMessage(message, 'omni')).toEqual<
      Partial<Message>
    >({
      text: expect.stringContaining(
        'Use attached or replied-to media when available',
      ),
    })
  })
})
