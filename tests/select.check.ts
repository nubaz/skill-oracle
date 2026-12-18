// node tests/select.check.ts: the backend chain, wire shapes, listing and context, offline.
import assert from 'node:assert/strict'
import { askChain, backends, nextUtcMidnight } from '../hooks/select.ts'
import type { Fs, Post } from '../hooks/select.ts'
import { SECRET, frontmatterField, recentContext, requestBody, rerankQuestions, topOf, trimListing, wideQuestions } from '../hooks/policy.ts'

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

// Frontmatter: quoted, folded and missing fields.
assert.equal(frontmatterField('---\nname: "x"\ndescription: >\n  one\n  two\nother: y\n---\n', 'description'), 'one two')
assert.equal(frontmatterField('---\nname: "x"\n---\n', 'name'), 'x')
assert.equal(frontmatterField('no frontmatter', 'name'), null)
console.log('ok')
