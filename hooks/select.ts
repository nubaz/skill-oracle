/**
 * jev-skill-suggestion: one skill selection, shared by the prompt hook and the
 * `jev-skill` command. Every bit of I/O comes in as a function, so the hook
 * passes `$`'s and the command passes Node's.
 *
 * Backends are tried in order until one answers: Gemini Decision 2 on Google AI
 * Studio, Cloudflare's Clef, Jev on OpenRouter (the `order` option changes it).
 * Gemini takes several keys and moves to the next one when a key is refused or
 * rate-limited. Clef's 429 marks it spent until the next 00:00 UTC, so a spent
 * day costs one wasted request, not one per call.
 */
import {
  detailOf,
  installPathsOf,
  modelInvocable,
  parseNames,
  passesGate,
  pluginFileCandidates,
  readRerank,
  readWide,
  requestBody,
  requestHeaders,
  rerankQuestions,
  shortlistOf,
  skillFileCandidates,
  syncedFileCandidates,
  topOf,
  wideQuestions,
} from './policy.ts'
import type { Candidate, Offered, PolicyConfig, Rerank, Skill, Wide, Wire } from './policy.ts'

export interface Backend {
  /** For the log: `gemini`, `clef` or `jev`. */
  label: string
  wire: Wire
  url: string
  key: string
  model: string
}

/** A POST: the status and body, or a string saying why there is none. */
export type Post = (
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
) => Promise<{ status: number; text: string } | string>

export interface Fs {
  exists: (path: string) => Promise<boolean>
  read: (path: string) => Promise<string>
  write: (path: string, text: string) => Promise<void>
  dirs: (path: string) => Promise<string[]>
  /** Adds to a file, where the caller can: two sessions that write the log at once then both keep their line. */
  append?: (path: string, text: string) => Promise<void>
}

/** `KEY=value` lines, quotes and comments allowed. */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || !line.includes('=')) continue
    const at = line.indexOf('=')
    env[line.slice(0, at).replace(/^export\s+/, '').trim()] = line.slice(at + 1).trim().replace(/^["']|["']$/g, '')
  }
  return env
}

export const STATE = '.claude/jev-skill'
export const DEFAULT_ORDER = 'gemini,clef,jev'
export const DEFAULT_MODELS = { gemini: 'gemini-decision-2', clef: 'clef', jev: '~typesafe/jev-latest' }

/**
 * The backends that have keys in ~/.claude/jev-skill/keys.env, in the order
 * they are tried. Each Gemini key is its own entry, and `turn` picks which one
 * goes first, so calls spread over the keys' separate rate limits.
 */
export async function backends(
  fs: Fs,
  home: string,
  options: { order?: string; geminiModel?: string; clefModel?: string; jevModel?: string },
  turn = 0,
): Promise<Backend[]> {
  const file = `${home}/${STATE}/keys.env`
  const env = (await fs.exists(file)) ? parseEnv(await fs.read(file)) : {}
  const found = { gemini: [] as Backend[], clef: [] as Backend[], jev: [] as Backend[] }
  const keys = (env.GEMINI_API_KEYS || env.GEMINI_API_KEY || '').split(',').map((k) => k.trim()).filter(Boolean)
  for (let i = 0; i < keys.length; i++) {
    found.gemini.push({
      label: 'gemini',
      wire: 'gemini',
      url: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      key: keys[(turn + i) % keys.length] as string,
      model: options.geminiModel || DEFAULT_MODELS.gemini,
    })
  }
  if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) {
    const model = options.clefModel || DEFAULT_MODELS.clef
    found.clef.push({
      label: 'clef',
      wire: 'systemone',
      url: `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/cloudflare/${model}`,
      key: env.CLOUDFLARE_API_TOKEN,
      model,
    })
  }
  if (env.OPENROUTER_API_KEY) {
    found.jev.push({
      label: 'jev',
      wire: 'systemone',
      url: 'https://openrouter.ai/api/v1/systemone',
      key: env.OPENROUTER_API_KEY,
      model: options.jevModel || DEFAULT_MODELS.jev,
    })
  }
  return [...parseNames(options.order || DEFAULT_ORDER)].flatMap((label) => found[label as keyof typeof found] ?? [])
}

