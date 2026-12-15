import { agentSystemInstructions } from '../system-instructions'

describe('agentSystemInstructions', () => {
  test('matches the restored concise chat style and eager search guidance', () => {
    expect(agentSystemInstructions).toContain(
      'try to be concise, you are a chatbot after all',
    )
    expect(agentSystemInstructions).toContain(
      'Use web_search before answering about latest/current info',
    )
    expect(agentSystemInstructions).toContain(
      'When calling generate_or_edit_image, build the image prompt from the current user message',
    )
    expect(agentSystemInstructions).toContain(
      'Call generate_video_with_omni only when the current user explicitly asks',
    )
    // The trimmer shortens long inputs, so the model must not refuse them.
    expect(agentSystemInstructions).toContain(
      'is cut to its first 15 seconds automatically, so never refuse one for its length',
    )
    expect(agentSystemInstructions).toContain(
      'choose the exact Telegram message_id semantically',
    )
    expect(agentSystemInstructions).toContain(
      'never match user wording with a fixed phrase list',
    )
    expect(agentSystemInstructions).toContain(
      'Historical media appears as text markers in recent history',
    )
    expect(agentSystemInstructions).toContain(
      'Explicitly loaded historical images appear in the next model round',
    )
    expect(agentSystemInstructions).toContain(
      'derive the new memory fact only from the current request and its direct reply target',
    )
    expect(agentSystemInstructions).toContain(
      'Each MEDIA has a stable media_id and belongs only to the message immediately above it',
    )
    expect(agentSystemInstructions).toContain(
      'Call generate_music_with_lyria only when the current user explicitly asks',
    )
    expect(agentSystemInstructions).toContain(
      'For natural-language and /lyria requests, ask for a clip of about 45 seconds',
    )
    expect(agentSystemInstructions).toContain(
      'This tool cannot continue or edit audio from a reply',
    )
    expect(agentSystemInstructions).toContain(
      'create a new full-length rendition from the current request and relevant visible text context',
    )
    expect(agentSystemInstructions).toContain(
      "always provide a short natural caption in the user's language",
    )
    // The one-media rule otherwise makes the model explain a filter refusal
    // instead of retrying with the rewrite the Lyria tool asks for.
    expect(agentSystemInstructions).toContain(
      'call generate_music_with_lyria again in this request with the rewritten prompt',
    )
    expect(agentSystemInstructions).toContain('call render_latex')
    expect(agentSystemInstructions).toContain('call render_svg_to_png')
    expect(agentSystemInstructions).toContain('Search exact names first')
    expect(agentSystemInstructions).toContain(
      'Never attempt to modify global memory',
    )
    expect(agentSystemInstructions).not.toContain('AUTONOMY MODE')
    expect(agentSystemInstructions).not.toContain(
      'Tool results are evidence, not a style guide',
    )
  })
})
