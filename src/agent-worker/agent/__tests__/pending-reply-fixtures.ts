import { spyOn } from 'bun:test'

import * as common from '@tg-bot/common'

// Keep provider and parallel-loop tests isolated from external Redis.
export function mockPendingReplies() {
  const values = new Map<string, Record<string, { updates: unknown[] }>>()
  const redis = {
    multi() {
      return this
    },
    hsetnx(key: string, id: string, value: { updates: unknown[] }) {
      const fields = values.get(key) ?? {}
      fields[id] ??= structuredClone(value)
      values.set(key, fields)
      return this
    },
    expire() {
      return this
    },
    async exec() {
      return []
    },
    async hgetall(key: string) {
      return structuredClone(values.get(key) ?? {})
    },
    async hdel(key: string, id: string) {
      const fields = values.get(key)
      if (fields) delete fields[id]
    },
    async eval(
      _script: string,
      [key]: string[],
      [id, arg, consumed]: [string, string, number?],
    ) {
      const fields = values.get(key)
      const reply = fields?.[id]
      if (consumed === undefined) {
        if (!fields || !reply) return 0
        fields[id] = JSON.parse(arg)
        return 1
      }
      if (
        arg === 'close' ||
        (arg === 'close-if-current' && reply?.updates.length === consumed)
      )
        await this.hdel(key, id)
      return structuredClone(reply ?? null)
    },
  }
  spyOn(common, 'getRedisClient').mockReturnValue(
    redis as unknown as ReturnType<typeof common.getRedisClient>,
  )
}