/** The next 00:00 UTC after `now`, when Workers AI's free allocation resets. */
export function nextUtcMidnight(now: number): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

export interface Asked {
  text: string | null
  /** The backend that answered, or null. */
  by: string | null
  /** Each backend passed over, and why. */
  skipped: string[]
}

/** One request down the chain: the first 2xx wins. */
export async function askChain(
  chain: readonly Backend[],
  post: Post,
  fs: Fs,
  home: string,
  now: number,
  prompt: string,
  recent: string,
  questions: Record<string, unknown>,
  timeoutMs: number,
): Promise<Asked> {
  const spentFile = `${home}/${STATE}/clef-spent-until`
  const skipped: string[] = []
  const down = new Set<string>()
  for (const b of chain) {
    if (down.has(b.label)) continue
    if (b.label === 'clef' && (await fs.exists(spentFile)) && Number(await fs.read(spentFile)) > now) {
      skipped.push('clef: daily allocation spent')
      continue
    }
    const res = await post(b.url, requestHeaders(b.wire, b.key), requestBody(b.wire, prompt, questions, b.model, recent), timeoutMs)
    if (typeof res === 'string') {
      // No answer at all: another key for the same service would wait as long.
      down.add(b.label)
      skipped.push(`${b.label}: ${res}`)
      continue
    }
    if (res.status >= 200 && res.status < 300) return { text: res.text, by: b.label, skipped }
    // A refused or rate-limited key leaves the service's other keys worth trying; a bad request does not.
    // Gemini answers an invalid key with 400, not 401.
    if (![401, 403, 429].includes(res.status) && !/API key not valid/i.test(res.text)) down.add(b.label)
    // The out-of-allocation reply is guessed: 429, or code 4006 / "neurons" in the body.
    if (b.label === 'clef' && (res.status === 429 || /neuron|allocation|\b4006\b/i.test(res.text))) await fs.write(spentFile, String(nextUtcMidnight(now)))
    skipped.push(`${b.label}: HTTP ${res.status} ${res.text.slice(0, 120).replace(/\s+/g, ' ')}`)
  }
  return { text: null, by: null, skipped }
}

/** A skill's file on disk by Claude Code's layout, or null. */
export async function findSkillFile(
  fs: Fs,
  home: string,
  cwd: string,
  name: string,
  pluginOrNull: string | null | undefined,
): Promise<{ path: string; markdown: string } | null> {
  // The engine and a saved roster both may say null for "no plugin".
  const plugin = pluginOrNull ?? undefined
  const relative = skillFileCandidates(name, plugin)
  const candidates = [...relative.map((f) => `${cwd}/${f}`), ...relative.map((f) => `${home}/${f}`)]
  if (plugin) {
    const installed = `${home}/.claude/plugins/installed_plugins.json`
    if (await fs.exists(installed)) {
      for (const path of installPathsOf(await fs.read(installed), plugin)) candidates.push(...pluginFileCandidates(path, name, plugin))
    }
  }
  const synced = `${home}/.claude/skills/synced`
  if (await fs.exists(synced)) {
    // Some installs keep synced skills directly under synced/, with no account level.
    const short = name.slice(name.lastIndexOf(':') + 1)
    if (!short.includes('/') && short !== '..') candidates.push(`${synced}/${short}/SKILL.md`)
    candidates.push(...syncedFileCandidates(home, await fs.dirs(synced), name))
  }
  for (const file of candidates) {
    if (await fs.exists(file)) return { path: file, markdown: await fs.read(file) }
  }
  return null
}

export interface Chosen {
  top: Offered[]
  wide: Wide | null
  rerank: Rerank | null
  /** Why nothing is offered, when nothing is. */
  reason: string
  by: string[]
  skipped: string[]
  ms: number
}

/**
 * Rank the roster, re-read the top three with their SKILL.md, and offer them
 * best first. `ignoreGate` is for the command: the model asking already knows
 * it wants a skill.
 */
