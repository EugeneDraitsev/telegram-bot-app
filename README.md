# AWS serverless Telegram bot

[![serverless](https://img.shields.io/badge/serverless-v4-blue)](http://www.serverless.com)
[![Deploy Latest Main](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/deploy.yml)
[![CodeQL status](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/codeql.yml/badge.svg?branch=main&event=push)](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/codeql.yml)

Serverless Telegram bot built with [grammY](https://github.com/grammyjs/grammY)
and [Serverless Framework](https://github.com/serverless/serverless).

![demo](.github/cat.jpg)

## Architecture

The Node.js 24 webhook routes messages by command name. Separate Lambda
workers load the handlers. CloudWatch and SNS alert on ingress failures,
configuration read errors, failed digests and dead-letter queues.

<a href=".github/architecture-overview-light.svg">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/architecture-overview-dark.svg">
    <img alt="Architecture overview" src=".github/architecture-overview-light.svg">
  </picture>
</a>

### Message path

Each queue processes one message at a time per chat. Disabled chats skip the
agent queue. Successful replies go back to the activity queue for history only.

<a href=".github/architecture-message-path-light.svg">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/architecture-message-path-dark.svg">
    <img alt="Message path diagram" src=".github/architecture-message-path-light.svg">
  </picture>
</a>

### Command safety

Registered agent commands skip the reply gate. The safety check runs before
dynamic commands, chat generation and tools. New transcripts trigger a second
check in context.

<a href=".github/architecture-command-safety-light.svg">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/architecture-command-safety-dark.svg">
    <img alt="Command cyber-safety flow" src=".github/architecture-command-safety-light.svg">
  </picture>
</a>

### Statistics and live UI

`/s` sends a 24-hour chart and a signed link. The statistics page verifies
access through the WebSocket API, then receives the initial snapshot and live
updates. The activity worker skips broadcasts when it finds no subscribers.

<a href=".github/architecture-stats-ui-light.svg">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/architecture-stats-ui-dark.svg">
    <img alt="Statistics and live UI diagram" src=".github/architecture-stats-ui-light.svg">
  </picture>
</a>

Diagram sources are in [`.github/diagram`](.github/diagram). Run
`bun run diagram` after changing them.

## Runtime

The webhook in `src/telegram-bot` returns quickly after dispatching FIFO SQS
jobs. A Telegram chat id is the message group id, so each chat stays ordered
while different chats run in parallel.

- `activity-worker` records statistics, chat events, AI history, and live UI
  updates.
- `telegram-reply-worker` handles registered non-agent commands.
- `agent-worker` handles commands from `AGENT_COMMANDS`, dynamic commands,
  reply gating, model calls, and tools.
- `websockets` serves authenticated live statistics.
- `sharp-renderer` renders PNG cards and charts.
- `video-trimmer` cuts and reframes Telegram videos and video notes with
  ffmpeg.
- `currency-scheduler` posts scheduled currency digests.
- `admin-api` verifies Telegram OIDC logins and exposes owner-only chat
  configuration reads and writes.

DynamoDB chat configuration controls AI access. Ingress checks it before
enqueueing agent work, and the agent worker checks it again before processing.
Redis leases prevent duplicate Telegram replies when SQS redelivers a message;
activity writes are independently replay-safe. Worker queues use one-message
batches, partial batch responses, and separate dead-letter queues. A failed
record backs off exponentially from 30 seconds instead of waiting out the
queue's visibility timeout, so one failure does not hold its chat's FIFO group
for an hour. If its Redis lease may still be held (a failed release, or a
lease write whose response was lost), it keeps the queue timeout, which
outlasts the lease, so the retry is not skipped as a duplicate. Telegram 400/403 rejections (deleted command, blocked or kicked
bot) are not retried.

The shared Telegram client queues successful outgoing messages for the activity
worker, including command media, agent replies and failure notices, and scheduled
currency posts. These history-only jobs preserve Telegram text, captions, rich
content and media file IDs without adding bot messages to user statistics. History
uses the existing AI allowlist and 24-hour retention; raw history exposes full
messages while recent context contains previews and media markers.

If both an agent response and its failure notice cannot be delivered, the job
is retried, unless Telegram permanently rejected the notice. Once any response
part has been acknowledged by Telegram, a later delivery failure does not
replay the whole job, avoiding duplicate response parts. Delivery errors remain
in the logs.

Permanent chat events and user statistics are retained on stack deletion or
resource replacement, with DynamoDB deletion protection and point-in-time
recovery enabled.

## Agent media

Current, replied-to, and album media is registered in structured
`MESSAGE_CONTEXT` and `MEDIA` blocks with stable `media_id` values and source
message metadata. Historical media remains text-only until the model selects an
exact Telegram `message_id`. When asked about an earlier image or video,
`load_chat_media` downloads media from that message only. The next model
round receives the selected images and video observations. The same limit
of four inspected history items per request covers both types.

The agent waits for album messages and downloads request media only after the
reply gate accepts the message (or an accepted agent command bypasses it).
Downloads run at most three at a time, each with a 10-second deadline covering
metadata and body transfer. The 19 MiB per-file limit is checked before and
during streaming; unavailable or oversized files are skipped.

Recordings follow the same reply rules as other media, including in private
chats. Forwarding a clip alone does not request a summary. Reply to it with
`/q что тут происходит?` or address the bot in a question.
A channel must deliver `channel_post` updates.
Telegram video notes, video documents, rich posts and album items are supported.

The worker inspects up to three recordings at a time with GPT-6.3 Astra.
It sends voice notes as [audio inputs](https://developers.openai.com/api/docs/guides/audio-understanding)
and uses [hosted video reads](https://developers.openai.com/api/docs/guides/tools-video-understanding)
for frames and sound. Each upload is deleted after inspection and expires
after one hour if cleanup fails. The chat model and its fallback receive
the observations alongside the source message. Generation tools keep the
original bytes. Historical recordings are never uploaded automatically.

Media tools use exact ids for explicit selection, omit `mediaIds` for current
request media, and use `[]` for text-only generation. Inline inputs are limited
to 14 MiB for Google media tools, and one request may produce at most one
generated media result.

Omni only edits or extends short clips, so a longer selected video or video
note is re-downloaded and cut to its first seconds by the `video-trimmer`
lambda once the generation slot is claimed. The clip is also centre-cropped to
the 9:16 or 16:9 frame the generation was asked for, because Omni outputs
nothing else and would otherwise re-frame a square video note on its own.
Padding is avoided on purpose: a generator copies black bars into its output.
`bun run prepare:layers` builds both the Sharp and FFmpeg layers. The `build`
and `deploy` scripts run it automatically.

Delivery uses Telegram's native media methods with document fallback. Google
media calls use `GEMINI_API_KEY`
(`GOOGLE_GENERATIVE_AI_API_KEY` also works).

Voice messages use Gemini 3.8 Flash TTS through the Google Interactions API,
with `Kore` as the default voice. The `generate_voice` tool accepts a built-in
voice or reusable `voice_...` ID, a delivery `style`, and a `voice_description`
for a fictional character's timbre. Described voices are created for one
request and deleted after synthesis, including on failure; cleanup failures
are logged. Existing voice IDs are never deleted. Voice design and speech
generation each get a 90-second deadline, with a 240-second total tool budget
including encoding and cleanup. Audio is converted from WAV to Ogg/Opus by
the shared ffmpeg layer attached to the agent worker. The 32 MiB WAV and 8 MiB
encoded-audio bounds cover the model's full audio output budget, including
long passages spoken slowly.

The agent worker has a 13-minute deadline to accommodate model fallbacks,
data-gathering rounds and voice generation before delivery. Every model and
tool call in the tool loop is clamped to the Lambda's remaining time minus a
60-second delivery reserve, and a tool that has no time left is never started. Its Redis
processing lease lasts 14 minutes; the agent queue's visibility timeout is
78 minutes (six times the worker deadline), which only applies when the worker
is killed before it can schedule its own retry. Rate-limited (serial) tools
run one at a time, at most two per round, while other calls in the round run
in parallel. Excess serial calls return explicit tool results so the model can
combine queries or request them in a later round. If the model cannot write a
final answer, only tools marked `presentable` (web search) may be sent as-is;
raw tool output such as history or memory never reaches the chat.

### Command cyber safety

Registered agent commands (including `/q` and `/o`) bypass engagement gating,
but first pass a text cyber-abuse check using the
[OpenAI Decisions API](https://developers.openai.com/api/reference/resources/decisions/methods/create)
with Luna. A custom predicate evaluates the current request, its replied-to
text and the last 10 history lines, so a request that only points at earlier
messages ("do what was asked above") is judged against them; a cyber-abuse
probability of 0.5 or above blocks further processing.
Classification keeps the original stripped request before media instructions are
added. A registered command identity triggers the check even when a direct or
retried delivery omits the ingress bypass flag.
This is the application's classification rubric, not an official OpenAI ban-risk
score. One 429 or 5xx is retried within the same timeout; classification
refusals, invalid responses and other API errors fail closed.

Rejected requests receive a short refusal generated by the cheap safety role,
without passing the original request, history or tools to that generation call.
A fixed message covers refusal-generation failure; classification outages get a
retry-later message. Allowed commands keep their normal chat model and reasoning.
Voice notes fall back to OpenAI `gpt-transcribe` if native audio analysis fails.
For registered commands, the bot checks the typed request first, then checks any
new transcripts and video observations in context before executing the command.
It reduces abuse reaching the main model and does not guarantee account access.

Agent model calls and Decisions share a hashed, stable Telegram sender identifier
across chats. Anonymous/channel messages use their sender-chat identity, with a
chat identity as the last fallback. Chat IDs remain separate in logs and metrics.

`bun run eval:command-safety` runs a small labelled live evaluation with
`OPENAI_API_KEY`.
It makes classification calls only, without writing production metrics; it never
invokes Astra or executes the labelled requests. An optional output path saves
the report.

### Model selection

Language models, reasoning effort and fallbacks are configured in
`src/agent-worker/agent/models.ts`. Ordinary replies and `/q` use GPT-6.3 Astra
at `low` effort and fall back to Claude Fable 5.2 at `medium` effort.
`/o` runs Claude Fable 5.2 at `xhigh`
effort (`ANTHROPIC_API_KEY`) and falls back to GPT-6 Astra at medium reasoning.
Chat roles also cap the tool loop: `/o` may run eight tool rounds, other
messages four, and no new round starts after 150s or 90s respectively. A loop
that stops before the model reads its last tool results gets a final answer
pass without tools.
Media models belong to their services;
the shared Gemini image model is defined in `src/common/utils/gemini-image.utils.ts`.

Image routing and quality are configured in
`src/agent-worker/services/image-generation.ts`:

| Request | Model | Quality | Fallback |
| --- | --- | --- | --- |
| Ordinary image request | Nano Banana 3 | Provider default | GPT Image 2.6 Flare (low) |
| `/e`, `/ee`, `/gp`, `/de` | GPT Image 2.6 Sunburst | medium | None |
| `/ge` | Nano Banana 3 | Provider default | None |
| `/ci`, `/cs` and scheduled currency backgrounds | Nano Banana 3 | Provider default | Local gradient |
| GIF request, including `/gif` | GPT Image 2.6 Sunburst | medium | None |

Currency backgrounds allow two 15-second attempts. For chat images, each model
is called once. Ordinary requests reserve 55 seconds for
each provider; explicit commands allow 110 seconds for the selected model.
The tool has a 120-second total budget. `tool.model_call` records each actual
model, with `fallbackFrom` and `toolCallId` to connect related calls.

`generate_gif` creates a short looping animated GIF from text with the Images
API's `gif` output format. The API's own default of 9 frames at 200 ms plays at
5 fps and looks choppy, so the tool defaults to 16 frames at 80 ms (12.5 fps,
1.28 seconds). The agent sets `frameCount` (2-16) and `frameDurationMs`
(20-2000, in 10 ms steps) only when a user asks for a frame rate, speed or
length; out-of-range values are clamped to the API limits. With selected media,
the same Sunburst model uses `/images/edits` with `gif` output. Still images
are passed as references; one selected GIF or Telegram MP4 animation is rebuilt
from its first and last reference frames through the existing video trimmer.
This recreates the animation rather than preserving its exact original motion.
GIF edit requests stay with Sunburst; Omni handles explicitly requested video
output. The AI SDK does not accept the `gif` format yet, so these calls go to
the Images API directly. One attempt gets 160 seconds within a 170-second API
budget; the tool also reserves 60 seconds for frame extraction. The GIF is
uploaded with `sendAnimation`.

The API caps a GIF request by a total pixel budget it does not publish, and it
rejected 24 frames left at `size: auto`. The tool therefore asks for the
largest square frame, in multiples of 16 up to 1024 px, that keeps every frame
within the documented 4K image maximum: 720 px for 16 frames. If the API still
rejects the request with HTTP 400, it logs `gif_gen.timing_fallback` with the
API error and retries once, within the same deadline, with the API's own
timing (9 frames of 200 ms at `size: auto`).

## Local development

Docker must be running. Start Serverless Offline and its ElasticMQ container:

```sh
bun run start
```

The local webhook accepts POST requests at `http://localhost:4000/local/`.
Serverless Offline runs the handlers in Node.js. Both `/s` and `/x` invoke
the local Sharp renderer on port 3002. The AOT build is optional.
Use test credentials and data. Telegram, DynamoDB and Redis can still reach
real services with the default configuration.
Stop with `Ctrl+C` so Serverless can remove ElasticMQ cleanly.

Outside AWS, video trimming and voice encoding use `ffmpeg` on `PATH`;
point `FFMPEG_PATH` at a binary to override that.

During `serverless-offline`, the read-only chat authorization gates are open,
FIFO deduplication ids include a nonce, and Redis worker leases are bypassed.
This lets the same Telegram `message_id` run repeatedly without reading the
production chat-configuration table. The framework alone sets `IS_OFFLINE`;
deployed Lambdas never receive it. Configuration writes are not emulated.

## Owner admin API

The admin dashboard uses Telegram's authorization-code OIDC flow. The UI
exchanges the one-time code server-side, then this service verifies the signed
Telegram ID token and requires its user id to equal `BOT_OWNER_ID`. Successful
logins receive a separate 12-hour admin session; AWS credentials are never sent
to the UI.

Configure these deployment values:

- repository variable `TELEGRAM_OIDC_CLIENT_ID` from BotFather;
- repository secret `ADMIN_SESSION_SECRET` with at least 32 random characters;
- repository secret `STATISTICS_ACCESS_SECRET` with at least 32 random
  characters, separate from the webhook secret, to sign `/stats` links;
- the existing repository variable `BOT_OWNER_ID` with the sole allowed
  Telegram user id.

The Lambda role can only scan the chat configuration/statistics tables and
read or update the configuration table. It has no Redis, queue, model, or bot
token access.

## Checks

```sh
bun run audit
bun run check
bun run tsc
bun test
bun run build
```

Lambda bundles use Serverless Framework 4's built-in esbuild support. The
separate `serverless-esbuild` plugin and its transitive `braces` dependency are
not needed. `bun run audit` runs the full audit without advisory exclusions.

Use the Bun version in `.bun-version` for installs and tests. Run `bun run fmt`
to apply formatting and import sorting. Tests use Bun's built-in test runner
and mocks from `bun:test`. The TypeScript check still uses `tsc`.

Keep the webhook small by declaring non-agent command names in
`src/telegram-bot/reply-command-names.ts`. Register the implementations only
through `setup-reply-commands.ts`. The dispatch test checks that they match.

### Bun AOT experiment

The deployed functions still use Node.js 24 on arm64. Run `bun run aot:smoke`
for compiled programs or `bun run aot:standalone` for standalone binaries.
Both run the webhook against a local Lambda Runtime API, verify FIFO dispatch
for every registered command, then feed the captured messages to a separately
compiled reply worker. The worker runs each reply handler and serializes
Telegram requests. The checks include real Sharp PNGs for `/s`, `/x` and
currency, a private metrics widget, text fallbacks and duplicate delivery.
The two renderer failures in the logs are intentional.

The tests use synthetic data and local substitutes for Telegram, AWS, Redis
and external providers. They stop at the queue for agent commands. The
renderer runs outside the compiled programs. No cloud credentials are needed.

On Linux arm64, `bun run aot:package` produces `.layers/aot/layer.zip`
(the exact Bun runtime and executable bootstrap) and `webhook.zip` (the AOT
program including the AWS SDK). Keep these two artifacts together.
`standalone.zip` contains a self-contained executable built with `--trim`.
Run the Bun AOT webhook experiment manually from GitHub Actions to build
all three archives without AWS permissions. Pushes do not trigger this workflow.
The additional `reply.aot` artifact is a test harness with mocked providers
and must stay out of deployment packages.
The experimental runtime supports only the webhook's async handler and the
context fields it uses.

To benchmark the same revision, run `bun run build` and put all three Linux
archives in `.layers/aot/`. Use the AWS CLI and SDK with the same account.
`bun run aot:benchmark --run` creates three temporary 512 MB arm64 functions,
one layer, a private S3 bucket and an execution role without attached policies
in eu-central-1. It makes 180 billable invocations, then deletes the resources.
If interrupted, use the printed `tg-bun-probe-` name to identify any leftovers.

The probe sends a synthetic Telegram update without a message. It exercises
webhook startup, authentication and parsing, with no queue writes, model
calls or live bot credentials. Each function receives 20 rounds of three
calls. An environment variable changes between rounds. Lambda REPORT lines
identify actual cold starts. Output pairs are p50 and p95. Total time is
initialization plus handler duration and excludes API Gateway and transit.

The initial comparison with Bun 1.5.0 on the slim webhook measured 20 cold
and 40 warm calls per variant. Each row uses the same 512 MB allocation.

| Runtime | Cold total p50 / p95 (ms) | Warm total p50 / p95 (ms) | Peak memory p50 (MB) |
| --- | ---: | ---: | ---: |
| Node.js 24 | 293.55 / 383.92 | 1.88 / 2.11 | 102 |
| Bun standalone | 310.41 / 322.41 | 1.14 / 1.28 | 58 |
| Bun layer | 327.12 / 395.55 | 1.14 / 1.36 | 60 |

Median warm billed time was 2 ms for all three. The small cold sample and
absence of real message traffic limit what these results say about tail
latency and costs in production.

## Related projects

- [telegram-bot-ui](https://github.com/EugeneDraitsev/telegram-bot-ui)
- Legacy: [telegram-bot-websockets](https://github.com/EugeneDraitsev/telegram-bot-websockets)
