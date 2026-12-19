import { readFileSync } from 'node:fs'

import {
  MAX_SERIAL_TOOL_CALLS_PER_ROUND,
  TOOL_CALL_TIMEOUT_MS,
} from '../src/agent-worker/agent/config'
import {
  CHAT_ROLE,
  DEEP_CHAT_ROLE,
  REPLY_GATE_ROLE,
  WEB_SEARCH_TOTAL_TIMEOUT_MS,
} from '../src/agent-worker/agent/models'
import { OMNI_VIDEO_TOOL_TIMEOUT_MS } from '../src/agent-worker/services/google-media'
import { VOICE_TOOL_TIMEOUT_MS } from '../src/agent-worker/services/google-tts'
import { IMAGE_TOOL_TIMEOUT_MS } from '../src/agent-worker/services/image-generation'
import { codeExecutionTool } from '../src/agent-worker/tools/code-execution.tool'
import { WORKER_LEASE_TTL_SECONDS } from '../src/common/utils/sqs.utils'

function yaml(file: string) {
  return Bun.YAML.parse(readFileSync(file, 'utf8'))
}

type Lambda = {
  environment?: Record<string, unknown>
  timeout?: number
  reservedConcurrency?: number
  events?: unknown[]
}
const { provider, functions } = yaml('serverless.yml') as {
  provider: Lambda & { timeout: number }
  functions: Record<string, Lambda>
}
const { Resources: resources } = yaml('resources.yml') as {
  Resources: Record<string, { Properties: Record<string, unknown> }>
}
const { Resources: roles } = yaml('iamRoles.yml') as {
  Resources: Record<
    string,
    { Properties: { Policies: { PolicyDocument: { Statement: unknown[] } }[] } }
  >
}
const statements = (role: string) =>
  roles[role].Properties.Policies.flatMap(
    (policy) => policy.PolicyDocument.Statement,
  )
const timeout = (name: string) => functions[name].timeout ?? provider.timeout
const workers = ['Reply', 'Agent', 'Activity']

describe('Lambda configuration', () => {
  test('keeps the Offline adapter local and selects the matching AOT handler for every Lambda', () => {
    const { params } = yaml('serverless.yml') as {
      params: Record<string, unknown>
    }
    expect(params).toMatchObject({
      default: { runtime: 'provided.al2023' },
      local: { runtime: 'nodejs24.x', handler: 'tools/aot/offline.handler' },
    })
    expect(provider).toMatchObject({
      runtime: '${param:runtime}',
      architecture: 'arm64',
    })
    for (const [name, fn] of Object.entries(functions)) {
      expect(fn).toMatchObject({ handler: "${param:handler, '" + name + "'}" })
    }
  })

  test('supplies the shared configuration and requires an explicit owner', () => {
    expect(provider).toMatchObject({
      versionFunctions: false,
      environment: {
        CHAT_CONFIGURATION_TABLE_NAME:
          '${self:custom.chatConfigurationTableName}',
        AGENTIC_BOT_ENABLED: expect.stringContaining('env:AGENTIC_BOT_ENABLED'),
        BOT_OWNER_ID: '${env:BOT_OWNER_ID}',
        ACTIVITY_WORKER_QUEUE_URL: { Ref: 'TelegramActivityWorkerQueue' },
        ACTIVITY_WORKER_QUEUE_NAME: '${self:custom.activityWorkerQueueName}',
        SQS_ENDPOINT: expect.stringContaining('sqsEndpointByStage'),
        CHAT_USER_STATISTICS_USER_ID_INDEX_NAME:
          '${self:custom.chatUserStatisticsUserIdIndexName}',
      },
    })
    expect(functions['telegram-bot'].environment).toMatchObject({
      TOKEN: '${env:TOKEN}',
    })
    expect(timeout('telegram-bot')).toBeLessThanOrEqual(10)
  })

  test.each(['OPENAI_CHAT_IDS', 'IS_OFFLINE'])(
    'keeps %s out of deployed environments',
    (key) => {
      for (const { environment } of [provider, ...Object.values(functions)]) {
        expect(environment ?? {}).not.toHaveProperty(key)
      }
    },
  )

  test('provides admin API credentials and a chat access route', () => {
    const api = functions['telegram-admin-api']
    expect(api.environment).toMatchObject({
      TELEGRAM_OIDC_CLIENT_ID: '${env:TELEGRAM_OIDC_CLIENT_ID}',
      ADMIN_SESSION_SECRET: '${env:ADMIN_SESSION_SECRET}',
    })
    expect(api.events).toContainEqual({
      http: { path: '/chats/{chatId}/access', method: 'get' },
    })
  })

  test('passes configuration to the steps that actually package the service', () => {
    const envFor = (file: string, job: string, run: string) => {
      const { jobs } = yaml('.github/workflows/' + file + '.yml') as {
        jobs: Record<
          string,
          { steps: { run?: string; env?: Record<string, string> }[] }
        >
      }
      return jobs[job].steps.find((step) => step.run === run)?.env
    }
    expect(
      envFor('deploy', 'deploy', 'bun run deploy')?.WORKER_FAILURE_ALERT_EMAIL,
    ).toContain('vars.WORKER_FAILURE_ALERT_EMAIL')
    expect(envFor('pull-request', 'checks', 'bun run build')).toMatchObject({
      TELEGRAM_OIDC_CLIENT_ID: '${{vars.TELEGRAM_OIDC_CLIENT_ID}}',
      ADMIN_SESSION_SECRET: expect.stringMatching(/^ci-placeholder/),
    })
  })
})

