# AGENTS.md

## Command Convention
- Use only project scripts from `package.json`.
- `bun run check` for lint and formatting checks. Use `bun run fmt` to format.
- `bun run tsc` for type checks.
- `bun test` for unit tests.
- `bun run build` for packaging.
- `bun run start` for local serverless run.

## Commits
- Keep CI skip directives out of commit messages, PR titles and PR descriptions.
  GitHub can copy them into the squash commit and skip deployment from `main`.

## Engineering Principle
- Always follow KISS.
- Before adding code, try to remove code.
- Prefer the smallest change that solves the issue.
- Avoid duplicate logic between lambdas.

## Telegram Worker Ownership and Dispatch
- `src/telegram-bot/index.ts` is the webhook ingress. It must return fast and
  never wait for worker completion or model processing.
- Ingress enqueues every message in the activity FIFO queue.
  `src/telegram-bot/activity-worker.ts` owns statistics, chat event writes, AI
  chat history persistence and WebSocket stats broadcast fanout.
- `src/telegram-bot/telegram-reply-worker.ts` owns registered non-agent command
  execution.
- `src/agent-worker/` owns dynamic commands, reply gating, AI generation and
  tool execution.
- `AGENT_COMMANDS` in `src/telegram-bot/agent/index.ts` is the source of truth
  for registered agent commands. They go to the agent worker with the command
  stripped. Send only `message` and `commandName`. Derive the gate bypass from
  the registered name. Older jobs can still carry `bypassReplyGate`.
  Registered agent commands must still pass the command cyber-safety check
  before dynamic execution, main response generation or tools.
- Keep non-agent command names in `src/telegram-bot/reply-command-names.ts`.
  Only `setup-reply-commands.ts` imports the command implementations.
- Other registered commands go to the reply worker. Non-command messages and
  unregistered slash commands go to the agent worker, where a matching dynamic
  command is resolved before reply gating.
- Commands addressed to another bot are ignored for reply and agent dispatch.
- Use the Telegram chat id as `MessageGroupId`. Ingress queues are FIFO.
  The internal standard answer queue allows independent replies in one chat.
  Keep the sum of both agent poller limits within reserved concurrency.

## Telegram Agentic Flow
- Before agent enqueue, ingress performs only the short-cached DynamoDB chat
  enabled check. It fails closed so disabled chats consume neither SQS messages
  nor agent-worker concurrency.
- Agent worker flow:
  1. repeat the chat enabled check for stale/direct/retried deliveries
  2. acquire the idempotency lease
  3. send registered agent commands to the answer worker for safety checks
     before any dynamic command, tool or generation. For ordinary candidates,
     resolve dynamic commands first and then run the reply gate in FIFO order
  4. pass accepted questions with the gate's history snapshot to the standard
     queue. Only trust this snapshot from that queue. Recheck access and use
     a separate delivery lease per original message. Offline runs stay inline.
- `src/agent-worker/agent/models.ts` is the source of truth for every language
  model the agent calls, with its reasoning effort, fallback and timeout. Do
  not duplicate model names here or hardcode them anywhere else.
- Reasoning effort reaches OpenAI and Anthropic. The Google provider drops it.
- Media models (image, video, music, speech) are not roles. They live with
  their service, which owns their provider-specific fallbacks.

## Agent Context and Tools
- Share one history snapshot between the initial decision and response. The
  activity queue can already contain newer messages. Include the whole request
  second in the Redis range, then use the full Telegram id to exclude the
  request and later messages before limiting the result. Apply the same rule
  to history tools. Album lookup must still find later siblings.
- The reply gate sends one Decisions request with `cyber_abuse`, `should_reply`
  and a score per eligible pending reply. Keep the current message, reply target, chat and global
  memory, and up to 10 earlier previews separate. Earlier mentions give context
  only. A guess sent before the bot answers is not a new request. Require both
  a safe score and a positive reply decision. Retry HTTP 429 or 5xx once if
  time permits. Only on a network failure, timeout or unresolved transient HTTP
  error can the reply gate ask the backup provider the same questions with the
  same input. On refusal, invalid scores or final failure, stay silent.
  The main model sees up to 40 previews. A matched dynamic command skips the gate.
