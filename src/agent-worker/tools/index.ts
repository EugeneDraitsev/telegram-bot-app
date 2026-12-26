/**
 * Agent tools.
 *
 * Tools return data and optional Telegram responses for the loop to deliver.
 */

import type { Chat } from 'grammy/types'

import type { AgentTool } from '../types'
import { animateGifTool } from './animate-gif.tool'
import { codeExecutionTool } from './code-execution.tool'
import { createDynamicToolTool } from './create-dynamic-tool.tool'
import { dateTimeTool } from './datetime.tool'
import { telegramDiceTool } from './dice.tool'
import {
  executeDynamicCommandFromMessage,
  loadDynamicTools,
} from './dynamic-tools'
import { generateGifTool } from './generate-gif.tool'
import { generateImageTool } from './generate-image.tool'
import { generateVoiceTool } from './generate-voice.tool'
import { getHistoryTool } from './get-history.tool'
import { identifyMusicTool } from './identify-music.tool'
import { loadChatMediaTool } from './load-chat-media.tool'
import { generateMusicTool } from './lyria-music.tool'
import { magic8BallTool } from './magic8ball.tool'
import { marketHistoryTool, renderMarketChartTool } from './market-history.tool'
import { marketQuoteTool } from './market-quote.tool'
import { getMemoryTool, updateMemoryTool } from './memory.tool'
import { generateVideoTool } from './omni-video.tool'
import { randomChoiceTool, randomNumberTool } from './random.tool'
import { renderLatexTool } from './render-latex.tool'
import { renderSvgTool } from './render-svg.tool'
import { searchGifTool } from './search-gif.tool'
import { searchImageTool } from './search-image.tool'
import { searchVideoTool } from './search-video.tool'
import { sendWidgetTool } from './send-widget.tool'
import { weatherTool } from './weather.tool'
import { webSearchTool } from './web-search.tool'

export type { RegisteredToolMedia } from './context'
// Context management
export {
  getToolMetricAttribution,
  MAX_MODEL_INSPECTION_MEDIA,
  queueModelInspectionMedia,
  registerToolMediaBuffers,
  requireToolContext,
  runWithToolCallContext,
  runWithToolContext,
  takePendingModelInspectionMedia,
  trackToolModelCall,
} from './context'
export { executeDynamicCommandFromMessage }

const baseAgentTools: AgentTool[] = [
  webSearchTool,
  marketQuoteTool,
  marketHistoryTool,
  renderMarketChartTool,
  dateTimeTool,
  codeExecutionTool,
  randomNumberTool,
  randomChoiceTool,
  magic8BallTool,
  telegramDiceTool,
  searchImageTool,
  renderLatexTool,
  renderSvgTool,
  sendWidgetTool,
  generateImageTool,
  generateGifTool,
  generateVideoTool,
  generateMusicTool,
  searchVideoTool,
  searchGifTool,
  animateGifTool,
  generateVoiceTool,
  weatherTool,
  getHistoryTool,
  loadChatMediaTool,
  identifyMusicTool,
  getMemoryTool,
  updateMemoryTool,
  createDynamicToolTool,
]

const baseToolNames = new Set<string>(
  baseAgentTools
    .map((tool) => tool.declaration.name)
    .filter((name): name is string => name != null),
)

/** Widgets reach only the private chat with the bot, so their tools stay there. */
export function isToolAvailableInChat(
  tool: AgentTool,
  chat: Pick<Chat, 'type'>,
): boolean {
  return !tool.privateChatOnly || chat.type === 'private'
}

export function getBaseAgentTools(): AgentTool[] {
  return [...baseAgentTools]
}

/**
 * Resolve all tools for a specific chat:
 * - static built-in tools
 * - optional dynamic tools from Redis
 */
export async function getAgentTools(chatId?: number): Promise<AgentTool[]> {
  const tools = getBaseAgentTools()
  const dynamicTools = await loadDynamicTools(chatId, baseToolNames)
  return dynamicTools.length ? [...tools, ...dynamicTools] : tools
}
