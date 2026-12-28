// `claude plugin test .`: the hooks against a stubbed engine and decision model.
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const LISTING = 'Available skills:\n- superpowers:debugging: Use for bugs\n- superpowers:plans: Plan work\n- plans:plans: Plan work\n- claude-api: Claude API reference\n- pack:secret: hidden'
const SESSION = '/h/.claude/jev-skill/sessions/s1.json'

function world(on: On, fitAtStart: number) {
  let fit = fitAtStart
  const files = new Map<string, string>([['/h/.claude/jev-skill/keys.env', 'OPENROUTER_API_KEY=k\n']])
  const asked: string[] = []
  const logs: string[] = []
  let turns = 0
  mock.clock(on)
  on('ui.log', ($, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('fs.exists', ($, e) => ({ value: files.has(e.path) }))
  on('fs.read', ($, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', ($, e) => {
    files.set(e.path, String(e.text))
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('session.turns', () => ({ value: turns }))
  on('session.messages', () => ({ value: [{ role: 'user', text: 'fix the crash in the importer' }] as never }))
  on('command.list', () => ({ value: [{ name: 'keepwarm', description: 'A mod command', source: 'plugin', plugin: 'cache-tax' }, { name: 'superpowers:debugging', description: 'Use for bugs', source: 'plugin', plugin: 'superpowers' }] }))
  on('http.fetch', ($, e) => {
    const body = JSON.parse(String(e.init?.body ?? (e as { body?: string }).body))
    asked.push(body.state.request)
    const names = Object.keys(body.questions.which.criteria)
    const answers: Record<string, unknown> = { which: { choice: names[0], probabilities: Object.fromEntries(names.map((n, i) => [n, 1 / (i + 2)])) } }
    for (const id of Object.keys(body.questions)) if (id !== 'which') answers[id] = { noul: id === 'gate-prose_suffices' ? 0 : id === 'fits-0' ? fit : id.startsWith('fits') ? 0.1 : 1 }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ answers }) } as never }
  })
  on('tool.call', () => ({ result: 'done' }) as never)
  on('prompt.submit', ($, e) => ({ text: e.text, context: e.context }) as never)
  on('ui.status', () => ({ value: undefined }))
  on('prompt.attachment', ($, e) => ({ text: e.text }) as never)
  return { files, asked, logs, state: () => JSON.parse(files.get(SESSION) ?? 'null'), next: () => void turns++, fit: (to: number) => void (fit = to) }
}

const submit = ($: any, text = 'fix the crash in the importer') => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
const list = ($: any, text = LISTING) => $.prompt.attachment({ type: 'skill_listing', text })

test('the roster follows the engine listing, built-ins in, copies and mod commands out', { options: { neverSuggested: 'pack:*' } }, async ($, on) => {
  const w = world(on, 0.9)
  await submit($)
  expect(w.state().roster.map((s: any) => s.name)).toEqual(['keepwarm', 'superpowers:debugging'])
  const shown = await list($)
  expect(w.state().roster.map((s: any) => s.name)).toEqual(['superpowers:debugging', 'superpowers:plans', 'claude-api'])
  // A resumed session replays the short line: the roster stays whole.
  await list($, shown.text)
  w.next()
  await submit($)
  expect(w.state().roster.length).toBe(3)
})

const prompt = (w: any) => w.asked.length

test('a strong match goes with the message, once per skill', async ($, on) => {
  const w = world(on, 0.9)
  await list($)
  const first = await submit($)
  expect((first as any).context?.[0]).toContain('superpowers:debugging (fit 0.90)')
  w.next()
  expect(((await submit($)) as any).context).toBe(undefined)
  expect(w.logs.some((l) => l.includes('failed'))).toBe(false)
})

test('a weak match, a brief with its own method and a notice stay quiet', async ($, on) => {
  const w = world(on, 0.2)
  expect(((await submit($)) as any).context).toBe(undefined)
  await list($)
  const before = prompt(w)
  await submit($, '# Review: does this commit range meet the task?')
  await submit($, '[bb system] thread completed: everything is done')
  await submit($, 'x '.repeat(2500))
  expect(prompt(w)).toBe(before)
  expect(w.state().roster.length).toBe(4)
})

