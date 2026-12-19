import { mock, spyOn } from 'bun:test'

import * as googleMedia from '../../services/google-media'
import * as agentTools from '../../tools'
import { generateMusicTool } from '../../tools/lyria-music.tool'
import { generateVideoTool } from '../../tools/omni-video.tool'
import type { AgentTool } from '../../types'
import { runAgenticLoop } from '../agentic-loop'
import { DELIVERY_RESERVE_MS } from '../config'
import * as delivery from '../delivery'
import { CHAT_ROLE } from '../models'
import {
  createMessage,
  createModelResult,
  mockModel,
  setupAgentLoop,
  tool,
  toolCall,
} from './agent-loop-fixtures'
import { createApi } from './telegram-api'
import * as common from '@tg-bot/common'

function expectToolError(model: ReturnType<typeof mockModel>, value: string) {
  expect(model.mock.calls[1][0].messages).toContainEqual(
    expect.objectContaining({
      role: 'tool',
      content: [
        expect.objectContaining({ output: { type: 'error-text', value } }),
      ],
    }),
  )
}

function runCommand() {
  return runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
    commandName: 'q',
  })
}

describe('runAgenticLoop · tool execution and final answers', () => {
  setupAgentLoop()

  test('caps serial batches and reports every skipped call to the next model round', async () => {
    const execute = mock().mockResolvedValue('search result')
    const getTime = mock().mockResolvedValue('12:00')
    const searchTool = tool('web_search', execute, ['serial'])
    const timeTool = tool('get_time', getTime)
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([searchTool, timeTool])
    const model = mockModel(
      {
        toolCalls: [
          toolCall('first', 'web_search', { query: 'first' }),
          toolCall('second', 'web_search', { query: 'second' }),
          toolCall('time', 'get_time'),
          toolCall('third', 'web_search', { query: 'third' }),
        ],
      },
      {
        toolCalls: [toolCall('retry-third', 'web_search', { query: 'third' })],
      },
      'done',
    )
    await runCommand()
    expect(execute.mock.calls).toEqual([
      [{ query: 'first' }],
      [{ query: 'second' }],
      [{ query: 'third' }],
    ])
    expect(getTime).toHaveBeenCalledTimes(1)
    const nextInput = model.mock.calls[1]?.[0].messages
    expect(nextInput).toEqual(
      expect.arrayContaining([
        {
          role: 'tool',
          content: expect.arrayContaining([
            expect.objectContaining({
              toolCallId: 'first',
              output: expect.objectContaining({ type: 'text' }),
            }),
            expect.objectContaining({
              toolCallId: 'second',
              output: expect.objectContaining({ type: 'text' }),
            }),
            expect.objectContaining({
              toolCallId: 'time',
              output: { type: 'text', value: '12:00' },
            }),
            expect.objectContaining({
              toolCallId: 'third',
              output: expect.objectContaining({
                type: 'error-text',
                value: expect.stringContaining('NOT EXECUTED'),
              }),
            }),
          ]),
        },
      ]),
    )
  })

  test('executes a tool and feeds its result into the next model round', async () => {
    const log = spyOn(common.logger, 'info').mockImplementation(() => {})
    const execute = mock().mockResolvedValue('lookup result: 42')
    const lookupTool = tool('lookup', execute)
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([lookupTool])
    const model = mockModel(
      {
        toolCalls: [toolCall('call-1', 'lookup', { query: 'value' })],
      },
      'The value is 42',
    )

    await runCommand()

    expect(execute).toHaveBeenCalledWith({ query: 'value' })
    for (const event of ['tool.call', 'tool.done']) {
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: 'lookup',
          toolCallId: 'call-1',
          model: CHAT_ROLE.primary.label,
        }),
        event,
      )
    }
    expect(model).toHaveBeenCalledTimes(2)
    expect(model.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'tool' }),
        ]),
      }),
    )
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'The value is 42' }],
      }),
    )
  })

  test('stops starting tool rounds after the role budget and answers from the results', async () => {
    let now = Date.now()
    spyOn(Date, 'now').mockImplementation(() => now)
    const execute = mock(async () => {
      now += CHAT_ROLE.toolLoopBudgetMs
      return 'slow result'
    })
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      tool('lookup', execute),
    ])
    const lookupCall = toolCall('call-1', 'lookup', { query: 'value' })
    const model = mockModel({ toolCalls: [lookupCall] }, 'From the results')

    await runCommand()

    expect(execute).toHaveBeenCalledTimes(1)
    expect(
      model.mock.calls.map(([params, options]) => [
        options.metricName,
        params.toolChoice,
      ]),
    ).toEqual([
      ['routing', 'auto'],
      ['finalize', 'none'],
    ])
    const routingTools = model.mock.calls[0]?.[0].tools
    expect(routingTools).toHaveProperty('lookup')
    expect(model.mock.calls[1]?.[0].tools).toBe(routingTools)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'From the results' }],
      }),
    )
  })

  test('replaces interim text when the iteration limit leaves tool results unread', async () => {
    const execute = mock().mockResolvedValue('result')
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      tool('lookup', execute),
    ])
    const model = mockModel()
    for (let round = 0; round < CHAT_ROLE.maxToolIterations; round++) {
      model.mockResolvedValueOnce(
        createModelResult({
          text: 'Checking one more source',
          toolCalls: [toolCall(`call-${round}`, 'lookup', { round })],
        }),
      )
    }
    model.mockResolvedValueOnce(createModelResult({ text: 'Final answer' }))

    await runCommand()

    expect(execute).toHaveBeenCalledTimes(CHAT_ROLE.maxToolIterations)
    expect(model.mock.calls.at(-1)?.[1].metricName).toBe('finalize')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'Final answer' }],
      }),
    )
  })

  test('does not send an earlier round preamble when the last round is empty', async () => {
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      tool('lookup', mock().mockResolvedValue('result')),
    ])
    const model = mockModel(
      {
        text: 'Searching now',
        toolCalls: [toolCall('call-0', 'lookup')],
      },
      '',
      'Final answer',
    )

    await runCommand()

    expect(model.mock.calls.at(-1)?.[1].metricName).toBe('finalize')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'Final answer' }],
      }),
    )
  })

  test('passes thrown tool failures as structured error results', async () => {
    const lookupTool = tool(
      'lookup',
      mock().mockRejectedValue(new Error('service unavailable')),
    )
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([lookupTool])
    const model = mockModel(
      {
        toolCalls: [toolCall('call-1', 'lookup', { query: 'value' })],
      },
      'I could not verify the value.',
    )

    await runCommand()

    expectToolError(model, 'service unavailable')
  })

  test('lets the model explain a failed terminal video generation', async () => {
    const reason =
      "Google media generation failed (HTTP 400, content_blocked): Input blocked: real people's names or likenesses"
    spyOn(googleMedia, 'generateOmniVideo').mockRejectedValue(new Error(reason))
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([generateVideoTool])
    const explanation =
      'Google отклонил видео из-за изображения реального человека.'
    const model = mockModel(
      {
        toolCalls: [
          toolCall('video-call', 'generate_video_with_omni', {
            prompt: 'Animate the reference',
            mediaIds: [],
          }),
        ],
      },
      explanation,
    )

    await runAgenticLoop(
      createMessage('Animate a video'),
      createApi(),
      undefined,
      undefined,
      {
        commandName: 'q',
      },
    )

    expect(model).toHaveBeenCalledTimes(2)
    expectToolError(model, `Error generating video: ${reason}`)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: explanation }],
      }),
    )
    expect(googleMedia.generateOmniVideo).toHaveBeenCalledTimes(1)
  })

  test('rewrites a refused music prompt and notes the change on the track', async () => {
    spyOn(googleMedia, 'generateLyriaMusic')
      .mockRejectedValueOnce(
        new googleMedia.LyriaPromptRefusedError(
          'Input blocked: The prompt contains sensitive words.',
        ),
      )
      .mockResolvedValueOnce({
        buffer: Buffer.from('music'),
        mimeType: 'audio/mpeg',
      })
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([generateMusicTool])
    const caption =
      'Убойный битбокс. «Терминатора» фильтр не пропустил, сделал «железного бойца».'
    const model = mockModel(
      {
        toolCalls: [
          toolCall('music-call', 'generate_music_with_lyria', {
            prompt: 'Битбокс с хуком «Вадя терминатор»',
            title: 'Вадя терминатор',
            caption: 'Убойный битбокс.',
          }),
        ],
      },
      {
        toolCalls: [
          toolCall('music-retry', 'generate_music_with_lyria', {
            prompt: 'Битбокс с хуком «Вадя железный боец»',
            title: 'Вадя железный боец',
            caption,
          }),
        ],
      },
    )

    await runAgenticLoop(
      createMessage('Сделай битбокс про Вадю'),
      createApi(),
      undefined,
      undefined,
      { commandName: 'q' },
    )

    expect(model).toHaveBeenCalledTimes(2)
    expectToolError(
      model,
      expect.stringContaining(
        "Google's content filter refused this music prompt",
      ),
    )
    expect(googleMedia.generateLyriaMusic).toHaveBeenCalledTimes(2)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({
            type: 'audio',
            title: 'Вадя железный боец',
            caption,
            delivery: 'voice',
          }),
        ],
      }),
    )
  })

  test('defers content tools until data tools finish and stops after terminal media', async () => {
    const search = mock().mockResolvedValue('fresh data')
    const generateVoice = mock(async () => {
      return {
        result: 'Generated voice',
        responses: [{ type: 'voice' as const, buffer: Buffer.from('voice') }],
      }
    })
    const tools: AgentTool[] = [
      tool('web_search', search, ['serial']),
      tool('generate_voice', generateVoice, ['after-data', 'terminal']),
    ]
    spyOn(agentTools, 'getAgentTools').mockResolvedValue(tools)
    const model = mockModel(
      {
        toolCalls: [
          toolCall('search-1', 'web_search', { query: 'today' }),
          toolCall('voice-1', 'generate_voice', { text: 'premature' }),
        ],
      },
      {
        toolCalls: [
          toolCall('voice-2', 'generate_voice', { text: 'fresh data' }),
        ],
      },
    )

    await runCommand()

    expect(search).toHaveBeenCalledTimes(1)
    expect(generateVoice).toHaveBeenCalledTimes(1)
    expect(generateVoice).toHaveBeenCalledWith({ text: 'fresh data' })
    expect(model).toHaveBeenCalledTimes(2)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({
            type: 'voice',
            buffer: Buffer.from('voice'),
          }),
        ],
      }),
    )
  })

  test.each(['', 'Searching now'])(
    'uses search output if synthesis fails after "%s"',
    async (text) => {
      const lookupTool = tool(
        'lookup',
        mock().mockResolvedValue('verified result: 42'),
        ['presentable'],
      )
      spyOn(agentTools, 'getAgentTools').mockResolvedValue([lookupTool])
      mockModel({
        text,
        toolCalls: [toolCall('lookup-1', 'lookup')],
      }).mockRejectedValue(new Error('model unavailable'))

      await runCommand()

      expect(delivery.sendResponses).toHaveBeenCalledWith(
        expect.objectContaining({
          responses: [{ type: 'text', text: 'verified result: 42' }],
        }),
      )
    },
  )

  test('delivers parallel responses in call order without interim text', async () => {
    const second = Promise.withResolvers<void>()
    const reply = tool(
      'reply',
      async ({ text }) => {
        if (text === 'first') await second.promise
        else second.resolve()
        return {
          result: 'ok',
          responses: [{ type: 'text', text: String(text) }],
        }
      },
      ['terminal'],
    )
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([reply])
    const model = mockModel({
      text: 'One moment',
      toolCalls: [
        toolCall('1', 'reply', { text: 'first' }),
        toolCall('2', 'reply', { text: 'second' }),
      ],
    })
    await runCommand()
    expect(model).toHaveBeenCalledTimes(1)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'first\n\nsecond' }],
      }),
    )
  })

  test('discards a late image even when it finishes during the next model round', async () => {
    const resume = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    const render = tool(
      'render',
      async () => {
        await resume.promise
        done.resolve()
        return {
          result: 'rendered',
          responses: [{ type: 'image' as const, buffer: Buffer.from('late') }],
        }
      },
      ['terminal'],
    )
    render.timeoutMs = 10
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([render])
    const model = mockModel({
      toolCalls: [toolCall('call-1', 'render')],
    }).mockImplementationOnce(async () => {
      resume.resolve()
      await done.promise
      return createModelResult({ text: 'Render timed out' })
    })

    await runCommand()

    expectToolError(model, 'Tool timed out after 10ms')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [{ type: 'text', text: 'Render timed out' }],
      }),
    )
  })

  test('never starts a tool once the worker deadline has passed', async () => {
    const execute = mock().mockResolvedValue('generated')
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      tool('generate_image', execute),
    ])
    const model = mockModel(
      {
        toolCalls: [toolCall('image-1', 'generate_image')],
      },
      'Ran out of time',
    )
    const invocationDeadline = Date.now() + DELIVERY_RESERVE_MS - 1

    await runAgenticLoop(createMessage(), createApi(), undefined, undefined, {
      commandName: 'q',
      invocationDeadline,
    })

    expect(execute).not.toHaveBeenCalled()
    expect(model.mock.calls[0]?.[1].deadline).toBe(
      invocationDeadline - DELIVERY_RESERVE_MS,
    )
    expect(model.mock.calls[1]?.[0].messages).toEqual(
      expect.arrayContaining([
        {
          role: 'tool',
          content: [
            expect.objectContaining({
              toolCallId: 'image-1',
              output: {
                type: 'error-text',
                value: 'Tool timed out after 0ms',
              },
            }),
          ],
        },
      ]),
    )
  })

  test('does not send raw output from tools that are not presentable', async () => {
    const historyTool = tool(
      'get_chat_history',
      mock().mockResolvedValue('[{"message_id":1}]'),
    )
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([historyTool])
    mockModel({
      toolCalls: [toolCall('history-1', 'get_chat_history')],
    }).mockRejectedValue(new Error('model unavailable'))

    await runCommand()

    const [{ responses }] = (delivery.sendResponses as ReturnType<typeof mock>)
      .mock.calls[0]
    expect(JSON.stringify(responses)).not.toContain('message_id')
  })

  test('writes a final answer from unread results after an earlier tool collected media', async () => {
    const tools: AgentTool[] = [
      {
        declaration: {
          type: 'function',
          name: 'find_image',
          description: 'Image',
        },
        execution: ['terminal'],
        execute: mock(async () => {
          return {
            result: 'Voice queued',
            responses: [{ type: 'voice' as const, buffer: Buffer.from('a') }],
          }
        }),
      },
      tool('lookup', mock().mockResolvedValue('verified result: 42')),
    ]
    spyOn(agentTools, 'getAgentTools').mockResolvedValue(tools)
    const model = mockModel(
      {
        text: 'Searching now',
        toolCalls: [
          toolCall('image-1', 'find_image'),
          toolCall('lookup-1', 'lookup'),
        ],
      },
      new Error('model unavailable'),
      'The answer is 42',
    )

    await runCommand()

    expect(model.mock.calls.at(-1)?.[1].metricName).toBe('finalize')
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({ type: 'voice' }),
          { type: 'text', text: 'The answer is 42' },
        ],
      }),
    )
  })

  test('shows a failed terminal call to the model even after an earlier response', async () => {
    const generate = mock()
      .mockImplementationOnce(async () => {
        return {
          result: 'Voice generated',
          responses: [{ type: 'voice' as const, buffer: Buffer.from('a') }],
        }
      })
      .mockRejectedValueOnce(new Error('quota exceeded'))
    const tools: AgentTool[] = [
      tool('make_voice', generate, ['terminal']),
      tool('lookup', mock().mockResolvedValue('data')),
    ]
    spyOn(agentTools, 'getAgentTools').mockResolvedValue(tools)
    const model = mockModel(
      {
        toolCalls: [
          toolCall('voice-1', 'make_voice'),
          toolCall('lookup-1', 'lookup'),
        ],
      },
      {
        text: 'Making the second one',
        toolCalls: [toolCall('voice-2', 'make_voice')],
      },
      'The second voice hit a quota limit',
    )

    await runCommand()

    expect(model).toHaveBeenCalledTimes(3)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({ type: 'voice' }),
          { type: 'text', text: 'The second voice hit a quota limit' },
        ],
      }),
    )
  })

  test('lets the main model choose the SVG tool and delivers its image', async () => {
    const renderTool = tool(
      'render_svg_to_png',
      mock(async () => {
        return {
          result: 'Rendered SVG to PNG (3 bytes)',
          responses: [{ type: 'image' as const, buffer: Buffer.from('png') }],
        }
      }),
      ['after-data', 'terminal'],
    )
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([renderTool])
    const model = mockModel({
      toolCalls: [
        toolCall('svg-call', 'render_svg_to_png', {
          svg: '<svg><circle r="10"/></svg>',
        }),
      ],
    })

    await runAgenticLoop(
      createMessage('/qq draw and show a graph in SVG'),
      createApi(),
      undefined,
      undefined,
      { commandName: 'qq' },
    )

    expect(renderTool.execute).toHaveBeenCalledWith({
      svg: '<svg><circle r="10"/></svg>',
    })
    expect(model).toHaveBeenCalledTimes(1)
    expect(delivery.sendResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        responses: [
          expect.objectContaining({
            type: 'image',
            buffer: Buffer.from('png'),
          }),
        ],
      }),
    )
  })

  test('keeps every tool available for mixed render requests', async () => {
    const renderTool = tool(
      'render_svg_to_png',
      mock().mockResolvedValue('rendered'),
    )
    const searchTool = tool(
      'web_search',
      mock().mockResolvedValue('fresh data'),
    )
    spyOn(agentTools, 'getAgentTools').mockResolvedValue([
      searchTool,
      renderTool,
    ])
    const model = mockModel('done')

    await runAgenticLoop(
      createMessage('search current data and draw an SVG chart'),
      createApi(),
      undefined,
      undefined,
      { commandName: 'q' },
    )

    expect(Object.keys(model.mock.calls[0]?.[0].tools ?? {})).toEqual([
      'web_search',
      'render_svg_to_png',
    ])
  })
})
