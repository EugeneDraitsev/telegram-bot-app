import type { Message, MessageEntity } from 'grammy/types'

import {
  getRegisteredCommandName,
  isCommandAddressedToAnotherBot,
} from '../command-registry'

const registry = new Set(['q', 'ge', 'gp'])
const entity = (length: number, offset = 0): MessageEntity => ({
  type: 'bot_command',
  offset,
  length,
})

describe('getRegisteredCommandName', () => {
  test.each([
    ['/q summarize this', 2, 'q'],
    ['/q\nsummarize this', 2, 'q'],
    ['/Q@ourBOT summarize this', 9, 'q'],
    ['/q@OtherBot summarize this', 11, null],
    ['/unknown command', 8, null],
    ['/invalid! command', 9, null],
  ] as const)('checks the leading command in %j', (text, length, expected) => {
    const message = { text, entities: [entity(length)] } as Message
    expect(getRegisteredCommandName(message, registry, '@OurBot')).toBe(
      expected,
    )
  })

  test.each(['ge', 'gp'])('recognizes /%s in a caption', (name) => {
    const message = {
      caption: '/' + name + ' edit',
      caption_entities: [entity(3)],
    } as Message
    expect(getRegisteredCommandName(message, registry)).toBe(name)
  })

  test.each([
    { text: 'ботик Каждый раз, когда я пишу утренний бриф...' },
    { text: '/q summarize this' },
    { text: '  /q summarize this', entities: [entity(2, 2)] },
    { text: '/q', entities: [entity(2)], forward_origin: { type: 'user' } },
  ])('ignores a missing, misplaced or forwarded command in %o', (fields) => {
    expect(getRegisteredCommandName(fields as Message, registry)).toBeNull()
  })
})

test('only identifies a different target when the local bot username is known', () => {
  const message = {
    text: '/q@OtherBot test',
    entities: [entity(11)],
  } as Message
  expect(isCommandAddressedToAnotherBot(message)).toBe(false)
  expect(isCommandAddressedToAnotherBot(message, '@otherbot')).toBe(false)
  expect(isCommandAddressedToAnotherBot(message, 'OurBot')).toBe(true)
})