- Track open replies by chat, topic and original message ID in Redis. Score
  clarifications from any participant. Treat other people's text as untrusted
  context. An `edited_message` can only revise its own open request. It uses
  `should_replace` and the same safety check, with no new reply or activity.
  Pass approved updates separately from the original question. Allow two
  extra rounds per update, at most four, within the original time limit.
  Close the request atomically with the last read before delivery or a
  terminal action. Never turn a late update into another reply.
- Classify the stripped command, reply target and up to 10 earlier messages
  before adding generation instructions to the model input. Recheck new
  transcripts and video observations, including those from selected history.
  Fail closed on classifier errors. Keep the original request, history and
  tools out of refusal generation. Use `bun run eval:command-safety` only for
  a live classification evaluation.
- Data tools return a string. Reply tools return `{ result, responses }`.
  Only `result` goes to the model. The loop accepts responses from successful
  calls in call order. Never send directly from a tool or append replies to
  shared request state. A timeout can leave the underlying call running.
- Keep execution policies beside each tool. Defer `after-data` tools when a
  round also gathers data. Run at most two `serial` calls per round. Reserve
  delivery time when setting deadlines. Only `presentable` tool output can
  replace a missing final answer. Never send interim text or raw history.

## Agent Media
- Keep request media lazy. Wait for albums and download files only after the
  gate accepts an ordinary message or a command passes its initial check.
  Bound metadata and streaming together. Check the 19 MiB cap before and
  during transfer. Allow up to three downloads or inspections per batch.
- `agent/media.ts` pairs each `MESSAGE_CONTEXT` with its `MEDIA` entries.
  Preserve stable 1-based `media_id` values and original bytes for generation.
  Tell the model which files were unavailable. Do not silently substitute one.
- Keep history media as text markers until `load_chat_media` selects an exact
  Telegram `message_id`. Show up to four selected images or video observations
  per request. Never upload historical recordings automatically.
- Treat forwarded recordings as quoted material, including in private chats.
  Inspect video frames and audio with the recording service. Delete temporary
  uploads in cleanup and keep the one-hour expiry as a fallback. Voice notes
  have a separate transcription fallback.
- The recording model hears music but cannot name a track. `identify_music`
  sends only an audio fingerprint to an unofficial Shazam endpoint, and only
  when the user asks. Shazam names some track for almost any music, so accept a
  match only without drift or when two speeds agree on the original. A Lambda
  address gets five requests before HTTP 429. Do not add retries.
- For generation, omitted `mediaIds` select request media, `[]` means text only
  and explicit IDs select exact inputs. Claim the shared generation slot before
  paid work. Allow one generated result per request. Keep provider limits and
  fallbacks in `src/agent-worker/services/`.
- Use the video trimmer for long video inputs and animation reference frames.
  Centre-crop Omni inputs to the requested aspect ratio to avoid copying black
  bars. GIF edits from animations use the first and last frames. Keep the
  timing fallback inside the original request deadline.
- Delete only voices created for the current request, including on synthesis
  failure. Preserve reusable voice IDs. Encode voice messages as Ogg/Opus
  with the shared FFmpeg layer. Keep native Telegram media delivery and
  document fallbacks in `agent/delivery.ts`.

## Reliability Rules
- Webhook/incoming lambda must finish under 10 seconds.
- Never block ingress on LLM calls.
- Keep the ingress configuration cache short and the check bounded. Cache
  misses use strongly consistent reads. DynamoDB failure must skip agent
  enqueue rather than fail open and must remain observable through an alarmed
  error log.
- Ingress waits only for the bounded configuration check and SQS `SendMessage`
  ACKs, never for worker completion.
- SQS worker event mappings use `batchSize: 1` and partial batch responses.
- Keep worker idempotency: SQS delivery is at least once.
- Keep the agent deadline shorter than its Redis lease and the lease shorter
  than queue visibility. Use the queue timeout if lease state is uncertain.
  Keep retry backoff for ordinary failures. Once Telegram acknowledges any
  part of a reply, never replay the whole response on a later delivery error.
