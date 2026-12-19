import { $ } from 'bun'
import { mkdir, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const native = process.platform === 'linux' && process.arch === 'arm64'
const directory = resolve('.layers/aot', native ? 'standalone' : 'linux-arm64')

if (native) {
  // Exercise the same executable and media dependencies that go to Lambda.
  await $`bun run aot:smoke`.env({
    ...process.env,
    FFMPEG_PATH: resolve('.layers/ffmpeg/bin/ffmpeg'),
    NODE_PATH: resolve('.layers/sharp/nodejs/node_modules'),
  })
} else {
  // Bun AOT targets its host. Keep Linux dependencies inside the container.
  await mkdir(directory, { recursive: true })
  const image = 'oven/bun:' + (await Bun.file('.bun-version').text()).trim()
  const mounts = [
    'src',
    'tools',
    'bun.lock',
    'package.json',
    'tsconfig.json',
  ].flatMap((path) => ['-v', resolve(path) + ':/app/' + path + ':ro'])
  const output = directory + ':/app/.layers/aot/standalone'
  await $`docker run --rm --platform linux/arm64 -w /app ${mounts} -v ${output} ${image} sh -c 'bun install --frozen-lockfile && bun run aot:compile'`
}

const binary = Bun.file(resolve(directory, 'bootstrap'))
const header = Buffer.from(await binary.slice(0, 20).arrayBuffer())
if (header.readUInt32BE(0) !== 0x7f454c46 || header.readUInt16LE(18) !== 183) {
  throw new Error('Expected an ARM64 Linux bootstrap')
}

// Explicit entries keep test binaries and source files out of the service ZIP.
const fonts = (await readdir('fonts')).map((name) => 'fonts/' + name)
const archive = new Bun.Archive(
  {
    bootstrap: { data: binary, mode: 0o755 },
    ...Object.fromEntries(fonts.map((path) => [path, Bun.file(path)])),
  },
  { format: 'zip' },
)
await Bun.write('.layers/aot/lambdas.zip', archive)