describe('Lambda access', () => {
  const config =
    'arn:aws:dynamodb:*:*:table/${self:custom.chatConfigurationTableName}'
  const stats =
    'arn:aws:dynamodb:*:*:table/${self:custom.chatUserStatisticsTableName}'
  const arn = (name: string) => ({ 'Fn::GetAtt': [name, 'Arn'] })

  test.each([
    'TelegramReplyWorkerRole',
    'TelegramAgentWorkerRole',
    'CurrencySchedulerRole',
  ])('%s can enqueue outgoing history', (role) => {
    expect(statements(role)).toContainEqual({
      Effect: 'Allow',
      Action: ['sqs:SendMessage'],
      Resource: [arn('TelegramActivityWorkerQueue')],
    })
  })

  test('ingress can only read configuration and enqueue messages', () => {
    const grants = statements('TelegramIngressRole')
    expect(grants).toHaveLength(2)
    expect(grants).toContainEqual({
      Effect: 'Allow',
      Action: ['dynamodb:GetItem'],
      Resource: [config],
    })
    expect(grants).toContainEqual({
      Effect: 'Allow',
      Action: ['sqs:SendMessage'],
      Resource: workers.map((w) => arn('Telegram' + w + 'WorkerQueue')),
    })
  })

  test('activity worker can query the subscriptions index', () => {
    expect(statements('TelegramActivityWorkerRole')).toContainEqual({
      Effect: 'Allow',
      Action: 'dynamodb:Query',
      Resource:
        'arn:aws:dynamodb:*:*:table/${self:custom.websocketConnectionsTableName}/index/${self:custom.websocketConnectionsChatIdIndexName}',
    })
  })

  test('admin API can update configuration and only read statistics', () => {
    const grants = statements('TelegramAdminApiRole')
    expect(grants).toHaveLength(2)
    expect(grants).toContainEqual({
      Effect: 'Allow',
      Action: ['dynamodb:GetItem', 'dynamodb:Scan', 'dynamodb:UpdateItem'],
      Resource: [config],
    })
    expect(grants).toContainEqual({
      Effect: 'Allow',
      Action: ['dynamodb:BatchGetItem', 'dynamodb:Scan', 'dynamodb:Query'],
      Resource: [
        stats,
        stats + '/index/${self:custom.chatUserStatisticsUserIdIndexName}',
      ],
    })
  })
})

describe('worker deadlines and delivery', () => {
  test.each(workers)(
    '%s processes one message at a time per batch with a bounded poller',
    (worker) => {
      const name = 'telegram-' + worker.toLowerCase() + '-worker'
      const queue = 'Telegram' + worker + 'WorkerQueue'
      const fn = functions[name]
      expect(fn.reservedConcurrency).toBeGreaterThan(0)
      expect(fn.events).toContainEqual({
        sqs: {
          arn: { 'Fn::GetAtt': [queue, 'Arn'] },
          batchSize: 1,
          functionResponseType: 'ReportBatchItemFailures',
          maximumConcurrency: worker === 'Agent' ? 3 : fn.reservedConcurrency,
        },
      })
      expect(resources[queue].Properties.FifoQueue).toBe(true)
      expect(
        resources[queue].Properties.VisibilityTimeout,
      ).toBeGreaterThanOrEqual(timeout(name) * 6)
    },
  )

  test('keeps FIFO routing available while independent answers run concurrently', () => {
    const fn = functions['telegram-agent-worker']
    expect(fn.events).toContainEqual({
      sqs: {
        arn: { 'Fn::GetAtt': ['TelegramAnswerWorkerQueue', 'Arn'] },
        batchSize: 1,
        functionResponseType: 'ReportBatchItemFailures',
        maximumConcurrency: 5,
      },
    })
    expect(fn.reservedConcurrency).toBe(8)
    expect(resources.TelegramAnswerWorkerQueue.Properties.FifoQueue).toBeFalsy()
    expect(
      resources.TelegramAnswerWorkerQueue.Properties.VisibilityTimeout,
    ).toBeGreaterThanOrEqual(timeout('telegram-agent-worker') * 6)
    expect(statements('TelegramAgentWorkerRole')).toContainEqual({
      Effect: 'Allow',
      Action: ['sqs:SendMessage'],
      Resource: [{ 'Fn::GetAtt': ['TelegramAnswerWorkerQueue', 'Arn'] }],
    })
  })

  test.each(['telegram-reply-worker', 'telegram-agent-worker'])(
    'lease outlives the %s Lambda timeout',
    (name) => {
      expect(WORKER_LEASE_TTL_SECONDS).toBeGreaterThan(timeout(name))
    },
  )

  test.each([
    ['chat', CHAT_ROLE],
    ['deep chat', DEEP_CHAT_ROLE],
  ])(
    'fits the %s tool loop and delivery inside the worker deadline',
    (_, role) => {
      const workerTimeoutMs = timeout('telegram-agent-worker') * 1000
      const dataRoundTimeoutMs =
        Math.max(
          WEB_SEARCH_TOTAL_TIMEOUT_MS,
          codeExecutionTool.timeoutMs ?? TOOL_CALL_TIMEOUT_MS,
        ) * MAX_SERIAL_TOOL_CALLS_PER_ROUND
      const toolRoundTimeoutMs = Math.max(
        dataRoundTimeoutMs,
        VOICE_TOOL_TIMEOUT_MS,
        OMNI_VIDEO_TOOL_TIMEOUT_MS,
        IMAGE_TOOL_TIMEOUT_MS,
      )
      // The loop budget stops new rounds, so one round can still run past it.
      // Its model call and the final answer take three attempts at most: the
      // fallback runs once. Add one reply-gate request and a minute for
      // loading and delivery.
      const workflowTimeoutMs =
        REPLY_GATE_ROLE.timeoutMs +
        role.toolLoopBudgetMs +
        role.timeoutMs * 3 +
        toolRoundTimeoutMs +
        60_000
      expect(workerTimeoutMs).toBeGreaterThan(workflowTimeoutMs)
    },
  )
})

