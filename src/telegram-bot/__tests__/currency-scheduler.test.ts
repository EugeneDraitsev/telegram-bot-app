import { mock } from 'bun:test'

import { SCHEDULED_CURRENCY_MESSAGE_OPTIONS } from '../currency'
import { sendScheduledCurrencyMessages } from '../currency-scheduler'

describe('currency scheduler', () => {
  test('sends scheduled currency updates through rich currency delivery', async () => {
    const api = { sendMessage: mock() }
    const messages = {
      sections: [],
      richMessage: { html: '<b>Rates</b>' },
      text: '<b>Rates:</b>',
    }
    const getMessages = mock().mockResolvedValue(messages)
    const sendMessages = mock().mockResolvedValue({ message_id: 1 })

    await sendScheduledCurrencyMessages({
      api,
      chatIds: ['chat-1'],
      getMessages,
      sendMessages,
    })

    expect(getMessages).toHaveBeenCalledWith(SCHEDULED_CURRENCY_MESSAGE_OPTIONS)
    expect(sendMessages).toHaveBeenCalledWith({
      api,
      chatId: 'chat-1',
      messages,
    })
    expect(api.sendMessage).not.toHaveBeenCalled()
  })
})
