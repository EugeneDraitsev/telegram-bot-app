import { mock, spyOn } from 'bun:test'

import type { Api } from 'grammy'
import type { Message } from 'grammy/types'

import { runWithToolContext } from '../context'
import { createDynamicToolTool } from '../create-dynamic-tool.tool'
import { getBaseAgentTools } from '../index'
import * as common from '@tg-bot/common'

const message = {
  message_id: 1,
  chat: { id: 777, type: 'private' },
  from: { id: 777 },
} as Message
const command = {
  name: 'val',
  description: 'Command for Valorant party',
  action: 'send_text',
}
const saved = { ...command, template: 'VALORANT', enabled: true }

function create(input: Record<string, unknown>) {
  return runWithToolContext(message, undefined, () =>
    createDynamicToolTool.execute(input),
  )
}

describe('createDynamicToolTool', () => {
  const read = spyOn(common, 'getDynamicToolsRawByScope')
  const save = spyOn(common, 'saveDynamicToolsRaw')
  beforeEach(() => {
    read.mockReset().mockResolvedValue([])
    save.mockReset().mockResolvedValue(true)
  })
  afterAll(() => {
    read.mockRestore()
    save.mockRestore()
  })

  test('saves a sticker in the chat scope', async () => {
    const input = { ...saved, stickerFileId: 'sticker-123' }
    expect(await create(input)).toBe('Dynamic tool "/val" saved to chat scope')
    expect(save).toHaveBeenCalledWith(
      [{ ...saved, stickerFileId: 'sticker-123' }],
      777,
    )
  })

  test('normalizes the command and GIF id and enables it by default', async () => {
    const result = await create({
      ...command,
      name: '/ov',
      template: 'Go to overwatch',
      animationFileId: ' gif-123 ',
    })
    expect(result).toBe('Dynamic tool "/ov" saved to chat scope')
    expect(save).toHaveBeenCalledWith(
      [
        {
          ...saved,
          name: 'ov',
          template: 'Go to overwatch',
          animationFileId: 'gif-123',
        },
      ],
      777,
    )
  })

  test.each(getBaseAgentTools().map((tool) => String(tool.declaration.name)))(
    'reserves the built-in tool name %s',
    async (name) => {
      await expect(create({ ...saved, name })).rejects.toThrow(
        'conflicts with built-in tool name',
      )
      expect(save).not.toHaveBeenCalled()
    },
  )

  test('never overwrites commands after a failed fresh read', async () => {
    read.mockRejectedValue(new Error('redis down'))
    await expect(create(saved)).rejects.toThrow('redis down')
    expect(read).toHaveBeenCalledWith(777, { fresh: true })
    expect(save).not.toHaveBeenCalled()
  })

  test('preserves the saved template when updating only the sticker', async () => {
    read.mockResolvedValue([saved])
    await expect(
      create({ ...command, stickerFileId: 'sticker-456' }),
    ).resolves.toBe('Dynamic tool "/val" saved to chat scope')
    expect(save).toHaveBeenCalledWith(
      [{ ...saved, stickerFileId: 'sticker-456' }],
      777,
    )
  })

  test('replaces a stored sticker with a GIF', async () => {
    read.mockResolvedValue([{ ...saved, stickerFileId: 'sticker-123' }])
    await create({ ...command, animationFileId: 'gif-123' })
    expect(save).toHaveBeenCalledWith(
      [{ ...saved, animationFileId: 'gif-123' }],
      777,
    )
  })

  test('rejects a sticker and GIF together', async () => {
    await expect(
      create({
        ...saved,
        stickerFileId: 'sticker-123',
        animationFileId: 'gif-123',
      }),
    ).rejects.toThrow('Use either stickerFileId or animationFileId, not both')
    expect(save).not.toHaveBeenCalled()
  })

  test('requires a template for a new command', async () => {
    await expect(create(command)).rejects.toThrow('template')
    expect(save).not.toHaveBeenCalled()
  })

  test('preserves unrelated legacy tools during updates', async () => {
    const legacy = {
      name: 'legacy_weather',
      description: 'Legacy weather command',
      action: 'get_weather',
      enabled: true,
    }
    read.mockResolvedValue([legacy, saved])
    await create({ ...command, template: 'new template' })
    expect(save).toHaveBeenCalledWith(
      [legacy, { ...saved, template: 'new template' }],
      777,
    )
  })

  test('rejects regular group members before accessing Redis', async () => {
    const memberApi = {
      getChatMember: mock().mockResolvedValue({ status: 'member' }),
    } satisfies Pick<Api, 'getChatMember'>
    const group = {
      message_id: 1,
      chat: { id: -100, type: 'group' },
      from: { id: 7 },
    } as Message
    await expect(
      runWithToolContext(
        group,
        undefined,
        () => createDynamicToolTool.execute(saved),
        memberApi,
      ),
    ).rejects.toThrow('only chat administrators')
    expect(read).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })
})
