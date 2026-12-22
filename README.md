# AWS serverless Telegram bot

[![serverless](https://img.shields.io/badge/serverless-v4-blue)](http://www.serverless.com)
[![Deploy Latest Main](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/deploy.yml)
[![CodeQL status](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/codeql.yml/badge.svg?branch=main&event=push)](https://github.com/EugeneDraitsev/telegram-bot-app/actions/workflows/codeql.yml)

Serverless Telegram bot built with [grammY](https://github.com/grammyjs/grammY)
and [Serverless Framework](https://github.com/serverless/serverless).

![demo](.github/cat.jpg)

## Using the bot

In an enabled chat, address the bot by name or reply to one of its messages.
You can also use a command directly.

While the bot is answering, edit your question or add a clarification.
Anyone in the conversation can supply relevant details. Reply to the original
question to identify it explicitly. New questions get separate replies.

| Task | Example |
| --- | --- |
| Ask a question | `/q Why is the sky blue?` |
| Check rates and market quotes | `/q How much is 100 ADA in PLN?` or `/q Compare NVDA and SPY` |
| Plot historical prices | `/q Chart Tesla over the last 10 days` or `/q Compare TSLA and SPY over 30 trading sessions` |
| Ask about a message, photo or recording | Reply to it with `/q` or `/q What happens here?` |
| Ask for a more detailed analysis | `/o Compare these two approaches` |
| Create or edit media | `/e` for images, `/gif` for animation, `/omni` for video |
| Generate music | `/lyria` for a clip, `/lyriapro` for a song |
| View chat statistics | `/s` for a 24-hour chart and a signed link to live updates |

Forwarding a recording alone does not request a summary. For channels, enable
`channel_post` updates. The agent can inspect earlier images and videos when
asked. AI-enabled history retains messages and Telegram file IDs for 24 hours.

## Architecture

All 12 Lambda functions run Bun AOT on AWS Graviton (ARM64) with the
`provided.al2023` runtime. The webhook routes updates to FIFO queues. Separate
workers record activity, handle commands and run the agent.

The agent worker routes messages in chat order. It sends new requests to a
standard SQS queue so the same worker can answer them in parallel. Edits and
clarifications go to the matching pending reply in Redis.

<a href=".github/architecture-overview-light.svg">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/architecture-overview-dark.svg">
    <img alt="Architecture overview" src=".github/architecture-overview-light.svg">
  </picture>
</a>

DynamoDB controls AI access. In groups, the bot considers replies to its own
messages and direct addresses. Decisions checks possible nicknames declared
in memory, such as “Бота зовут Луна” or “The bot is called Clock”.

For other messages, the sender must be continuing an exchange with the bot
or completing their own request across consecutive messages. The gate looks
back up to five minutes and ten messages in the same topic for these connections.
Direct replies to the bot have no such time limit. Anyone can still clarify a
pending request.

The reply gate checks intent and cyber abuse together in one Decisions request
using memory and up to 10 earlier messages.
If OpenAI Decisions is unavailable, Gemini Decisions receives the same context.
Registered agent commands skip the reply gate and get a separate safety check.
Redis leases protect against duplicate replies during queue retries. CloudWatch
and SNS alert on ingress failures, configuration read errors, failed digests
and dead-letter queues.

<details>
<summary>Message routing, command safety and live statistics diagrams</summary>

### Message path

Each answer replies to its original message and goes back to the activity
queue for history only. Enable Telegram `edited_message` updates to receive
corrections.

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

</details>

Run `bun run diagram` after editing the [diagram sources](.github/diagram).
See [AGENTS.md](AGENTS.md) for worker responsibilities, media handling and
retry rules. Language model choices and budgets live in
[`models.ts`](src/agent-worker/agent/models.ts).

## Local development

Use the Bun version in [`.bun-version`](.bun-version), Node.js 24 for the
Serverless CLI and Docker for ElasticMQ. Install FFmpeg on `PATH` or set
`FFMPEG_PATH`. Use [`example.env`](example.env) to configure test credentials.

**Local runs can call live services.** Serverless Offline bypasses chat access
reads and worker leases, and permits repeated message IDs. Configuration
writes, Telegram, Redis and provider calls can still reach real services.

```sh
bun install --frozen-lockfile
bun run start
```

POST Telegram updates to `http://localhost:4000/local/` with the
`X-Telegram-Bot-Api-Secret-Token` header. Restart after editing a handler to
recompile it. Use `Ctrl+C` to shut down the local queues.

## Checks

```sh
bun run check
bun run tsc
bun test
bun run aot:smoke
```

Use `bun run fmt` to format code and `bun run audit` to check dependencies.
The AOT smoke test uses local substitutes for AWS, Redis, Telegram and model
providers. It requires FFmpeg. The optional `bun run eval:command-safety`
and `bun run eval:reply-gate` checks make live classification calls with
`OPENAI_API_KEY`. The reply gate check uses synthetic conversations and
verifies both expected skips and model scores. It does not read chat data or send
Telegram messages.

## Deployment

`bun run build` packages the shared Bun executable, fonts and native layers.
GitHub Actions builds on Linux ARM64. Other hosts need Docker with Linux
ARM64 support. Each Lambda keeps its own IAM role, environment and limits.

Pushes to `main` trigger **Deploy Latest Main**. The workflow runs
`bun run deploy` and also supports manual deployment of the latest `main`.

### Owner access

The [admin UI](https://github.com/EugeneDraitsev/telegram-bot-ui) exchanges
the Telegram OIDC code server-side. The API verifies the signed ID token and
owner ID, then issues a 12-hour admin session. Configure these GitHub Actions
values for deployment.

| Variable or secret | Purpose |
| --- | --- |
| `TELEGRAM_OIDC_CLIENT_ID` (variable) | Client ID from BotFather |
| `BOT_OWNER_ID` (variable) | Telegram user ID allowed to manage chats |
| `ADMIN_SESSION_SECRET` (secret) | Signs admin sessions |
| `STATISTICS_ACCESS_SECRET` (secret) | Signs statistics links |

Use separate random secrets of at least 32 characters each, distinct from
the webhook secret. Permanent chat events and statistics have DynamoDB
deletion protection and point-in-time recovery.

## Related projects

- [telegram-bot-ui](https://github.com/EugeneDraitsev/telegram-bot-ui)
- Legacy project [telegram-bot-websockets](https://github.com/EugeneDraitsev/telegram-bot-websockets)
