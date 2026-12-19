import type { JSONSchema7 } from 'ai'
import type { Api } from 'grammy'

/**
 * Types for Agent Worker.
 *
 * Tools return responses and the agent loop delivers them at the end.
 * Tool declarations use the Interactions API format (type: 'function').
 */

type TelegramApiMethods = Pick<
  Api,
  | 'getFile'
  | 'getChatMember'
  | 'sendMessage'
  | 'sendPhoto'
  | 'sendAudio'
  | 'sendDocument'
  | 'sendVoice'
  | 'sendVideo'
  | 'sendAnimation'
  | 'sendSticker'
  | 'sendDice'
  | 'sendChatAction'
  | 'sendRichMessage'
  | 'sendRichMessageDraft'
  | 'setMessageReaction'
>

export type TelegramApi = Omit<TelegramApiMethods, 'setMessageReaction'> & {
  setMessageReaction?: TelegramApiMethods['setMessageReaction']
  /** Used by the shared widget sender. */
  raw?: Api['raw']
}

// ── Responses ────────────────────────────────────────────────

export interface TextResponse {
  type: 'text'
  text: string
}
export interface RichResponse {
  type: 'rich'
  richMessage: Parameters<Api['sendRichMessage']>[1]
  fallbackText: string
}
export interface ImageResponse {
  type: 'image'
  buffer?: Buffer
  url?: string
  caption?: string
}
export interface VideoResponse {
  type: 'video'
  buffer?: Buffer
  url?: string
  mimeType?: string
  fileName?: string
  caption?: string
}
export interface AudioResponse {
  type: 'audio'
  buffer: Buffer
  mimeType?: string
  fileName?: string
  title?: string
  caption?: string
  delivery?: 'voice' | 'audio'
}
export interface AnimationResponse {
  type: 'animation'
  /** GIF URL or Telegram animation file_id. */
  url?: string
  /** Generated GIF, uploaded instead of url. */
  buffer?: Buffer
  caption?: string
}
export interface VoiceResponse {
  type: 'voice'
  buffer: Buffer
}
export interface StickerResponse {
  type: 'sticker'
  fileId: string
}
export interface DiceResponse {
  type: 'dice'
  emoji: string
}
/** An HTML widget. Only tools running in a private chat may queue one. */
export interface WidgetResponse {
  type: 'widget'
  /** The complete widget document. */
  html: string
  caption?: string
  /** Sent instead when Telegram does not deliver the widget. */
  fallbackText: string
}

export type AgentResponse =
  | TextResponse
  | RichResponse
  | ImageResponse
  | VideoResponse
  | AudioResponse
  | AnimationResponse
  | VoiceResponse
  | StickerResponse
  | DiceResponse
  | WidgetResponse

// ── Tool Declarations (Interactions API format) ──────────────

/** Interactions API function tool declaration */
export interface InteractionFunctionTool {
  type: 'function'
  name: string
  description: string
  parameters?: JSONSchema7
}

export type AgentToolExecutionPolicy =
  | 'after-data'
  /** A successful result is user-facing prose, safe to send if the model fails. */
  | 'presentable'
  | 'serial'
  | 'terminal'

/** Only the model-facing result is logged or sent back to the model. */
export interface ToolReply {
  result: string
  responses: AgentResponse[]
}

export type ReplyTool = AgentTool<ToolReply>

export interface AgentTool<
  Output extends string | ToolReply = string | ToolReply,
> {
  declaration: InteractionFunctionTool
  execute: (args: Record<string, unknown>) => Promise<Output>
  /** Runtime behavior kept beside the tool instead of in name-based registries. */
  execution?: readonly AgentToolExecutionPolicy[]
  /** Override default tool timeout (ms). Used for slow tools like image generation. */
  timeoutMs?: number
  /** Internal tools can be executable without being exposed to the main model. */
  exposeToModel?: boolean
  /** Offered only in the private chat with the bot, where widgets are delivered. */
  privateChatOnly?: boolean
}
