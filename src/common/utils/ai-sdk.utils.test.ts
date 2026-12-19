import {
  getAiSdkAnthropicProvider,
  getAiSdkGoogleProvider,
  getAiSdkLanguageModel,
  getAiSdkOpenAiImageModel,
  getAiSdkOpenAiProvider,
  resetAiSdkProvidersForTests,
} from './ai-sdk.utils'

const keys = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
] as const
const original = new Map(keys.map((key) => [key, process.env[key]]))

describe('AI SDK providers', () => {
  afterEach(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    resetAiSdkProvidersForTests()
  })

  test.each([
    ['openai', 'OPENAI_API_KEY', getAiSdkOpenAiProvider],
    ['google', 'GEMINI_API_KEY', getAiSdkGoogleProvider],
    ['anthropic', 'ANTHROPIC_API_KEY', getAiSdkAnthropicProvider],
  ] as const)(
    'constructs the %s adapter and reuses it until the key changes',
    (provider, key, getProvider) => {
      process.env[key] = 'unit-test'
      const client = getProvider()
      expect(getProvider()).toBe(client)
      const model = getAiSdkLanguageModel({ provider, model: 'fixture-model' })
      expect(model).toMatchObject({
        modelId: 'fixture-model',
        provider: expect.stringContaining(provider),
      })
      process.env[key] = 'rotated-test-key'
      expect(getProvider()).not.toBe(client)
    },
  )

  test('builds the OpenAI image adapter', () => {
    process.env.OPENAI_API_KEY = 'unit-test'
    expect(getAiSdkOpenAiImageModel('fixture-image')).toMatchObject({
      modelId: 'fixture-image',
    })
  })

  test.each([
    ['OPENAI_API_KEY', getAiSdkOpenAiProvider],
    ['ANTHROPIC_API_KEY', getAiSdkAnthropicProvider],
  ] as const)('requires %s', (key, getProvider) => {
    delete process.env[key]
    expect(() => getProvider()).toThrow(key + ' is not set')
  })

  test('accepts either Google key and reports both when missing', () => {
    delete process.env.GEMINI_API_KEY
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'unit-test'
    expect(getAiSdkGoogleProvider()).toBeDefined()
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
    expect(() => getAiSdkGoogleProvider()).toThrow(
      'GEMINI_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY is not set',
    )
  })
})
