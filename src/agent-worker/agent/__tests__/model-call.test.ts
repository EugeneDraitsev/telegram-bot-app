import * as ai from 'ai'
import { mock, spyOn, vi } from 'bun:test'

import { RETRY_BASE_DELAY_MS } from '../config'
import { generateModelWithRetry, isRetryableModelError } from '../model-call'
import { CHAT_ROLE, getModelProviderOptions } from '../models'
import * as common from '@tg-bot/common'

const mockGenerateText = mock()
const mockRecordMetric = spyOn(common, 'recordMetric').mockResolvedValue(
  undefined,
)
spyOn(ai, 'generateText').mockImplementation(mockGenerateText)
spyOn(common, 'getAiSdkLanguageModel').mockImplementation(
  ({ provider, model }) => `${provider}/${model}`,
)

// Callers only need the response; keep assertions focused on it.
const generate = async (...args: Parameters<typeof generateModelWithRetry>) =>
  (await generateModelWithRetry(...args)).response

const openAiChoice = {
  config: { provider: 'openai' as const, model: 'test-model' },
  reasoningEffort: 'none' as const,
  label: 'openai/test-model',
}

describe('model-call', () => {
  afterAll(() => {
    mock.restore()
  })

  beforeEach(() => {
    mockGenerateText.mockReset()
    mockRecordMetric.mockClear()
  })
  afterEach(() => vi.useRealTimers())

  test('retries retryable AI SDK generation errors', async () => {
    const overloadedError = Object.assign(new Error('model overloaded'), {
      status: 503,
    })
    const response = { text: 'ok', output: [] }

    mockGenerateText
      .mockRejectedValueOnce(overloadedError)
      .mockResolvedValueOnce(response)

    vi.useFakeTimers()
    const result = generate(
      { prompt: 'hello' },
      {
        chatId: 1305082,
        metricName: 'routing',
        choice: openAiChoice,
        timeoutMs: 45_000,
      },
    )
    await vi.advanceTimersByTimeAsync(RETRY_BASE_DELAY_MS)
    await expect(result).resolves.toEqual<typeof response>(response)

    expect(mockGenerateText).toHaveBeenCalledTimes(2)
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: openAiChoice.label,
        prompt: 'hello',
        maxRetries: 0,
        timeout: 46_000,
      }),
    )
    expect(mockRecordMetric).toHaveBeenCalledTimes(1)
    expect(mockRecordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'routing',
        model: openAiChoice.label,
        success: true,
        status: 'success',
      }),
    )
  })

  test('uses the chat fallback with its provider options and metrics', async () => {
    const overloadedError = Object.assign(new Error('model overloaded'), {
      status: 503,
    })
    const fallbackThrottle = Object.assign(new Error('fallback busy'), {
      status: 429,
    })
    const response = { text: 'ok from fallback', output: [] }

    mockGenerateText
      .mockRejectedValueOnce(overloadedError)
      .mockRejectedValueOnce(overloadedError)
      .mockRejectedValueOnce(fallbackThrottle)
      .mockResolvedValueOnce(response)

    vi.useFakeTimers()
    const result = generate(
      { prompt: 'hello' },
      {
        chatId: 1305082,
        metricName: 'routing',
        choice: CHAT_ROLE.primary,
        fallback: CHAT_ROLE.fallback,
        timeoutMs: CHAT_ROLE.timeoutMs,
      },
    )
    await vi.advanceTimersByTimeAsync(RETRY_BASE_DELAY_MS * 2)
    await expect(result).resolves.toEqual<typeof response>(response)

    expect(mockGenerateText).toHaveBeenCalledTimes(4)
    expect(mockGenerateText).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        model: CHAT_ROLE.primary.label,
        providerOptions: getModelProviderOptions(CHAT_ROLE.primary, {
          chatId: 1305082,
        }),
      }),
    )
    expect(mockGenerateText).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ model: CHAT_ROLE.primary.label }),
    )
    expect(mockGenerateText).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        model: CHAT_ROLE.fallback.label,
        providerOptions: getModelProviderOptions(CHAT_ROLE.fallback, {
          chatId: 1305082,
        }),
      }),
    )
    expect(mockGenerateText).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({ model: CHAT_ROLE.fallback.label }),
    )
    expect(mockRecordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'routing',
        model: CHAT_ROLE.primary.label,
        success: false,
      }),
    )
    expect(mockRecordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'routing',
        model: CHAT_ROLE.fallback.label,
        fallbackFrom: CHAT_ROLE.primary.label,
        success: true,
      }),
    )
  })

  test('does not treat 400 errors as retryable', () => {
    expect(isRetryableModelError({ status: 400, message: 'bad request' })).toBe(
      false,
    )
  })

  test('fails without retrying when no fallback is configured', async () => {
    mockGenerateText.mockRejectedValue(
      Object.assign(new Error('helper failed'), { status: 400 }),
    )

    await expect(
      generate(
        { prompt: 'draw' },
        {
          chatId: 1305082,
          metricName: 'direct_svg',
          choice: CHAT_ROLE.primary,
          timeoutMs: CHAT_ROLE.timeoutMs,
        },
      ),
    ).rejects.toThrow('helper failed')

    expect(mockGenerateText).toHaveBeenCalledTimes(1)
  })

  test('clamps every attempt, fallback included, to the worker deadline', async () => {
    mockGenerateText.mockImplementation(() => new Promise(() => {}))

    const startedAt = Date.now()
    await expect(
      generate(
        { prompt: 'slow' },
        {
          chatId: 1,
          metricName: 'routing',
          choice: CHAT_ROLE.primary,
          fallback: openAiChoice,
          timeoutMs: CHAT_ROLE.timeoutMs,
          deadline: Date.now() + 50,
        },
      ),
    ).rejects.toThrow('timed out after 0ms')

    expect(Date.now() - startedAt).toBeLessThan(CHAT_ROLE.timeoutMs)
    // The primary waited out the deadline; the fallback never started.
    expect(mockGenerateText).toHaveBeenCalledTimes(1)
  })

  test('records explicit commands separately from agentic traffic', async () => {
    mockGenerateText.mockResolvedValue({ text: 'ok', output: [] })

    await generate(
      { prompt: 'hello' },
      {
        chatId: 1305082,
        metricName: 'routing',
        choice: openAiChoice,
        timeoutMs: 45_000,
        attribution: { source: 'command', command: 'o' },
      },
    )

    expect(mockRecordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'command',
        command: 'o',
        name: 'routing',
      }),
    )
  })

  test('treats transient errors as retryable', () => {
    expect(isRetryableModelError({ status: 408 })).toBe(true)
    expect(isRetryableModelError({ status: 429 })).toBe(true)
    expect(isRetryableModelError({ status: 503 })).toBe(true)
    expect(isRetryableModelError({ statusCode: 503 })).toBe(true)
  })

  test('does not retry conflict errors', () => {
    expect(isRetryableModelError({ status: 409 })).toBe(false)
  })
})
