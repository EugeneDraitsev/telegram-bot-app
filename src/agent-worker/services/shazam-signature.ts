import { crc32 } from 'node:zlib'

/**
 * Shazam audio signature, ported from shazamio-core (MIT, Copyright (c) 2024 dotX12):
 * https://github.com/shazamio/shazamio-core/tree/master/src/fingerprinting
 *
 * The constants below define the format. Changing one breaks matching.
 */
export const SIGNATURE_SAMPLE_RATE = 16_000

const FRAME = 2048
const HOP = 128
const BINS = FRAME / 2 + 1
const HISTORY = 256

/** A frame is judged once every later frame in its neighbourhood exists. */
const PEAK_LAG = 45
const REFERENCE_LAG = 48
const SPREAD_BACK_LAGS = [1, 3, 6]
const BIN_NEIGHBOURS = [2, 3, 6, 9]
const TIME_NEIGHBOUR_LAGS = [4, 7, 14, 21, 28, 35, 42].flatMap((distance) => [
  REFERENCE_LAG - distance,
  REFERENCE_LAG + distance,
])
const MIN_PEAK_POWER = 1 / 64
/** Upper edges in Hz of the four bands, which start at 250 Hz. */
const BAND_EDGES = [520, 1450, 3500, 5501]

// numpy.hanning(FRAME + 2)[1:-1]
const WINDOW = Float64Array.from(
  { length: FRAME },
  (_, i) => Math.sin((Math.PI * (i + 1)) / (FRAME + 1)) ** 2,
)

/** In-place radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const size = re.length
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let span = 2; span <= size; span *= 2) {
    const half = span / 2
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / span
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      for (let a = k; a < size; a += span) {
        const b = a + half
        const real = re[b] * cos - im[b] * sin
        const imag = re[b] * sin + im[b] * cos
        re[b] = re[a] - real
        im[b] = im[a] - imag
        re[a] += real
        im[a] += imag
      }
    }
  }
}

function powerSpectrum(samples: Int16Array, end: number): Float64Array {
  const re = new Float64Array(FRAME)
  const im = new Float64Array(FRAME)
  for (let i = 0; i < FRAME; i++) {
    // Samples before the start of the clip are silence.
    re[i] = (samples[end - FRAME + i] ?? 0) * WINDOW[i]
  }
  fft(re, im)
  return Float64Array.from({ length: BINS }, (_, bin) =>
    Math.max((re[bin] ** 2 + im[bin] ** 2) / 131_072, 1e-10),
  )
}

const logMagnitude = (power: number) =>
  Math.max(Math.log(power), 1 / 64) * 1477.3 + 6144

interface Peak {
  frame: number
  magnitude: number
  /** In 1/64 of an FFT bin. */
  bin: number
}

function findPeaks(samples: Int16Array): Peak[][] {
  const bands: Peak[][] = BAND_EDGES.map(() => [])
  const silence = new Float64Array(BINS)
  const powers: Float64Array[] = Array.from({ length: HISTORY }, () => silence)
  const spreads: Float64Array[] = Array.from({ length: HISTORY }, () => silence)

  const hops = Math.floor(samples.length / HOP)
  for (let hop = 0; hop < hops; hop++) {
    const slot = (lag: number) => (hop - lag + HISTORY) % HISTORY
    const power = powerSpectrum(samples, (hop + 1) * HOP)
    const spread = power.map((value, bin) =>
      bin < BINS - 2 ? Math.max(value, power[bin + 1], power[bin + 2]) : value,
    )
    for (const lag of SPREAD_BACK_LAGS) {
      if (lag > hop) continue
      const earlier = spreads[slot(lag)]
      for (let bin = 0; bin < BINS; bin++) {
        earlier[bin] = Math.max(earlier[bin], spread[bin])
      }
    }
    powers[slot(0)] = power
    spreads[slot(0)] = spread
    if (hop < PEAK_LAG) continue

    const candidate = powers[slot(PEAK_LAG)]
    const reference = spreads[slot(REFERENCE_LAG)]
    const neighbours = TIME_NEIGHBOUR_LAGS.map((lag) => spreads[slot(lag)])
    for (let bin = 10; bin <= 1014; bin++) {
      const value = candidate[bin]
      const below = bin - 1
      if (
        value < MIN_PEAK_POWER ||
        value < reference[below] ||
        !BIN_NEIGHBOURS.every(
          (distance) =>
            value > reference[below - distance] &&
            value > reference[below + distance],
        ) ||
        !neighbours.every((frame) => value > frame[below])
      )
        continue

      const magnitude = logMagnitude(value)
      const left = logMagnitude(candidate[bin - 1])
      const right = logMagnitude(candidate[bin + 1])
      // The vertex of a parabola through the peak and its two neighbours.
      const vertex = ((right - left) * 32) / (magnitude * 2 - left - right)
      const refined = bin * 64 + Math.trunc(vertex || 0)
      const hz = Math.floor((refined * 125) / 1024)
      if (hz < 250) continue
      bands[BAND_EDGES.findIndex((edge) => hz < edge)]?.push({
        frame: hop - PEAK_LAG,
        magnitude: Math.trunc(magnitude),
        bin: refined,
      })
    }
  }
  return bands
}

function words(...values: number[]): Buffer {
  const buffer = Buffer.alloc(values.length * 4)
  for (const [i, value] of values.entries()) buffer.writeUInt32LE(value, i * 4)
  return buffer
}

function encodeBand(peaks: Peak[], band: number): Buffer {
  const chunks: Buffer[] = []
  let previous = 0
  for (const { frame, magnitude, bin } of peaks) {
    let delta = frame - previous
    if (delta >= 0xff) {
      chunks.push(Buffer.from([0xff]), words(frame))
      delta = 0
    }
    const chunk = Buffer.alloc(5)
    chunk.writeUInt8(delta)
    chunk.writeUInt16LE(Math.min(magnitude, 0xffff), 1)
    chunk.writeUInt16LE(bin, 3)
    chunks.push(chunk)
    previous = frame
  }
  const body = Buffer.concat(chunks)
  return Buffer.concat([
    words(0x60030040 + band, body.length),
    body,
    Buffer.alloc((4 - (body.length % 4)) % 4),
  ])
}

/** Fingerprint 16 kHz mono PCM. Undefined when the clip has nothing to match. */
export function createShazamSignature(samples: Int16Array): string | undefined {
  const bands = findPeaks(samples)
  if (!bands.some((peaks) => peaks.length)) return undefined

  const body = Buffer.concat(
    bands.flatMap((peaks, band) =>
      peaks.length ? [encodeBand(peaks, band)] : [],
    ),
  )
  const length = body.length + 8
  const signature = Buffer.concat([
    words(0xcafe2580, 0, length, 0x94119c00, 0, 0, 0, 3 << 27, 0, 0),
    words(samples.length + SIGNATURE_SAMPLE_RATE * 0.24, 0x7c0000),
    words(0x40000000, length),
    body,
  ])
  signature.writeUInt32LE(crc32(signature.subarray(8)), 4)
  return `data:audio/vnd.shazam.sig;base64,${signature.toString('base64')}`
}
