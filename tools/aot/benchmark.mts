// Manual experiment. No production role, queue, API Gateway or Telegram token.
import {
  Lambda,
  waitUntilFunctionActiveV2,
  waitUntilFunctionUpdatedV2,
} from '@aws-sdk/client-lambda'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const region = 'eu-central-1'
const name = 'tg-bun-probe-' + randomUUID()
const lambda = new Lambda({ region, maxAttempts: 1 })
const wait = { client: lambda, minDelay: 1, maxDelay: 3, maxWaitTime: 90 }
const cleanup: (() => unknown)[] = []
const variables = {
  TOKEN: '1:sample',
  TELEGRAM_BOT_INFO:
    '{"id":1,"username":"sample_bot","is_bot":true,"first_name":"Sample"}',
  TELEGRAM_WEBHOOK_SECRET: 'sample',
}
const payload = Buffer.from(
  JSON.stringify({
    headers: { 'x-telegram-bot-api-secret-token': 'sample' },
    body: '{"update_id":1}',
  }),
)

function aws(...args: string[]) {
  return execFileSync(
    'aws',
    [...args, '--region', region, '--no-cli-pager', '--output', 'text'],
    { encoding: 'utf8' },
  ).trim()
}

async function invoke(FunctionName: string) {
  const result = await lambda.invoke({
    FunctionName,
    Payload: payload,
    LogType: 'Tail',
  })
  const tail = Buffer.from(result.LogResult ?? '', 'base64').toString()
  const response = JSON.parse(Buffer.from(result.Payload ?? []).toString())
  if (result.FunctionError || response.statusCode !== 200)
    throw new Error('Probe failed: ' + tail)
  const report =
    tail.split('\n').find((line) => line.startsWith('REPORT ')) ?? ''
  function field(key: string) {
    const value = Number(report.split(key + ': ')[1]?.split(' ')[0])
    if (!Number.isFinite(value))
      throw new Error('Missing ' + key + ' in ' + tail)
    return value
  }
  return {
    init: report.includes('Init Duration:') ? field('Init Duration') : 0,
    duration: field('Duration'),
    billed: field('Billed Duration'),
    memory: field('Max Memory Used'),
  }
}

async function sample(FunctionName: string) {
  const samples = []
  for (let round = 0; round < 20; round++) {
    // Change only a dummy variable to force a new environment. Classify by REPORT.
    if (round) {
      await lambda.updateFunctionConfiguration({
        FunctionName,
        Environment: { Variables: { ...variables, ROUND: String(round) } },
      })
      await waitUntilFunctionUpdatedV2(wait, { FunctionName })
    }
    for (let i = 0; i < 3; i++) samples.push(await invoke(FunctionName))
  }
  for (const cold of [true, false]) {
    const rows = samples.filter((row) => Boolean(row.init) === cold)
    if (!rows.length)
      throw new Error('No ' + (cold ? 'cold' : 'warm') + ' samples')
    function stats(values: number[]) {
      const sorted = values.sort((a, b) => a - b)
      return [0.5, 0.95].map((p) =>
        Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)),
      )
    }
    console.log(
      JSON.stringify({
        FunctionName,
        cold,
        count: rows.length,
        initMs: stats(rows.map((row) => row.init)),
        totalMs: stats(rows.map((row) => row.init + row.duration)),
        billedMs: stats(rows.map((row) => row.billed)),
        maxMemoryMB: stats(rows.map((row) => row.memory)),
        meanGBSeconds:
          rows.reduce((sum, row) => sum + row.billed, 0) / rows.length / 2000,
      }),
    )
  }
}

async function run() {
  const node = readFileSync('.serverless/telegram-telegram-bot.zip')
  const layerProgram = readFileSync('.layers/aot/webhook.zip')
  const standalone = readFileSync('.layers/aot/standalone.zip')
  console.log('Temporary AWS resources in', region, name)
  // The execution role can be assumed by Lambda but has no permissions.
  const role = aws(
    'iam',
    'create-role',
    '--role-name',
    name,
    '--assume-role-policy-document',
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Service: 'lambda.amazonaws.com' },
          Action: 'sts:AssumeRole',
        },
      ],
    }),
    '--query',
    'Role.Arn',
  )
  cleanup.push(() => aws('iam', 'delete-role', '--role-name', name))

  // The compressed layer exceeds Lambda's direct upload limit.
  aws(
    's3api',
    'create-bucket',
    '--bucket',
    name,
    '--create-bucket-configuration',
    'LocationConstraint=' + region,
  )
  cleanup.push(() => aws('s3api', 'delete-bucket', '--bucket', name))
  aws(
    's3api',
    'put-object',
    '--bucket',
    name,
    '--key',
    'layer.zip',
    '--body',
    '.layers/aot/layer.zip',
  )
  cleanup.push(() =>
    aws('s3api', 'delete-object', '--bucket', name, '--key', 'layer.zip'),
  )
  const layer = await lambda.publishLayerVersion({
    LayerName: name,
    Content: { S3Bucket: name, S3Key: 'layer.zip' },
    CompatibleArchitectures: ['arm64'],
    CompatibleRuntimes: ['provided.al2023'],
  })
  cleanup.push(() =>
    lambda.deleteLayerVersion({
      LayerName: name,
      VersionNumber: layer.Version,
    }),
  )
  const functions = []
  if (!layer.LayerVersionArn) throw new Error('Missing layer ARN')
  for (const [variant, ZipFile] of Object.entries({
    node,
    layer: layerProgram,
    standalone,
  })) {
    const FunctionName = name + '-' + variant
    await lambda.createFunction({
      FunctionName,
      Role: role,
      Architectures: ['arm64'],
      MemorySize: 512,
      Timeout: 10,
      Runtime: variant === 'node' ? 'nodejs24.x' : 'provided.al2023',
      Handler:
        variant === 'node' ? 'src/telegram-bot/index.default' : 'bootstrap',
      Code: { ZipFile },
      Layers: variant === 'layer' ? [layer.LayerVersionArn] : [],
      Environment: { Variables: variables },
    })
    cleanup.push(() => lambda.deleteFunction({ FunctionName }))
    await waitUntilFunctionActiveV2(wait, { FunctionName })
    functions.push(FunctionName)
  }
  const results = await Promise.allSettled(functions.map(sample))
  for (const result of results)
    if (result.status === 'rejected') throw result.reason
}

if (!process.argv.includes('--run'))
  throw new Error('Pass --run to create temporary, billable Lambda resources')
try {
  await run()
} finally {
  for (const remove of cleanup.reverse()) {
    try {
      await remove()
    } catch (error) {
      console.error('Cleanup failed for', name, error)
      process.exitCode = 1
    }
  }
  lambda.destroy()
}
