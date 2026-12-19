import { $ } from 'bun'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import sharp from 'sharp'

import { invoke } from './offline.js'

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
const zip = '.layers/aot/lambdas.zip'
await Bun.write(zip, archive)

// No workspace node_modules in the task directory. Only the staged layer can
// satisfy the external Sharp import, just as on Lambda.
if (native) {
  const task = await mkdtemp(resolve(tmpdir(), 'telegram-aot-'))
  try {
    await $`unzip -q ${zip} -d ${task}`
    await $`cmp ${resolve(directory, 'bootstrap')} ${task}/bootstrap`
    const renderer = (await invoke(
      'sharp-renderer',
      {
        svg: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><text x="1" y="20">Я</text></svg>',
      },
      {
        awsRequestId: crypto.randomUUID(),
        getRemainingTimeInMillis: () => 15000,
      },
      {
        NODE_PATH: resolve('.layers/sharp/nodejs/node_modules'),
        FONTCONFIG_PATH: resolve(task, 'fonts'),
      },
      task,
    )) as { statusCode: number; body: string }
    assert.equal(renderer.statusCode, 200)
    const png = Buffer.from(renderer.body, 'base64')
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    const { channels } = await sharp(png).stats()
    assert.ok(channels[0].min < channels[0].max, 'Expected visible text')
    console.log('Verified packaged Sharp PNG with the isolated layer')
  } finally {
    await rm(task, { recursive: true, force: true })
  }
}