export async function choose(args: {
  chain: readonly Backend[]
  post: Post
  fs: Fs
  home: string
  cwd: string
  now: () => Promise<number> | number
  prompt: string
  recent: string
  skills: readonly Skill[]
  pluginOf: (name: string) => string | undefined
  /** Where a skill's SKILL.md is, when the caller already knows. */
  fileOf?: (name: string) => string | undefined
  policy: PolicyConfig
  excerptChars: number
  timeoutMs: number
  ignoreGate: boolean
  /** When the caller stops waiting: nothing more is asked after it. */
  deadline?: number
}): Promise<Chosen> {
  const started = await args.now()
  const by: string[] = []
  const skipped: string[] = []
  const done = async (top: Offered[], wide: Wide | null, rerank: Rerank | null, reason: string): Promise<Chosen> => ({
    top,
    wide,
    rerank,
    reason,
    by,
    skipped,
    ms: (await args.now()) - started,
  })

  const first = await askChain(args.chain, args.post, args.fs, args.home, started, args.prompt, args.recent, wideQuestions(args.skills), args.timeoutMs)
  skipped.push(...first.skipped)
  if (first.by) by.push(first.by)
  const wide = first.text ? readWide(first.text) : null
  if (!wide) return done([], null, null, 'no answer to the ranking')
  if (!args.ignoreGate && !passesGate(wide, args.policy)) {
    return done([], wide, null, `needs a skill ${(wide.gate ?? 0).toFixed(2)} < ${args.policy.gateThreshold}`)
  }

  const candidates: Candidate[] = []
  for (const skill of shortlistOf(wide, args.skills, args.policy.shortlist + 2)) {
    if (candidates.length >= args.policy.shortlist) break
    const known = args.fileOf?.(skill.name)
    const file = known
      ? { path: known, markdown: await args.fs.read(known) }
      : await findSkillFile(args.fs, args.home, args.cwd, skill.name, args.pluginOf(skill.name))
    if (!modelInvocable(file?.markdown ?? null)) continue
    candidates.push({ ...skill, detail: detailOf(skill, file?.markdown ?? null, args.excerptChars) })
  }
  if (candidates.length === 0) return done([], wide, null, 'nothing ranked')
  if (args.deadline !== undefined && (await args.now()) >= args.deadline) return done([], wide, null, 'out of time')

  const second = await askChain(args.chain, args.post, args.fs, args.home, await args.now(), args.prompt, args.recent, rerankQuestions(candidates), args.timeoutMs)
  skipped.push(...second.skipped)
  if (second.by) by.push(second.by)
  const rerank = second.text ? readRerank(second.text, candidates.map((c) => c.name)) : null
  const top = topOf(wide, rerank, candidates)
  return done(top, wide, rerank, rerank ? 'rerank' : 'ranking only (rerank gave no answer)')
}

/** One JSON line in today's log file. */
export async function logLine(fs: Fs, home: string, now: number, entry: Record<string, unknown>): Promise<void> {
  const file = `${home}/${STATE}/log/${new Date(now).toISOString().slice(0, 10)}.jsonl`
  const line = `${JSON.stringify({ ts: new Date(now).toISOString(), ...entry })}\n`
  if (fs.append) return fs.append(file, line)
  const before = (await fs.exists(file)) ? await fs.read(file) : ''
  await fs.write(file, `${before}${line}`)
}

/** Where a session's roster and call count live, for the command. */
export const sessionFile = (home: string, id: string) => `${home}/${STATE}/sessions/${id}.json`

export interface SessionState {
  prompt: number
  calls: number
  recent: string
  cwd: string
  /** The roster came from the engine's own listing, so it is complete. */
  full?: boolean
  /** Every skill loaded in this session, by its name without the plugin prefix. */
  loaded?: string[]
  /** Every skill named in a reminder to search. */
  hinted?: string[]
  /** Every skill offered in this session, so a load can be told from the model's own pick. */
  offered?: string[]
  roster: { name: string; description: string; plugin?: string }[]
}
