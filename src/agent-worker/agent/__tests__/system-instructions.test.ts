import { getBaseAgentTools } from '../../tools'
import { agentSystemInstructions as prompt } from '../system-instructions'

describe('agent instructions', () => {
  test('references registered tools for search, generation and rendering', () => {
    const available = new Set(
      getBaseAgentTools().map((tool) => tool.declaration.name),
    )
    const names = new Set(
      prompt.match(
        /\b(?:generate|render|web|search|load|get|update|create)_\w+\b/g,
      ),
    )
    for (const name of names) expect(available).toContain(name)
    for (const name of [
      'web_search',
      'get_market_quote',
      'get_market_history',
      'render_market_chart',
      'generate_or_edit_image',
      'generate_video_with_omni',
      'generate_music_with_lyria',
      'render_latex',
      'render_svg_to_png',
    ]) {
      expect(names).toContain(name)
    }
  })

  test('keeps chat answers concise and checks current facts and exact names', () => {
    expect(prompt).toMatch(/be concise/i)
    expect(prompt).toMatch(/web_search[^.]*latest\/current/i)
    expect(prompt).toMatch(/search exact names first/i)
    expect(prompt).not.toContain('AUTONOMY MODE')
    expect(prompt).not.toContain('Tool results are evidence, not a style guide')
  })

  test('limits memory writes to the current request and direct reply', () => {
    expect(prompt).toMatch(
      /memory fact only from the current request and its direct reply/i,
    )
    expect(prompt).toMatch(/global memory[^.]*read-only/i)
  })

  test('selects historical media by message and stable media IDs', () => {
    expect(prompt).toMatch(/message_id semantically/i)
    expect(prompt).toMatch(/never match [^.]*fixed phrase list/i)
    expect(prompt).toMatch(/historical media [^.]*text markers/i)
    expect(prompt).toMatch(/loaded historical images [^.]*next model round/i)
    expect(prompt).toMatch(/stable media_id [^.]*message immediately above/i)
    expect(prompt).toMatch(/generate_or_edit_image[^.]*current user message/i)
  })

  test.each(['generate_video_with_omni', 'generate_music_with_lyria'])(
    'requires an explicit request for %s',
    (tool) => {
      expect(prompt).toContain(
        tool + ' only when the current user explicitly asks',
      )
    },
  )

  test('explains automatic video trimming', () => {
    expect(prompt).toMatch(/first 15 seconds automatically[^.]*never refuse/i)
  })

  test('explains music length, audio limitations, captions and the rewrite retry', () => {
    expect(prompt).toMatch(/\/lyria[^.]*45 seconds/i)
    expect(prompt).toMatch(/cannot continue or edit audio/i)
    expect(prompt).toMatch(/new full-length rendition [^.]*current request/i)
    expect(prompt).toMatch(/short natural caption [^.]*user's language/i)
    expect(prompt).toMatch(
      /generate_music_with_lyria again [^.]*rewritten prompt/i,
    )
  })
})