test('a near match asks the model to search, once for the same skills', async ($, on) => {
  const w = world(on, 0.5)
  await list($)
  const first = ((await submit($)) as any).context?.[0]
  expect(first).toContain('superpowers:debugging (fit 0.50)')
  expect(first).toContain('jev-skill "<')
  expect(first.includes('Plan work')).toBe(false)
  expect(((await submit($)) as any).context).toBe(undefined)
  // It can still be suggested once it fits well.
  w.fit(0.9)
  expect(((await submit($)) as any).context?.[0]).toContain('rarely wrong')
})

test('a kept listing replayed with a request to search is still read', { options: { hideListing: false } }, async ($, on) => {
  const w = world(on, 0.5)
  await submit($)
  const { text } = await list($)
  expect(text).toContain('jev-skill "<')
  await list($, text)
  expect(w.state().roster.map((s: any) => s.description)).toContain('hidden')
})

test('a notice between the first message and the listing leaves the match waiting', async ($, on) => {
  const w = world(on, 0.9)
  await submit($)
  await $.prompt.submit({ text: 'a background task has finished', wait: false, origin: { kind: 'task-notification' } } as never)
  expect((await list($)).text).toContain('fit 0.90')
})

test('a loaded skill is not suggested', async ($, on) => {
  const w = world(on, 0.2)
  on('skill.prompt', ($, e) => ({ text: e.text }) as never)
  await list($)
  await submit($)
  await $.skill.prompt({ skill: 'superpowers:debugging', text: 'body', frontmatter: {}, source: 'plugin' } as never)
  expect(w.state().loaded).toEqual(['debugging'])
  w.fit(0.9)
  expect(((await submit($)) as any).context).toBe(undefined)
})

test('off: the roster is written and nothing is asked', { options: { autoSuggest: false } }, async ($, on) => {
  const w = world(on, 0.9)
  expect(((await submit($)) as any).context).toBe(undefined)
  expect(prompt(w)).toBe(0)
  expect(w.state().roster.length).toBe(2)
})

test('the index shows the skills this session has, by the name the Skill tool takes, to a subagent too', async ($, on) => {
  const w = world(on, 0.1)
  w.files.set('/h/.claude/jev-skill/index.md', '- debugging: find the cause of a bug\n- absent: not installed here\n- claude-api: Claude API')
  await submit($)
  const { text } = await list($)
  expect(text).toContain('- superpowers:debugging: find the cause of a bug\n- claude-api: Claude API')
  expect(text.includes('absent') || text.includes('Plan work')).toBe(false)
  expect((await $.prompt.attachment({ type: 'skill_listing', text: LISTING, agentId: 'a1' } as never) as any).text).toBe(text)
  // Replayed on resume, also the line of an earlier version: left as it is, and the roster stays whole.
  const old = 'x:\n- claude-api: y\nrun `jev-skill "<the task in a few words>"` with Bash'
  expect((await list($, old)).text).toBe(old)
  expect((await list($, text)).text).toBe(text)
  expect(w.state().roster.length).toBe(4)
})

test('the first message is matched when the listing names the skills', async ($, on) => {
  const w = world(on, 0.9)
  expect(((await submit($)) as any).context).toBe(undefined)
  expect(prompt(w)).toBe(0)
  const { text } = await list($)
  expect(text).toContain('superpowers:debugging (fit 0.90)')
  expect(prompt(w)).toBe(2)
  // The next listing carries no block.
  expect((await list($)).text.includes('fit 0.90')).toBe(false)
})

test('a session that opens with one word still gets its roster', async ($, on) => {
  const w = world(on, 0.9)
  await submit($, 'привет')
  await list($)
  expect(w.state().roster.length).toBe(4)
})

test('a message that never met its listing is not matched later', async ($, on) => {
  const w = world(on, 0.9)
  await submit($)
  await submit($, '/compact')
  expect((await list($)).text.includes('fit 0.90')).toBe(false)
  expect(prompt(w)).toBe(0)
})

test('no key: the listing is still replaced and the message goes through', async ($, on) => {
  const w = world(on, 0.9)
  w.files.set('/h/.claude/jev-skill/keys.env', '')
  await submit($)
  expect((await list($)).text.includes('Plan work')).toBe(false)
  expect((await submit($) as any).text).toBe('fix the crash in the importer')
})
