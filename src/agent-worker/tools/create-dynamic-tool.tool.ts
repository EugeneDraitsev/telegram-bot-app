/**
 * Tool for creating/updating dynamic tools in Redis.
 */

import type { AgentTool } from '../types'
import { requireToolContext } from './context'
import {
  type DynamicToolDefinition,
  dynamicToolDefinitionSchema,
  normalizeDynamicToolInput,
} from './dynamic-tools'
import {
  getDynamicToolsRawByScope,
  getErrorMessage,
  isMessageAuthorChatAdmin,
  logger,
  saveDynamicToolsRaw,
} from '@tg-bot/common'

const RESERVED_TOOL_NAMES = new Set<string>([
  'get_market_quote',
  'get_market_history',
  'render_market_chart',
  'get_datetime',
  'code_execution',
  'random_number',
  'random_choice',
  'magic_8_ball',
  'telegram_dice',
  'search_image',
  'render_latex',
  'render_svg_to_png',
  'send_widget',
  'generate_or_edit_image',
  'generate_gif',
  'generate_video_with_omni',
  'generate_music_with_lyria',
  'search_video',
  'search_gif',
  'animate_text',
  'generate_voice',
  'get_weather',
  'get_chat_history',
  'load_chat_media',
  'identify_music',
  'get_memory',
  'update_memory',
  'create_dynamic_tool',
  'web_search',
])

function uniqueByName(tools: DynamicToolDefinition[]): DynamicToolDefinition[] {
  const byName = new Map<string, DynamicToolDefinition>()
  for (const tool of tools) {
    byName.set(tool.name, tool)
  }
  return [...byName.values()]
}

function getRawToolName(rawTool: unknown): string | undefined {
  if (!rawTool || typeof rawTool !== 'object') {
    return undefined
  }

  const normalized = normalizeDynamicToolInput(
    rawTool as Record<string, unknown>,
  )
  return typeof normalized.name === 'string' ? normalized.name : undefined
}

function parseDynamicToolList(rawTools: unknown[]): DynamicToolDefinition[] {
  const parsedTools: DynamicToolDefinition[] = []
  for (const rawTool of rawTools) {
    if (!rawTool || typeof rawTool !== 'object') {
      continue
    }

    const parsed = dynamicToolDefinitionSchema.safeParse(
      normalizeDynamicToolInput(rawTool as Record<string, unknown>),
    )
    if (!parsed.success) {
      continue
    }
    parsedTools.push(parsed.data)
  }

  return uniqueByName(parsedTools)
}

export const createDynamicToolTool: AgentTool = {
  declaration: {
    type: 'function',
    name: 'create_dynamic_tool',
    description:
      'Create or update a dynamic command in Redis for the current chat. Persist the final command object, not a partial patch. template is required. For web_search commands, template is the exact query text sent into web_search and may include {{input}}. stickerFileId must be the exact full Telegram sticker.file_id value. animationFileId must be the exact full Telegram animation.file_id value of a GIF.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'Tool name (lowercase, underscores, 2-64 chars, e.g. "check_btc")',
        },
        description: {
          type: 'string',
          description: 'What the tool does (8-500 chars)',
        },
        action: {
          type: 'string',
          description: 'Action type',
          enum: ['send_text', 'web_search', 'get_weather'],
        },
        template: {
          type: 'string',
          description:
            'Required final template. For send_text this is the outgoing message. For web_search this is the exact search query text sent into web_search. Use {{input}} only when extra command arguments should be inserted. Max 2000 chars.',
        },
        searchFormat: {
          type: 'string',
          description:
            'Output format for web_search results. Does not change the query text.',
          enum: ['brief', 'detailed', 'list'],
        },
        stickerFileId: {
          type: 'string',
          description:
            'Optional Telegram sticker file_id to send together with the command response',
        },
        animationFileId: {
          type: 'string',
          description:
            'Optional Telegram GIF animation.file_id to send together with the command response',
        },
        enabled: {
          type: 'boolean',
          description: 'Whether the tool is enabled. Default: true',
        },
      },
      required: ['name', 'description', 'action', 'template'],
    },
  },
  execute: async (args) => {
    const { message, api } = requireToolContext()
    const chatId = message.chat?.id
    if (!chatId) {
      throw new Error('Error creating dynamic tool: Chat ID is missing')
    }

    if (!(await isMessageAuthorChatAdmin(message, api))) {
      throw new Error(
        'Error creating dynamic tool: only chat administrators can change persistent commands',
      )
    }

    try {
      const normalizedArgs = normalizeDynamicToolInput(args)
      const existingRawTools = await getDynamicToolsRawByScope(chatId, {
        fresh: true,
      })
      const existingTools = parseDynamicToolList(existingRawTools)
      const existingTool =
        typeof normalizedArgs.name === 'string'
          ? existingTools.find((tool) => tool.name === normalizedArgs.name)
          : undefined

      // A command sends one media: a new sticker or GIF replaces the stored one.
      const replacesMedia = Boolean(
        normalizedArgs.stickerFileId || normalizedArgs.animationFileId,
      )
      const parsed = dynamicToolDefinitionSchema.safeParse({
        ...existingTool,
        ...(replacesMedia && {
          stickerFileId: undefined,
          animationFileId: undefined,
        }),
        ...normalizedArgs,
      })
      if (!parsed.success) {
        throw new Error(parsed.error.message)
      }

      const definition: DynamicToolDefinition = {
        ...parsed.data,
        enabled: parsed.data.enabled ?? existingTool?.enabled ?? true,
      }

      if (RESERVED_TOOL_NAMES.has(definition.name)) {
        throw new Error(
          `"${definition.name}" conflicts with built-in tool name`,
        )
      }

      const mergedTools = [
        ...existingRawTools.filter(
          (rawTool) => getRawToolName(rawTool) !== definition.name,
        ),
        definition,
      ]

      const saved = await saveDynamicToolsRaw(mergedTools, chatId)
      if (!saved) {
        throw new Error('failed to save in Redis')
      }

      logger.info(
        {
          chatId,
          toolName: definition.name,
          action: definition.action,
          hasSticker: Boolean(definition.stickerFileId),
          hasAnimation: Boolean(definition.animationFileId),
        },
        'Dynamic tool saved',
      )

      return `Dynamic tool "/${definition.name}" saved to chat scope`
    } catch (error) {
      const errorMsg = getErrorMessage(error)
      logger.error(
        {
          chatId,
          toolName:
            typeof args.name === 'string'
              ? normalizeDynamicToolInput(args).name
              : undefined,
          error,
        },
        'Dynamic tool save failed',
      )
      throw new Error(`Error creating dynamic tool: ${errorMsg}`)
    }
  },
}
