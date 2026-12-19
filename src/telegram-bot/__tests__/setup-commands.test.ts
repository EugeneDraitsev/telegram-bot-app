import { mock, spyOn } from 'bun:test'
import { Bot, Context } from 'grammy/web'

import type { BotFullInfo, Update } from 'grammy/types'

import { AGENT_COMMANDS } from '../agent'
import { REPLY_COMMANDS } from '../reply-command-names'
import { commandRegistry, setupIngressDispatch } from '../setup-commands'
import { setupReplyCommands } from '../setup-reply-commands'
import * as common from '@tg-bot/common'

test('only the reply worker registers handlers and its commands match ingress', () => {
  const bot = new Bot('1:test')
  using command = spyOn(bot, 'command')
  setupIngressDispatch(bot)
  expect(command).not.toHaveBeenCalled()
  setupReplyCommands(bot)
  const registered = command.mock.calls.flatMap(([names]) => names)
  expect(registered.sort()).toEqual([...REPLY_COMMANDS].sort())
  expect([...commandRegistry].sort()).toEqual(
    [...registered, ...AGENT_COMMANDS].sort(),
  )
})

function command(text: string) {
  const length = text.split(/\s/, 1)[0].length
  return { text, entities: [{ type: 'bot_command', offset: 0, length }] }
}

function setup() {
  const bot = new Bot('1:test')
  setupIngressDispatch(bot)
  const enabled = spyOn(common, 'isAgenticChatEnabled').mockResolvedValue(true)
  const agent = spyOn(common, 'enqueueAgentWorker').mockResolvedValue(
    {} as Awaited<ReturnType<typeof common.enqueueAgentWorker>>,
  )
  const reply = spyOn(common, 'enqueueReplyWorker').mockResolvedValue(
    {} as Awaited<ReturnType<typeof common.enqueueReplyWorker>>,
  )
  const next = mock(async () => {})
  const me = { username: 'OurBot' } as BotFullInfo
  const dispatch = (update: Update) =>
    bot.middleware()(new Context(update, bot.api, me), next)
  const message = (fields: object) =>
    dispatch({
      update_id: 777,
      message: { chat: { id: 123 }, ...fields },
    } as Update)
  const post = (fields: object) =>
    dispatch({
      update_id: 778,
      channel_post: { chat: { id: -100, type: 'channel' }, ...fields },
    } as Update)
  return { agent, reply, enabled, next, message, post }
}

describe('setupIngressDispatch', () => {
  afterEach(() => mock.restore())

  test.each([
    ['/q test', 'q', 'test'],
    ['/q\nsummarize this', 'q', 'summarize this'],
    ['/ge draw a fox', 'ge', 'draw a fox'],
    ['/omni clip', 'omni', 'clip'],
    ['/lyria song', 'lyria', 'song'],
    ['/lyriapro song', 'lyriapro', 'song'],
    ['/gif cats', 'gif', 'cats'],
  ])(
    'strips %j and bypasses the agent reply gate',
    async (text, commandName, body) => {
      const { agent, reply, next, message } = setup()
      await message(command(text))
      expect(agent).toHaveBeenCalledWith(
        expect.objectContaining({
          bypassReplyGate: true,
          commandName,
          message: expect.objectContaining({ text: body }),
        }),
      )
      expect(reply).not.toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled()
    },
  )

  test.each(['/g cats', '/G cats', '/s', '/x'])(
    'sends %s to the reply worker without mutating the update',
    async (text) => {
      const { agent, reply, next, message } = setup()
      const fields = command(text)
      await message(fields)
      expect(reply).toHaveBeenCalledWith({
        update_id: 777,
        message: { chat: { id: 123 }, ...command(text.toLowerCase()) },
      })
      expect(fields.text).toBe(text)
      expect(agent).not.toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled()
    },
  )

  test('propagates enqueue errors to ingress', async () => {
    const { message, reply } = setup()
    const error = new Error('reply worker enqueue failed')
    reply.mockRejectedValue(error)
    await expect(message(command('/g cats'))).rejects.toBe(error)
  })

  test('preserves the photo and turns a caption command into text', async () => {
    const { message, reply, next } = setup()
    const { text, entities } = command('/g cats')
    const photo = {
      caption: text,
      caption_entities: entities,
      photo: [{ file_id: 'photo-1', width: 100 }],
    }
    await message(photo)
    expect(reply).toHaveBeenCalledWith({
      update_id: 777,
      message: { chat: { id: 123 }, ...photo, text, entities },
    })
    expect(next).not.toHaveBeenCalled()
  })

  test.each([{ text: 'hello' }, command('/val extra')])(
    'passes %o through middleware and normal agent gating',
    async (fields) => {
      const { message, agent, next, reply } = setup()
      await message(fields)
      expect(next).toHaveBeenCalledTimes(1)
      expect(agent).toHaveBeenCalledWith({
        message: { chat: { id: 123 }, ...fields },
      })
      expect(reply).not.toHaveBeenCalled()
    },
  )

  test.each([
    command('/q@OtherBot test'),
    { media_group_id: 'album-1', photo: [{ file_id: 'photo-2', width: 100 }] },
  ])('skips dispatch for %o', async (fields) => {
    const { message, agent, reply, next } = setup()
    await message(fields)
    expect(agent).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledTimes(1)
  })

  test('gates channel videos and strips explicit commands', async () => {
    const { post, agent } = setup()
    const video = { file_id: 'clip' }
    await post({ video, caption: 'бот, что тут?' })
    expect(agent).toHaveBeenCalledWith({
      message: {
        chat: { id: -100, type: 'channel' },
        video,
        caption: 'бот, что тут?',
      },
    })
    await post({
      video,
      caption: '/q explain',
      caption_entities: command('/q').entities,
    })
    expect(agent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        commandName: 'q',
        bypassReplyGate: true,
        message: expect.objectContaining({ video, caption: 'explain' }),
      }),
    )
  })

  test('skips unrelated posts, album siblings, other bots and disabled channels', async () => {
    const { post, agent, reply, enabled } = setup()
    const video = { file_id: 'clip' }
    await post({ video, media_group_id: 'siblings' })
    await post({ text: 'unrelated post' })
    await post({
      video,
      caption: '/q@OtherBot test',
      caption_entities: command('/q@OtherBot').entities,
    })
    enabled.mockResolvedValue(false)
    await post({ video, caption: 'бот, что тут?' })
    expect(agent).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })
})
