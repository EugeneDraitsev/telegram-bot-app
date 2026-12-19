import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const diagramDir = path.join(rootDir, '.github', 'diagram')
const outputDir = path.join(rootDir, '.github')

const diagrams = ['overview', 'message-path', 'command-safety', 'stats-ui']
const themes = ['light', 'dark']
const rendered = []

for (const diagram of diagrams) {
  for (const theme of themes) {
    const file = path.join(outputDir, `architecture-${diagram}-${theme}.svg`)
    const result = spawnSync(
      'bunx',
      [
        '@mermaid-js/mermaid-cli@12.0.0',
        '-i',
        path.join(diagramDir, `${diagram}.mmd`),
        '-o',
        file,
        '-c',
        path.join(diagramDir, `${theme}.json`),
        '-b',
        'transparent',
        '--no-font-embed',
        '--iconPacksNamesAndUrls',
        'logos#https://unpkg.com/@iconify-json/logos/icons.json',
        'simple-icons#https://unpkg.com/@iconify-json/simple-icons/icons.json',
      ],
      { cwd: rootDir, stdio: 'inherit', shell: true },
    )

    if (result.status !== 0) {
      throw new Error(`Failed to render ${diagram} (${theme})`)
    }

    const svg = readFileSync(file, 'utf8')
    const box = svg.match(/viewBox="([^"]+)"/)
    if (!box) throw new Error(`Missing viewBox in ${file}`)
    const [x, y, width, height] = box[1].split(' ').map(Number)
    rendered.push({ file, svg, x, y, width, height })
  }
}

// GitHub fits each image to the README column. Give them the same coordinate
// width so labels and icons keep the same scale, including on narrow screens.
const canvas = Math.ceil(Math.max(...rendered.map(({ width }) => width)))
for (const { file, svg, x, y, width, height } of rendered) {
  const left = x - (canvas - width) / 2
  const centered = svg
    .replace(/viewBox="[^"]+"/, `viewBox="${left} ${y} ${canvas} ${height}"`)
    .replace(/max-width: [\d.]+px/, `max-width: ${canvas}px`)
  writeFileSync(file, centered)
}
