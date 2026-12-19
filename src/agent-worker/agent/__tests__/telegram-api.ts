import { mock } from 'bun:test'

import type { TelegramApi } from '../../types'

export function createApi() {
  return {
    getChatMember: mock(),
    getFile: mock(),
    sendMessage: mock().mockResolvedValue({ message_id: 1 }),
    sendRichMessage: mock().mockResolvedValue({ message_id: 8 }),
    sendRichMessageDraft: mock().mockResolvedValue(true),
    sendPhoto: mock().mockResolvedValue({ message_id: 2 }),
    sendAudio: mock().mockResolvedValue({ message_id: 9 }),
    sendDocument: mock().mockResolvedValue({ message_id: 10 }),
    sendVoice: mock().mockResolvedValue({ message_id: 3 }),
    sendVideo: mock().mockResolvedValue({ message_id: 4 }),
    sendAnimation: mock().mockResolvedValue({ message_id: 5 }),
    sendSticker: mock().mockResolvedValue({ message_id: 6 }),
    sendDice: mock().mockResolvedValue({ message_id: 7 }),
    sendChatAction: mock().mockResolvedValue(true),
    setMessageReaction: mock().mockResolvedValue(true),
  } satisfies TelegramApi
}
