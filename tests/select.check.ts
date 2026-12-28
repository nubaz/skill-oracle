// node tests/select.check.ts: the backend chain, wire shapes, listing and context, offline.
import assert from 'node:assert/strict'
import { askChain, backends, nextUtcMidnight } from '../hooks/select.ts'
import type { Fs, Post } from '../hooks/select.ts'
import { SECRET, frontmatterField, handoffNote, noteTitle, ownWords, recentContext, requestBody, rerankQuestions, topOf, trimListing, wideQuestions, catalog, indexListing, ownBrief, worthSaying } from '../hooks/policy.ts'

const files = new Map<string, string>()
const fs: Fs = {
  exists: async (p) => files.has(p),
  read: async (p) => files.get(p) ?? '',
  write: async (p, t) => void files.set(p, t),
  dirs: async () => [],
}
const KEYS = '/h/.claude/jev-skill/keys.env'
const SPENT = '/h/.claude/jev-skill/clef-spent-until'
files.set(KEYS, 'GEMINI_API_KEYS=g1,g2\nCLOUDFLARE_ACCOUNT_ID=acc\nCLOUDFLARE_API_TOKEN=cf\nOPENROUTER_API_KEY=or\n')

// The chain: default order, one entry per Gemini key, `turn` rotates them, `order` overrides.
const chain = await backends(fs, '/h', {})
assert.deepEqual(chain.map((b) => `${b.label}:${b.key}`), ['gemini:g1', 'gemini:g2', 'clef:cf', 'jev:or'])
assert.equal((await backends(fs, '/h', {}, 1))[0]?.key, 'g2')
assert.deepEqual((await backends(fs, '/h', { order: 'jev, clef' })).map((b) => b.label), ['jev', 'clef'])
assert.deepEqual(await backends(fs, '/nobody', {}), [])

// `replies` by key; what was asked lands in `calls`.
const calls: string[] = []
let replies: Record<string, { status: number; text: string } | string> = {}
const ok = { status: 200, text: '{"answers":{}}' }
const post: Post = async (_url, headers) => {
  const key = headers['x-goog-api-key'] ?? (headers.authorization ?? '').replace('Bearer ', '')
  calls.push(key)
  return replies[key] ?? ok
}
const now = Date.UTC(2026, 9, 16, 22, 0)
const ask = (at = now) => {
  calls.length = 0
  return askChain(chain, post, fs, '/h', at, 'p', '', {}, 100)
}

assert.equal((await ask()).by, 'gemini')
assert.deepEqual(calls, ['g1'])

// A rate-limited or invalid key: the next key answers.
for (const refused of [{ status: 429, text: 'quota' }, { status: 400, text: 'API key not valid. Please pass a valid API key.' }]) {
  replies = { g1: refused }
  assert.equal((await ask()).by, 'gemini')
  assert.deepEqual(calls, ['g1', 'g2'])
}

// A timeout or a bad request: the service is skipped whole, and Clef answers.
for (const bad of ['timeout 100ms', { status: 400, text: 'bad' }, { status: 503, text: 'down' }]) {
  replies = { g1: bad }
  assert.equal((await ask()).by, 'clef')
  assert.deepEqual(calls, ['g1', 'cf'])
}

// Clef out of its daily allocation: Jev answers, and Clef is not asked again until 00:00 UTC.
replies = { g1: 'down', cf: { status: 429, text: 'daily neurons used' } }
assert.equal((await ask()).by, 'jev')
assert.equal(Number(files.get(SPENT)), Date.UTC(2026, 9, 17))
assert.match((await ask(now + 1000)).skipped.join(), /spent/)
assert.deepEqual(calls, ['g1', 'or'])
replies = { g1: 'down' }
assert.equal((await ask(nextUtcMidnight(now) + 1)).by, 'clef')

// Everything down: no answer, and every reason is reported.
replies = { g1: 'x', cf: 'x', or: 'x' }
files.delete(SPENT)
const none = await ask()
assert.equal(none.by, null)
assert.equal(none.skipped.length, 3)

// Wire shapes: Gemini takes one input string; ids fit its [A-Za-z0-9_-]{1,64}.
assert.deepEqual(Object.keys(JSON.parse(requestBody('gemini', 'p', {}, 'm', 'r'))), ['model', 'input', 'questions'])
assert.deepEqual(Object.keys(JSON.parse(requestBody('systemone', 'p', {}, 'm', 'r'))), ['model', 'state', 'questions'])
const one = rerankQuestions([{ name: 'a:b', description: 'd', detail: 'd' }])
for (const id of [...Object.keys(wideQuestions([])), ...Object.keys(one)]) assert.match(id, /^[A-Za-z0-9_-]{1,64}$/)
assert.equal(Object.keys((one.which as { criteria: object }).criteria).length, 2)

