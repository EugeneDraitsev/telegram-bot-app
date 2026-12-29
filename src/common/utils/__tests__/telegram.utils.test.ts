import type { Chat, Message, User } from 'grammy/types'

import {
  findCommand,
  getChatName,
  getCommandData,
  getCommandMediaRefs,
  getParsedText,
  getUserName,
  isPermanentTelegramError,
  isTelegramReplyTargetMissingError,
} from '..'

describe('isTelegramReplyTargetMissingError', () => {
  test('matches Telegram missing reply target errors only', () => {
    expect(
      isTelegramReplyTargetMissingError({
        error_code: 400,
        description: 'Bad Request: message to be replied not found',
      }),
    ).toBe(true)
    expect(
      isTelegramReplyTargetMissingError({
        error_code: 400,
        description: 'Bad Request: chat not found',
      }),
    ).toBe(false)
    expect(
      isTelegramReplyTargetMissingError({
        error_code: 500,
        description: 'message to be replied not found',
      }),
    ).toBe(false)
  })
})

describe('isPermanentTelegramError', () => {
  test('matches rejected requests, including grammY BotError wrappers', () => {
    expect(isPermanentTelegramError({ error_code: 400 })).toBe(true)
    expect(isPermanentTelegramError({ error_code: 403 })).toBe(true)
    expect(isPermanentTelegramError({ error: { error_code: 403 } })).toBe(true)
    expect(isPermanentTelegramError({ error_code: 429 })).toBe(false)
    expect(isPermanentTelegramError({ error_code: 502 })).toBe(false)
    expect(isPermanentTelegramError(new Error('socket hang up'))).toBe(false)
    expect(isPermanentTelegramError(undefined)).toBe(false)
  })
})

describe('findCommand', () => {
  test('must properly commands from first word in message or string ending with @', () => {
    expect(findCommand('/g')).toEqual('/g')
    expect(findCommand('/hello world')).toEqual('/hello')
    expect(findCommand('/g@draiBot')).toEqual('/g')
    expect(findCommand('g')).toEqual('g')
    expect(findCommand(undefined)).toEqual('')
    expect(findCommand('/t multi \n\n\r line')).toEqual('/t')
  })
})

describe('getCommandMediaRefs', () => {
  it('labels direct reply photos as reply message media', () => {
    const replyPhoto = [
      { file_id: 'reply_small', width: 100, height: 100, file_unique_id: 'r' },
      {
        file_id: 'reply_big',
        width: 1000,
        height: 1000,
        file_unique_id: 'r',
      },
    ]

    const refs = getCommandMediaRefs({
      text: '/o что на фото?',
      reply_to_message: {
        message_id: 321,
        caption: 'дерево у дороги',
        photo: replyPhoto,
      },
    } as unknown as Message)

    expect(refs).toEqual([
      expect.objectContaining({
        fileId: 'reply_big',
        fileUniqueId: 'r',
        mimeType: 'image/jpeg',
        mediaType: 'image',
        label: expect.stringContaining('Reply message image'),
        context: {
          relation: 'reply-target',
          messageId: 321,
          text: 'дерево у дороги',
          referencedByText: '/o что на фото?',
        },
      }),
    ])
    expect(refs[0].label).toContain('message_id=321')
    expect(refs[0].label).toContain('дерево у дороги')
  })

  it('labels reply album photos separately from current command media', () => {
    const replyPhoto = [
      {
        file_id: 'album_main',
        width: 1000,
        height: 1000,
        file_unique_id: 'a1',
      },
    ]
    const extraPhoto = [
      {
        file_id: 'album_next',
        width: 1000,
        height: 1000,
        file_unique_id: 'a2',
      },
    ]

    const refs = getCommandMediaRefs(
      {
        text: '/o что за дерево?',
        reply_to_message: {
          message_id: 321,
          media_group_id: 'reply_album',
          caption: 'альбом дерево 1',
          photo: replyPhoto,
        },
      } as unknown as Message,
      [
        {
          message_id: 322,
          media_group_id: 'reply_album',
          caption: 'альбом дерево 2',
          photo: extraPhoto,
        },
      ] as unknown as Message[],
    )

    expect(refs.map(({ label }) => label)).toEqual([
      expect.stringContaining('Reply message image'),
      expect.stringContaining('Reply message album image'),
    ])
    expect(refs[1].label).toContain('message_id=322')
    expect(refs[1].label).toContain('альбом дерево 2')
    expect(refs[1].context).toEqual({
      relation: 'reply-album',
      messageId: 322,
      text: 'альбом дерево 2',
    })
  })

  it('labels direct reply non-image media as reply message media', () => {
    const refs = getCommandMediaRefs({
      text: '/o что в видосе?',
      reply_to_message: {
        message_id: 777,
        caption: 'reply video',
        video: {
          file_id: 'reply_video',
          file_unique_id: 'reply-video-unique',
          mime_type: 'video/mp4',
        },
      },
    } as unknown as Message)

    expect(refs).toEqual([
      expect.objectContaining({
        fileId: 'reply_video',
        fileUniqueId: 'reply-video-unique',
        mediaType: 'video',
        label: expect.stringContaining('Reply message video'),
      }),
    ])
  })

  it('keeps source dimensions when Telegram reports them', () => {
    const refs = getCommandMediaRefs({
      text: '/omni оживи',
      video: {
        file_id: 'landscape_video',
        file_unique_id: 'landscape-unique',
        mime_type: 'video/mp4',
        width: 1280,
        height: 720,
        duration: 12,
      },
      video_note: {
        file_id: 'note',
        file_unique_id: 'note-unique',
        length: 240,
      },
    } as unknown as Message)

    expect(refs[0]).toEqual(
      expect.objectContaining({
        width: 1280,
        height: 720,
        durationSeconds: 12,
      }),
    )
    expect(refs[1]).not.toHaveProperty('width')
    expect(refs[1]).not.toHaveProperty('durationSeconds')
  })
})