describe('DynamoDB retention', () => {
  test('keeps the user chat index keys-only', () => {
    expect(
      resources.ChatUserStatisticsTable.Properties.GlobalSecondaryIndexes,
    ).toContainEqual(
      expect.objectContaining({
        IndexName: '${self:custom.chatUserStatisticsUserIdIndexName}',
        Projection: { ProjectionType: 'KEYS_ONLY' },
      }),
    )
  })

  test('expires only ephemeral WebSocket connections', () => {
    const expiring = Object.entries(resources).filter(
      ([, r]) => 'TimeToLiveSpecification' in r.Properties,
    )
    expect(expiring.map(([name]) => name)).toEqual([
      'ChatWebsocketConnectionsTable',
    ])
    expect(
      resources.ChatWebsocketConnectionsTable.Properties
        .TimeToLiveSpecification,
    ).toEqual({ AttributeName: 'ttl', Enabled: true })
  })

  test.each([
    'ChatEventsTable',
    'ChatUserStatisticsTable',
    'ChatConfigurationTable',
  ])('protects permanent data in %s', (name) => {
    expect(resources[name]).toMatchObject({
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        DeletionProtectionEnabled: true,
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      },
    })
  })
})

describe('failure alerts', () => {
  const alert = {
    Threshold: 0,
    ComparisonOperator: 'GreaterThanThreshold',
    AlarmActions: [{ Ref: 'WorkerFailureAlertsTopic' }],
  }

  test('alarms on failed configuration reads from ingress and all workers', () => {
    const groups = Object.values(resources)
      .map((r) => r.Properties)
      .filter((p) => p.FilterPattern === '"chat_configuration.read_failed"')
      .map((p) => p.LogGroupName)
    expect(groups).toHaveLength(4)
    for (const fn of [
      'bot',
      'replyDashworker',
      'agentDashworker',
      'activityDashworker',
    ]) {
      expect(groups).toContainEqual({ Ref: 'TelegramDash' + fn + 'LogGroup' })
    }
    expect(
      resources.ChatConfigurationReadFailureAlarm.Properties,
    ).toMatchObject({ ...alert, MetricName: 'ReadFailures' })
  })

  test('alerts on ingress failures, including handled errors', () => {
    expect(resources.IngressHandlerErrorMetricFilter.Properties).toMatchObject({
      FilterPattern: '"Bot handler error"',
      LogGroupName: { Ref: 'TelegramDashbotLogGroup' },
    })
    const alarm = resources.IngressFailureAlarm.Properties
    expect(alarm).toMatchObject(alert)
    for (const MetricName of ['HandlerErrors', 'Errors', 'Throttles']) {
      expect(alarm.Metrics).toContainEqual(
        expect.objectContaining({
          MetricStat: expect.objectContaining({
            Metric: expect.objectContaining({ MetricName }),
          }),
        }),
      )
    }
  })

  test('alerts on failed currency posts without retrying', () => {
    expect(resources.CurrencySchedulerFailureAlarm.Properties).toMatchObject({
      ...alert,
      MetricName: 'Errors',
      Dimensions: [
        {
          Name: 'FunctionName',
          Value: { Ref: 'CurrencyDashschedulerLambdaFunction' },
        },
      ],
    })
    expect(functions['currency-scheduler']).toHaveProperty(
      'maximumRetryAttempts',
      0,
    )
  })

  test.each([...workers, 'Answer'])(
    'alerts on the first message in the %s DLQ',
    (worker) => {
      const dlq = 'Telegram' + worker + 'WorkerDlq'
      expect(resources[dlq + 'Alarm'].Properties).toMatchObject({
        ...alert,
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Dimensions: [
          { Name: 'QueueName', Value: { 'Fn::GetAtt': [dlq, 'QueueName'] } },
        ],
      })
    },
  )
})