// Context: first task, last user messages, end of the last reply; secrets dropped.
const ctx = recentContext(
  [
    { role: 'user', text: 'Fix the lead form' },
    { role: 'assistant', text: 'Looked at it.' },
    { role: 'user', text: 'my api_key: sk-abcdefghijklmnopqrstuv' },
    { role: 'user', text: 'ok do it' },
  ],
  'ok do it',
)
assert.match(ctx, /Fix the lead form/)
assert.doesNotMatch(ctx, /sk-abc/)
assert.match(ctx, /Looked at it/)
for (const s of ['AIza' + 'x'.repeat(35), 'ghp_' + 'a'.repeat(36), 'password: hunter22']) assert.match(s, SECRET)
assert.doesNotMatch('write a GitHub token rotation guide', SECRET)

// The command also gets the message being answered; the nudge already sends it as the query.
const talk = [
  { role: 'user' as const, text: 'First task' },
  { role: 'assistant' as const, text: 'Reply one' },
  { role: 'user' as const, text: 'Second message' },
  { role: 'assistant' as const, text: 'Reply two' },
  { role: 'user' as const, text: 'Now this' },
]
const full = recentContext(talk, 'Now this', { withCurrent: true, carried: 'Old work' })
for (const part of ['Old work', 'First task', 'Reply one', 'Second message', 'Reply two', 'answered now: Now this']) assert.ok(full.includes(part), part)
assert.doesNotMatch(recentContext(talk, 'Now this'), /Now this/)
assert.doesNotMatch(recentContext([], 'password: hunter22', { withCurrent: true }), /hunter/)

// A handoff message: the person's words and the note's title, not the wrapping.
const handoff = 'Прочитай /home/u/.claude/handoffs/warm-1.md: это передача.\n\nМоё сообщение:\n> почини форму'
assert.equal(handoffNote(handoff), 'warm-1.md')
assert.equal(handoffNote('/x/.claude/handoffs/../../etc/passwd.md'), null)
assert.equal(noteTitle('<!-- s -->\n\n# Handoff: lead form\n\n## 1. Goal'), 'lead form')
assert.equal(ownWords(handoff), '> почини форму')
assert.equal(ownWords('<system-reminder>x</system-reminder>\nдело'), 'дело')
assert.equal(ownWords('<task-notification>x</task-notification>'), '')

// Top three ordered by fits.
const top = topOf(
  { ranked: [], gate: 1, gateValues: {} },
  { winner: 'b', confidence: null, fits: { a: 0.1, b: 0.9, c: 0.5 } },
  [{ name: 'a', description: '' }, { name: 'b', description: '' }, { name: 'c', description: '' }],
)
assert.deepEqual(top.map((o) => o.name), ['b', 'c', 'a'])

// alwaysListed: full or bare names survive the hidden listing, the rest go.
const listing = 'Available skills:\n- pack:humanizer: prose\n- graphify: graph'
assert.equal(trimListing(listing, new Set(['humanizer'])), 'Available skills:\n\n- pack:humanizer: prose')
assert.equal(trimListing(listing, new Set(['pack:humanizer'])), 'Available skills:\n\n- pack:humanizer: prose')
assert.equal(trimListing(listing, new Set()), null)
assert.equal(trimListing('S:\n- p:mem: a\n- mem: b\n- q:x: c\n- r:x: d', new Set(['mem', 'x'])), 'S:\n\n- mem: b\n- q:x: c')

// Frontmatter: quoted, folded and missing fields.
assert.equal(frontmatterField('---\nname: "x"\ndescription: >\n  one\n  two\nother: y\n---\n', 'description'), 'one two')
assert.equal(frontmatterField('---\nname: "x"\n---\n', 'name'), 'x')
assert.equal(frontmatterField('no frontmatter', 'name'), null)

// Configured out: a bare name under any prefix, a whole plugin.
const out = catalog([], new Map([['mem', 'a'], ['pack:mem', 'b'], ['pack:other', 'c'], ['sp:x', 'd']]), new Set(['mem', 'sp:*']))
assert.deepEqual(out.map((s) => s.name), ['pack:other'])

// With a message: strong, not known yet, two at most.
const said = [0.9, 0.8, 0.7, 0.5].map((fit, i) => ({ name: `p:${'abcd'[i]}`, description: '', fit }))
assert.deepEqual(worthSaying(said, ['a'], 0.6).map((o) => o.name), ['p:b', 'p:c'])
assert.deepEqual(worthSaying(said, [], 0.6).map((o) => o.name), ['p:a', 'p:b'])
assert.deepEqual(worthSaying(said, ['a', 'b', 'c'], 0.6), [])

// The person's index: headings and notes ignored, a bare line takes the skill's own description.
const index = indexListing('# Mine\n\n- mem: my words\n\n## Rest\nnote\n- x:\n- gone: y', [{ name: 'p:mem', description: 'long' }, { name: 'x', description: 'own' }]) as string
assert.deepEqual(index.split('\n').slice(2), ['- p:mem: my words', '- x: own'])
assert.equal(indexListing('nothing here', []), null)

// A whole brief or a notice, against an issue number and plain words.
assert.deepEqual(['# Review: x', '[bb system] done', '/compact now', '#123 падает', 'почини форму'].map(ownBrief), [true, true, true, false, false])
console.log('ok')
