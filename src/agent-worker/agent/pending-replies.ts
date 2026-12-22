import type { Message } from 'grammy/types'

import {
  getMessageContextText,
  getMessageText,
  getParsedText,
  getRedisClient,
  logger,
  WORKER_LEASE_TTL_SECONDS,
} from '@tg-bot/common'

interface ReplyUpdate {
  id: number
  text: string
  edit: boolean
  sameAuthor: boolean
  sender: string
}

interface PendingReply {
  messageId: number
  authorId: number
  request: string
  replyTarget: string
  commandName?: string
  expires: number
  updates: ReplyUpdate[]
}

const MAX_UPDATES = 2

// Keep the initial user turn intact. Each later turn records exactly which
// question changed, including the previous wording after consecutive edits.
function describeUpdate(
  reply: PendingReply,
  update: ReplyUpdate,
  index: number,
) {
  const previous =
    reply.updates.slice(0, index).findLast((u) => u.edit)?.text ?? reply.request
  return {
    targetMessageId: reply.messageId,
    originalRequest: reply.request,
    sender: update.sender,
    sameAuthor: update.sameAuthor,
    ...(update.edit
      ? {
          kind: 'edit',
          previousWording: previous,
          currentRequest: update.text,
        }
      : {
          kind: 'clarification',
          currentRequest: previous,
          sourceMessageId: update.id,
          addedText: update.text,
        }),
  }
}
export type RequestUpdate = ReturnType<typeof describeUpdate>

// Regular Telegram replies can have a thread id without belonging to a forum topic.
export function replyTopic(message: Message) {
  return message.is_topic_message ? message.message_thread_id : 0
}

// One hash per chat topic. Fields are independent Telegram reply targets.
function scope(message: Message) {
  if (
    !message.from ||
    message.from.is_bot ||
    message.sender_chat ||
    message.forward_origin
  )
    return
  return `pending-replies:${message.chat.id}:${replyTopic(message)}`
}

export async function openReply(message: Message, commandName?: string) {
  const key = scope(message)
  const redis = getRedisClient()
  if (!key || !redis || !message.from) return
  const reply: PendingReply = {
    messageId: message.message_id,
    authorId: message.from.id,
    request: getMessageText(message),
    replyTarget: getMessageContextText(message.reply_to_message),
    commandName,
    expires: Date.now() + WORKER_LEASE_TTL_SECONDS * 1000,
    updates: [],
  }
  await redis
    .multi()
    .hsetnx(key, String(reply.messageId), reply)
    .expire(key, WORKER_LEASE_TTL_SECONDS)
    .exec()
    .catch(() =>
      logger.warn({ messageId: reply.messageId }, 'reply_update.open_failed'),
    )
}

export interface Candidate {
  key: string
  reply: PendingReply
  update: ReplyUpdate
}

export async function findPendingReplies(
  message: Message,
  editUpdateId?: number,
  botUsername?: string,
): Promise<Candidate[]> {
  const key = scope(message)
  const redis = getRedisClient()
  const edit = editUpdateId !== undefined
  if (
    !key ||
    !redis ||
    (!edit && (!message.text || message.external_reply || message.via_bot))
  )
    return []
  let text = getMessageText(message).trim()
  if (!text || (!edit && text.startsWith('/'))) return []
  const target = edit
    ? message.message_id
    : message.reply_to_message?.message_id
  const entries = await redis.hgetall<Record<string, PendingReply>>(key)
  const all = Object.values(entries ?? {})
  // A busy chat may continuously refresh the hash TTL after a worker crash.
  const expired = all
    .filter((r) => r.expires <= Date.now())
    .map((r) => String(r.messageId))
  if (expired.length) await redis.hdel(key, ...expired)
  const replies = all.filter(
    (r) =>
      r.expires > Date.now() &&
      (target === undefined || r.messageId === target) &&
      (edit
        ? r.authorId === message.from?.id
        : r.messageId < message.message_id),
  )
  const candidates: Candidate[] = []
  for (const reply of replies.sort((a, b) => b.messageId - a.messageId)) {
    if (edit && reply.commandName) {
      const command = text.split(/\s/, 1)[0].toLowerCase()
      const own = '/' + reply.commandName
      if (
        command !== own &&
        (!botUsername || command !== own + '@' + botUsername.toLowerCase())
      )
        continue
      text = getParsedText(text).trim()
    } else if (text.startsWith('/')) continue
    const update = {
      id: editUpdateId ?? message.message_id,
      edit,
      text,
      sameAuthor: reply.authorId === message.from?.id,
      sender: message.from?.first_name ?? '',
    }
    const previousEdit = reply.updates.findLast((u) => u.edit)
    if (
      !text ||
      (edit &&
        (text === (previousEdit?.text ?? reply.request).trim() ||
          (previousEdit && previousEdit.id >= update.id)))
    )
      continue
    candidates.push({ key, reply, update })
  }
  return candidates
}

// A slow gate cannot reopen a finished answer. FIFO serializes writers, and
// the read + close below races this conditional write atomically in Redis.
export async function appendUpdate({ key, reply, update }: Candidate) {
  if (reply.updates.some((u) => u.id === update.id && u.edit === update.edit))
    return true
  if (reply.updates.length >= MAX_UPDATES || reply.expires <= Date.now())
    return false
  const saved = await getRedisClient()?.eval(
    `if redis.call("HEXISTS", KEYS[1], ARGV[1]) == 0 then return 0 end
     redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
     return 1`,
    [key],
    [
      String(reply.messageId),
      JSON.stringify({ ...reply, updates: [...reply.updates, update] }),
    ],
  )
  return saved === 1
}

// A draft can be revised. Forced synthesis gets one pass with all remaining
// updates and must stop accepting more before that pass starts.
export type UpdateReadMode = 'poll' | 'close-if-current' | 'close'

export function followReply(message: Message) {
  const key = scope(message)
  const redis = getRedisClient()
  if (!key || !redis) return
  const id = String(message.message_id)
  let consumed = 0
  let closed = false
  return {
    async read(mode: UpdateReadMode) {
      if (closed) return []
      const reply = await redis.eval<
        [string, UpdateReadMode, number],
        PendingReply | null
      >(
        `local value = redis.call("HGET", KEYS[1], ARGV[1])
         if value and (ARGV[2] == "close" or
           (ARGV[2] == "close-if-current" and #cjson.decode(value).updates == tonumber(ARGV[3]))) then
           redis.call("HDEL", KEYS[1], ARGV[1])
         end
         return value`,
        [key],
        [id, mode, consumed],
      )
      const updates =
        reply?.updates
          .slice(consumed)
          .map((u, i) => describeUpdate(reply, u, consumed + i)) ?? []
      consumed += updates.length
      closed =
        !reply ||
        mode === 'close' ||
        (mode === 'close-if-current' && !updates.length)
      return updates
    },
    async close() {
      if (!closed)
        await redis
          .hdel(key, id)
          .catch(() =>
            logger.warn({ messageId: id }, 'reply_update.close_failed'),
          )
    },
  }
}
