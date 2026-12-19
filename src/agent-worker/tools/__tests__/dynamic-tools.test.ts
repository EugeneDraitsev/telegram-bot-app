import { mock, spyOn } from 'bun:test'

import type { Message } from 'grammy/types'

import { getCollectedResponses, runWithToolContext } from '../context'
import {
  executeDynamicCommandFromMessage,
  loadDynamicTools,
} from '../dynamic-tools'
import * as common from '@tg-bot/common'

const mockSearchWeb = mock()

const mockedGetDynamicToolsRaw = spyOn(common, 'getDynamicToolsRaw')

describe('executeDynamicCommandFromMessage', () => {
  beforeEach(() => {
    mockedGetDynamicToolsRaw.mockReset()
    mockSearchWeb.mockReset()
  })

  test('executes stored slash command directly from Redis', async () => {
    mockedGetDynamicToolsRaw.mockResolvedValue([
      {
        name: 'val',
        description: 'Slash command /val',
        action: 'send_text',
        template: 'ВАЛОРАНТЫ ОБЩИЙ СБОР @drrrrrr',
        stickerFileId: 'sticker-123',
        enabled: true,
      },
    ])

    const message = {
      message_id: 1,
      text: '/val',
      chat: { id: 777, type: 'group' },
    } as Message

    const result = await runWithToolContext(message, undefined, async () => {
      const execution = await executeDynamicCommandFromMessage(message)
      return {
        execution,
        responses: getCollectedResponses(),
      }
    })

    expect(result.execution).toEqual({
      matched: true,
      name: 'val',
      result: 'Dynamic tool "val" added response',
    })
    expect(result.responses).toEqual([
      { type: 'text', text: 'ВАЛОРАНТЫ ОБЩИЙ СБОР @drrrrrr' },
      { type: 'sticker', fileId: 'sticker-123' },
    ])
  })

  test('attaches a stored GIF to a two-letter command', async () => {
    mockedGetDynamicToolsRaw.mockResolvedValue([
      {
        name: 'ov',
        description: 'Slash command /ov',
        action: 'send_text',
        template: 'Go @user01',
        animationFileId: 'gif-123',
      },
    ])

    const message = {
      message_id: 1,
      text: '/ov@draiBot',
      chat: { id: 777, type: 'group' },
    } as Message

    const responses = await runWithToolContext(message, undefined, async () => {
      await executeDynamicCommandFromMessage(message)
      return getCollectedResponses()
    })

    expect(responses).toEqual([
      { type: 'text', text: 'Go @user01' },
      { type: 'animation', url: 'gif-123' },
    ])
  })

  test('returns web_search result as tool output without collecting duplicate text', async () => {
    mockedGetDynamicToolsRaw.mockResolvedValue([
      {
        name: 'ada',
        description: 'Check Cardano ADA price',
        action: 'web_search',
        template: 'Курс Cardano {{output}}',
        searchFormat: 'brief',
        enabled: true,
      },
    ])
    mockSearchWeb.mockResolvedValue('ADA is $0.44 right now')

    const message = {
      message_id: 1,
      text: '/ada Cardano ADA price',
      chat: { id: 777, type: 'group' },
    } as Message

    const result = await runWithToolContext(message, undefined, async () => {
      const execution = await executeDynamicCommandFromMessage(
        message,
        new Set(),
        {
          searchWeb: mockSearchWeb,
        },
      )
      return {
        execution,
        responses: getCollectedResponses(),
      }
    })

    expect(mockSearchWeb).toHaveBeenCalledWith(
      'Курс Cardano\nCardano ADA price',
      'brief',
      { chatId: 777 },
      { attribution: { source: 'command', command: 'ada' } },
    )
    expect(result.execution).toEqual({
      matched: true,
      name: 'ada',
      result: 'ADA is $0.44 right now',
    })
    expect(result.responses).toEqual([])
  })

  test('keeps dynamic web_search commands out of main model tool list', async () => {
    mockedGetDynamicToolsRaw.mockResolvedValue([
      {
        name: 'ada',
        description: 'Check Cardano ADA price',
        action: 'web_search',
        template: 'Cardano ADA price',
        searchFormat: 'brief',
        enabled: true,
      },
    ])

    const tools = await loadDynamicTools(777, new Set())

    expect(tools).toHaveLength(1)
    expect(tools[0]?.declaration.name).toBe('ada')
    expect(tools[0]?.exposeToModel).toBe(false)
  })
})
