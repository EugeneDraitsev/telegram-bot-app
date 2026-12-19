import { marketChart } from '../services/market-chart'
import { getMarketHistory, intervals } from '../services/market-history'
import type { AgentTool, ReplyTool } from '../types'
import { requireToolContext } from './context'
import { renderSvgTool } from './render-svg.tool'

export const marketHistoryTool: AgentTool<string> = {
  declaration: {
    type: 'function',
    name: 'get_market_history',
    description:
      'Fetch historical prices for charts, comparisons or analysis. One Yahoo Finance symbol per call. Call in parallel for comparisons. Use days for calendar days, sessions only for trading days, or from/to for dates. Short intraday windows depend on provider retention.',
    parameters: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description:
            'Exact Yahoo ticker, e.g. TSLA, SPY, ^GSPC, ADA-USD, EURPLN=X, BZ=F.',
        },
        days: {
          type: 'integer',
          minimum: 1,
          description: 'Calendar days including the end date. Default 30.',
        },
        sessions: {
          type: 'integer',
          minimum: 1,
          description: 'Last N actual trading dates. Daily bars only.',
        },
        from: {
          type: 'string',
          description: 'Inclusive YYYY-MM-DD in exchange time.',
        },
        to: {
          type: 'string',
          description: 'Inclusive YYYY-MM-DD. Defaults to today.',
        },
        interval: {
          type: 'string',
          enum: intervals,
          description: 'Default 1d.',
        },
        ohlcv: {
          type: 'boolean',
          description: 'Include open, high, low and volume if needed.',
        },
      },
      required: ['symbol'],
    },
  },
  execute: async (args) => {
    const context = requireToolContext()
    const series = await getMarketHistory(args)
    const { bars, ...meta } = series
    const seriesId = (context.marketSeries ??= []).push(series)
    const closes = bars.map((b) => b.close)
    const first = closes[0]
    const last = closes.at(-1)!
    // Keep full-resolution data in this request, not in every model turn.
    const limit = args.ohlcv ? 60 : 120
    const sample =
      bars.length <= limit
        ? bars
        : Array.from(
            { length: limit },
            (_, i) => bars[Math.round((i * (bars.length - 1)) / (limit - 1))],
          )
    return JSON.stringify({
      ...meta,
      seriesId,
      count: bars.length,
      first,
      last,
      minClose: Math.min(...closes),
      maxClose: Math.max(...closes),
      changePercent: first > 0 ? (last / first - 1) * 100 : undefined,
      sampled: sample.length < bars.length,
      columns: args.ohlcv
        ? ['time', 'open', 'high', 'low', 'close', 'volume']
        : ['time', 'close'],
      rows: sample.map((b) =>
        args.ohlcv
          ? [b.time, b.open, b.high, b.low, b.close, b.volume]
          : [b.time, b.close],
      ),
    })
  },
}

export const renderMarketChartTool: ReplyTool = {
  execution: ['after-data', 'terminal'],
  timeoutMs: renderSvgTool.timeoutMs,
  declaration: {
    type: 'function',
    name: 'render_market_chart',
    description:
      'Send a PNG from full historical series returned by get_market_history in this request. Compares shared timestamps only. Use caption to explain the chart in the user language.',
    parameters: {
      type: 'object',
      properties: {
        seriesIds: {
          type: 'array',
          items: { type: 'integer' },
          minItems: 1,
          maxItems: 4,
          description: 'One to four seriesId values from get_market_history.',
        },
        mode: {
          type: 'string',
          enum: ['price', 'percent'],
          description:
            'Defaults to price for one series, percentage change from the first shared point for multiple.',
        },
        caption: {
          type: 'string',
          description: 'Optional short Telegram caption.',
        },
      },
      required: ['seriesIds'],
    },
  },
  execute: async ({ seriesIds, mode, caption }) => {
    const { marketSeries } = requireToolContext()
    if (
      !Array.isArray(seriesIds) ||
      seriesIds.length < 1 ||
      seriesIds.length > 4 ||
      new Set(seriesIds).size !== seriesIds.length
    ) {
      throw new Error('Provide one to four distinct series IDs')
    }
    const series = seriesIds.map((id) => {
      const entry = Number.isInteger(id) && marketSeries?.[id - 1]
      if (!entry)
        throw new Error(
          'Load this series with get_market_history before plotting',
        )
      return entry
    })
    const relative = mode ? mode === 'percent' : series.length > 1
    return renderSvgTool.execute({
      svg: marketChart(series, relative),
      caption,
    })
  },
}
