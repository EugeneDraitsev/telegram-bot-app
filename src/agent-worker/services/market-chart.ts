import type { MarketSeries } from './market-history'
import { escapeHtml } from '@tg-bot/common'

const colors = ['#54e1c4', '#91b5ff', '#ffc569', '#ed95c2']
const number = (value: number) =>
  value.toLocaleString('en-US', { maximumSignificantDigits: 6 })
const percent = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(2)}%`
const label = (
  x: number,
  y: number,
  text: string,
  size = 22,
  color = '#a4b8ce',
  anchor = 'start',
) =>
  `<text x="${x}" y="${y}" text-anchor="${anchor}" font-size="${size}" fill="${color}">${escapeHtml(text)}</text>`

// Keep first, last and local extremes without exceeding the SVG byte budget on long histories.
function plotIndices(values: number[]) {
  const size = Math.ceil(values.length / 900)
  const indices = new Set([0, values.length - 1])
  for (let i = 0; i < values.length; i += size) {
    const group = values.slice(i, i + size)
    indices.add(i + group.indexOf(Math.min(...group)))
    indices.add(i + group.indexOf(Math.max(...group)))
  }
  return [...indices].sort((a, b) => a - b)
}

export function marketChart(series: MarketSeries[], relative: boolean) {
  const first = series[0]
  if (
    !first ||
    series.length > colors.length ||
    series.some((s) => s.interval !== first.interval)
  ) {
    throw new Error('Chart one to four series with the same interval')
  }
  if (!relative && series.some((s) => s.unit !== first.unit)) {
    throw new Error('Use percentage change to compare different currencies')
  }
  const sources = series.map(
    (s) => new Map(s.bars.map((b) => [b.time, b.close])),
  )
  const times = [...sources[0].keys()].filter((time) =>
    sources.every((s) => s.has(time)),
  )
  if (times.length < 2)
    throw new Error(
      'Need at least two common timestamps. Use a longer period or daily bars.',
    )
  const lines = sources.map((source, i) => {
    const start = source.get(times[0])!
    if (relative && start <= 0)
      throw new Error('Use price mode for non-positive starting values')
    const prices = times.map((time) => source.get(time)!)
    const changes = prices.map((p) => (p / start - 1) * 100)
    return {
      color: colors[i],
      symbol: series[i].symbol,
      values: relative ? changes : prices,
      last: prices.at(-1)!,
      change: start > 0 ? percent(changes.at(-1)!) : '',
    }
  })
  const low = Math.min(...lines.map((line) => Math.min(...line.values)))
  const high = Math.max(...lines.map((line) => Math.max(...line.values)))
  const pad = (high - low) * 0.1 || Math.abs(high) * 0.01 || 1
  const top = high + pad
  const range = high - low + 2 * pad
  const x = (i: number) => Math.round(54 + (935 * i) / (times.length - 1))
  const y = (v: number) => Math.round(204 + (354 * (top - v)) / range)
  const day = first.interval === '1d'
  const sameYear = times[0].slice(0, 4) === times.at(-1)!.slice(0, 4)
  const ticks = Math.min(day && sameYear ? 7 : 4, times.length)
  const title =
    series.length === 1
      ? [first.symbol, first.name?.slice(0, 32)].filter(Boolean).join('   ·   ')
      : series.map((s) => s.symbol).join('   /   ')
  const unit = relative ? '%' : (first.unit ?? '')
  const out = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="720" viewBox="0 0 1200 720" font-family="DejaVu Sans, sans-serif">',
    '<rect width="1200" height="720" fill="#101c2d"/>',
    '<defs><linearGradient id="tint" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#54e1c4" stop-opacity=".24"/><stop offset="1" stop-color="#54e1c4" stop-opacity="0"/></linearGradient></defs>',
    label(54, 58, title.slice(0, 51), 34, '#f1f7ff'),
    label(
      54,
      100,
      `${times[0].slice(0, 10)}  —  ${times.at(-1)!.slice(0, 10)}    ·    ${first.interval}    ·    ${unit}`,
      23,
    ),
  ]
  const base = 10 ** Math.floor(Math.log10(range / 5))
  const step =
    [1, 1.5, 2, 2.5, 5, 10].find((n) => n * base >= range / 5)! * base
  for (let i = 0; i < 7; i++) {
    const value = (Math.floor(top / step) - i) * step
    if (value < top - range) break
    out.push(
      `<path d="M54 ${y(value)} H989" stroke="${value === 0 ? '#8596aa' : '#304258'}" stroke-width="1.5"/>`,
      label(1020, y(value) + 8, number(value) + (relative ? '%' : ''), 21),
    )
  }
  for (let i = 0; i < ticks; i++) {
    const ix = Math.round((i * (times.length - 1)) / (ticks - 1))
    const time = times[ix]
    const date = day
      ? time.slice(sameYear ? 5 : 0)
      : time.slice(5, 16).replace('T', ' ')
    out.push(
      label(
        x(ix),
        608,
        date,
        21,
        '#b3c4d8',
        i === 0 ? 'start' : i === ticks - 1 ? 'end' : 'middle',
      ),
    )
  }
  for (const [i, line] of lines.entries()) {
    const { color, values, last, symbol, change } = line
    const points = plotIndices(values)
      .map((j) => `${x(j)},${y(values[j])}`)
      .join(' ')
    const left = 54 + i * Math.floor(1110 / lines.length)
    if (lines.length === 1)
      out.push(`<polygon points="54,559 ${points} 989,559" fill="url(#tint)"/>`)
    const legend =
      lines.length === 1
        ? `${number(last)} ${first.unit ?? ''}    ${change}`
        : `${symbol}  ${relative ? change : number(last)}`
    out.push(
      label(left, 163, legend, lines.length === 1 ? 36 : 24, color),
      `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>`,
      `<circle cx="989" cy="${y(values.at(-1)!)}" r="8" fill="${color}"/>`,
    )
    if (times.length <= 15) {
      values.forEach((v, j) =>
        out.push(`<circle cx="${x(j)}" cy="${y(v)}" r="5" fill="${color}"/>`),
      )
    }
  }
  const info = [
    [
      ...new Set(
        series.map((s) =>
          s.source === 'CoinGecko' ? 'CoinGecko (00:00 UTC)' : s.source,
        ),
      ),
    ].join(' / '),
    day ? (series.length === 1 ? first.timeZone : 'Shared dates') : 'UTC',
    `${times.length} bars`,
    series.some(
      (s) => s.latestBarMayBePartial && s.bars.at(-1)?.time === times.at(-1),
    )
      ? 'Last bar may be partial'
      : '',
  ].filter(Boolean)
  out.push(
    '<path d="M54 644 H1146" stroke="#304258"/>',
    label(54, 690, info.join('    ·    '), info[0].length > 24 ? 17 : 21),
    '</svg>',
  )
  return out.join('')
}