describe('getParsedText', () => {
  test('should correct handle empty commands without text', () => {
    expect(getParsedText('/g')).toEqual('')
    expect(getParsedText('')).toEqual('')
    expect(getParsedText('/g@draiBot')).toEqual('')
  })
  test('should correct handle text without command', () => {
    expect(getParsedText('hello world')).toEqual('hello world')
  })
  test('should properly parse different types of commands', () => {
    expect(getParsedText('/hello world')).toEqual('world')
    expect(getParsedText('/g cats')).toEqual('cats')
    expect(getParsedText('/q\ncats')).toEqual('cats')
    expect(getParsedText('  /q\ncats')).toEqual('cats')
    expect(getParsedText('/g@draiBot cats')).toEqual('cats')
    expect(getParsedText('/g@draiBot testing is cool')).toEqual(
      'testing is cool',
    )
    expect(getParsedText('/p multi / slashes /')).toEqual('multi / slashes /')
    expect(getParsedText('/path/to/file')).toEqual('/path/to/file')
    expect(getParsedText('  /path/to/file')).toEqual('  /path/to/file')
    expect(getParsedText(undefined)).toEqual('')
  })
})

describe('getUserName', () => {
  it('should return correct user name, if it exists', () => {
    expect(
      getUserName({ first_name: 'User', last_name: 'Name' } as User),
    ).toEqual('User Name')
    expect(getUserName({ username: 'UserName' } as User)).toEqual('UserName')
    expect(getUserName({ id: 123 } as User)).toEqual('123')
  })
  it('should return "Unknown Chat" if name doesn\'t exist', () => {
    expect(getUserName()).toEqual('Unknown Chat')
  })
})

describe('getChatName', () => {
  it('should return correct user name, if it exists', () => {
    expect(getChatName({ title: 'ChatTitle' } as Chat)).toEqual('ChatTitle')
  })
  it('should return "Unknown Chat" if name doesn\'t exist', () => {
    expect(getChatName()).toEqual('Unknown Chat')
  })
})

