// `claude plugin test .`: the hooks against a stubbed engine and decision model.
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const LISTING = 'Available skills:\n- superpowers:debugging: Use for bugs\n- superpowers:plans: Plan work\n- plans:plans: Plan work\n- claude-api: Claude API reference\n- pack:secret: hidden'
const SESSION = '/h/.claude/jev-skill/sessions/s1.json'

function world(on: On, fit: number) {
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
  on('prompt.submit', ($, e) => ({ text: e.text }) as never)
  on('prompt.attachment', ($, e) => ({ text: e.text }) as never)
  return { files, asked, logs, state: () => JSON.parse(files.get(SESSION) ?? 'null'), next: () => void turns++ }
}

const submit = ($: any, text = 'fix the crash in the importer') => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
const edit = ($: any, extra = {}) => $.tool.call({ tool: 'Edit', file_path: '/w/a', old_string: 'a', new_string: 'b', ...extra })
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

test('the first file change points out a strong skill, once', async ($, on) => {
  const w = world(on, 0.9)
  await submit($)
  await list($)
  const first = await edit($)
  expect(w.logs).toEqual([])
  expect(first.context?.[0]).toContain('superpowers:debugging (fit 0.90)')
  expect((await edit($)).context).toBe(undefined)
  w.next()
  await submit($)
  expect((await edit($)).context).toBe(undefined)
  expect(w.asked.length).toBe(2)
})

test('a weak match, a subagent and a reading command stay quiet', async ($, on) => {
  const w = world(on, 0.4)
  await submit($)
  await list($)
  await edit($, { agentId: 'a1' })
  await $.tool.call({ tool: 'Bash', command: 'ls -la 2>&1 | head' } as never)
  expect(w.asked.length).toBe(0)
  const r = await $.tool.call({ tool: 'Bash', command: "cat > a.py <<'E'\nx\nE" } as never)
  expect((r as any).context).toBe(undefined)
  expect(w.asked.length).toBe(2)
})

test('a loaded skill keeps the nudge away, and is not pointed out again later', async ($, on) => {
  const w = world(on, 0.9)
  on('skill.prompt', ($, e) => ({ text: e.text }) as never)
  await submit($)
  await list($)
  await $.skill.prompt({ skill: 'superpowers:debugging', text: 'body', frontmatter: {}, source: 'plugin' } as never)
  expect((await edit($)).context).toBe(undefined)
  expect(w.asked.length).toBe(0)
  for (let i = 0; i < 11; i++) w.next()
  await submit($)
  expect((await edit($)).context).toBe(undefined)
  expect(w.asked.length).toBe(2)
})