describe('getCommandData', () => {
  it('uses the selected rich lines for bare commands and keeps inline runs together', () => {
    const message = {
      text: '/g',
      quote: {
        text: '',
        rich_texts: [
          [
            'one ',
            { type: 'bold', text: ['two', { type: 'italic', text: '!' }] },
          ],
          { type: 'mathematical_expression', expression: 'x^2' },
        ],
        position: 0,
      },
      reply_to_message: { message_id: 123, text: 'one two!\nx^2\nmore' },
    } as Message
    expect(getCommandData(message).text).toBe('one two!\nx^2')
    expect(getCommandData({ ...message, text: '/g extra' }).combinedText).toBe(
      'one two!\nx^2\nextra',
    )
  })

  it('return correct text and replyId', () => {
    expect(
      getCommandData({
        text: '/s',
        reply_to_message: { message_id: 123 },
      } as Message),
    ).toEqual({
      text: '',
      replyId: 123,
      combinedText: '',
      sticker: undefined,
      images: [],
    })
    expect(getCommandData({ text: '/z', message_id: 555 } as Message)).toEqual({
      text: '',
      replyId: 555,
      combinedText: '',
      sticker: undefined,
      images: [],
    })
    expect(
      getCommandData({
        text: '/g cat',
        message_id: 555,
        reply_to_message: { message_id: 123 },
      } as Message),
    ).toEqual({
      text: 'cat',
      replyId: 555,
      combinedText: 'cat',
      sticker: undefined,
      images: [],
    })
    expect(
      getCommandData({
        message_id: 555,
        reply_to_message: { message_id: 123, text: '/g cat' },
      } as Message),
    ).toEqual({
      text: '/g cat',
      replyId: 123,
      combinedText: '/g cat',
      sticker: undefined,
      images: [],
    })
  })
  it('should return caption if text is empty', () => {
    expect(getCommandData({ text: '', caption: '123123' } as Message)).toEqual({
      text: '123123',
      combinedText: '123123',
      replyId: 0,
      sticker: undefined,
      images: [],
    })
  })
  it('should return correct combinedText', () => {
    expect(
      getCommandData({
        text: '111',
        caption: '222',
        reply_to_message: { message_id: 123, text: '333', caption: '444' },
      } as Message),
    ).toEqual({
      text: '111',
      combinedText: '333\n111',
      replyId: 0,
      sticker: undefined,
      images: [],
    })
  })

  it('should return only the largest photo from message and reply', () => {
    const photo1 = [
      { file_id: '1_small', width: 100, height: 100, file_unique_id: '1' },
      { file_id: '1_big', width: 1000, height: 1000, file_unique_id: '1' },
    ]
    const photo2 = [
      { file_id: '2_small', width: 100, height: 100, file_unique_id: '2' },
      { file_id: '2_big', width: 1000, height: 1000, file_unique_id: '2' },
    ]
    const data = getCommandData({
      text: 'test',
      photo: photo1,
      reply_to_message: { message_id: 123, photo: photo2 },
    } as unknown as Message)

    expect(data.images).toEqual([photo1[1], photo2[1]])
  })

  it('keeps current message photo for caption commands (no reply)', () => {
    const photo = [
      { file_id: 'p_small', width: 100, height: 100, file_unique_id: 'p' },
      { file_id: 'p_big', width: 800, height: 700, file_unique_id: 'p' },
    ]

    const data = getCommandData({
      caption: '/q what is on this image?',
      photo,
    } as unknown as Message)

    expect(data.text).toEqual('what is on this image?')
    expect(data.images).toHaveLength(1)
    expect(data.images[0]).toEqual(photo[1])
  })

  it('should include images from extraMessages', () => {
    const photo1 = [
      { file_id: '1', width: 100, height: 100, file_unique_id: 'u1' },
    ]
    const photo2 = [
      { file_id: '2', width: 100, height: 100, file_unique_id: 'u2' },
    ]
    const extra = [{ message_id: 2, photo: photo2 }] as Message[]

    const data = getCommandData(
      { text: 'test', photo: photo1 } as Message,
      extra,
    )
    expect(data.images).toHaveLength(2)
    expect(data.images).toEqual(expect.arrayContaining([photo1[0], photo2[0]]))
  })

  it('should deduplicate images from extraMessages', () => {
    const photo1 = [
      { file_id: '1', width: 100, height: 100, file_unique_id: 'u1' },
    ]
    const photo2 = [
      { file_id: '2', width: 100, height: 100, file_unique_id: 'u1' }, // Same unique id
    ]
    const extra = [{ message_id: 2, photo: photo2 }] as Message[]

    const data = getCommandData(
      { text: 'test', photo: photo1 } as Message,
      extra,
    )
    expect(data.images).toHaveLength(1)
    expect(data.images[0].file_unique_id).toEqual('u1')
  })
})
