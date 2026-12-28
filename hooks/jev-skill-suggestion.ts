/**
 * jev-skill-suggestion: a Claude Code mod (function hooks).
 *
 * Takes the skill listing out of the context window and puts a short index in
 * its place: the few skills worth seeing every session, and one line about
 * `jev-skill "<task>"`, which searches the rest. The command (bin/) ranks every
 * installed skill with a small decision model. This hook leaves it what it
 * needs: the session's roster and a short recent context, in
 * ~/.claude/jev-skill/sessions/<session>.json.
 *
 * Hooks:
 *   prompt.attachment  the engine's `skill_listing` is answered with the index
 *                      and LISTING_LINE, the same every time (prompt cache).
 *   prompt.submit      writes the session file; ranks the skills against the
 *                      message and attaches a strong match, once per skill.
 *   skill.prompt       logs which skill the model loaded, and whether the
 *                      oracle had offered it.
 *
 * Every failure is fail-open: no answer, no block, the prompt goes through.
 * Log: ~/.claude/jev-skill/log/<date>.jsonl, one line per selection and load.
 *
 * Needs CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 and Claude Code >= 2.1.278.
 */
import type { EngineInterface as Engine, Register } from 'claude-code'
import { LISTING_LINE, SECRET, WEAK_FIT, canonical, catalog, commandLike, displayIds, handoffNote, indexListing, isOurs, noteTitle, ownBrief, ownWords, parseListing, parseNames, recentContext, shortName, searchBlock, topBlock, trimListing, worthSaying } from './policy.ts'
import type { PolicyConfig, Skill } from './policy.ts'
import { STATE, backends, choose, logLine, sessionFile } from './select.ts'
import type { Fs, Post, SessionState } from './select.ts'

/** Prompt origins that are not a task of the person's: nothing to suggest for. */
const NOT_A_TASK = new Set(['task-notification', 'peer', 'peer-send-message', 'projects-relay', 'observer', 'observer-activity'])

/** The longest a prompt waits for its suggestion. */
const BUDGET_MS = 3000

/** Every command, display names mapped to the directory names the engine runs. */
async function listCommands($: Engine, cache: { ids: Map<string, string> | null }) {
  const commands = await $.command.list()
  if (!cache.ids && commands.some((command) => !commandLike(command.name))) {
    const found: { dir: string; markdown: string }[] = []
    for (const root of [await $.session.cwd(), (await $.env.get('HOME')) ?? '']) {
      const dir = root && `${root}/.claude/skills`
      if (!dir || !(await $.fs.exists(dir))) continue
      for (const entry of await $.fs.list(dir)) {
        const file = `${dir}/${entry.name}/SKILL.md`
        if (entry.kind === 'dir' && (await $.fs.exists(file))) found.push({ dir: entry.name, markdown: (await $.fs.read(file)) as string })
      }
    }
    cache.ids = displayIds(found)
  }
  return canonical(commands, cache.ids ?? new Map())
}

/** The engine's file system in the shape select.ts takes. */
function fsOf($: Engine): Fs {
  return {
    exists: (path) => $.fs.exists(path),
    read: async (path) => (await $.fs.read(path)) as string,
    write: (path, body) => $.fs.write(path, body),
    dirs: async (path) => (await $.fs.list(path)).filter((entry) => entry.kind === 'dir').map((entry) => entry.name),
  }
}

const postOf =
  ($: Engine): Post =>
  async (url, headers, body, ms) => {
    try {
      const response = await Promise.race([$.http.fetch(url, { method: 'POST', headers, body }), $.clock.sleep(ms)])
      return response ? { status: response.status, text: response.text } : `timeout ${ms}ms`
    } catch (error) {
      return String(error)
    }
  }

async function readState(fs: Fs, file: string): Promise<SessionState | null> {
  try {
    return (await fs.exists(file)) ? (JSON.parse(await fs.read(file)) as SessionState) : null
  } catch {
    return null
  }
}

/** What one load of the mod keeps and was configured with. */
interface Run {
  /** Every skill the engine's listings carried, with its description. */
  listed: Map<string, string>
  /** The first message, until the engine's listing arrives and it can be matched. */
  waiting: { session: string; words: string } | null
  idCache: { ids: Map<string, string> | null }
  neverSuggested: ReadonlySet<string>
  policy: PolicyConfig
  excerptChars: number
  timeoutMs: number
  log: boolean
  models: { order: string; geminiModel: string; clefModel: string; jevModel: string }
}

async function chainOf($: Engine, run: Run, fs: Fs, home: string) {
  return backends(fs, home, run.models, Math.floor((await $.clock.now()) / 1000))
}

/** This session's skills: the engine's listing, over what an earlier process of the session had seen of it. */
async function rosterOf($: Engine, run: Run, old: SessionState | null): Promise<Pick<SessionState, 'roster' | 'full'>> {
  const commands = await listCommands($, run.idCache)
  const plugins = new Map(commands.map((command) => [command.name, command.plugin]))
  const known = new Map<string, string>(old?.full ? old.roster.map((skill) => [skill.name, skill.description]) : [])
  for (const [name, description] of run.listed) known.set(name, description)
  const skills: Skill[] = catalog(commands, known, run.neverSuggested)
  return { roster: skills.map((skill) => ({ ...skill, plugin: plugins.get(skill.name) })), full: known.size > 0 }
}

async function completeRoster($: Engine, run: Run) {
  const fs = fsOf($)
  const file = sessionFile((await $.env.get('HOME')) ?? '', await $.session.id())
  const state = await readState(fs, file)
  // A session that opened with `/name` or one word has no state yet, and `jev-skill` needs the roster all the same.
  const base = state ?? { prompt: 0, calls: 0, recent: '', cwd: await $.session.cwd() }
  await fs.write(file, JSON.stringify({ ...base, ...(await rosterOf($, run, state)) }))
}

/** The title of the handoff note this session started from, when it did. */
async function carriedOver(fs: Fs, home: string, messages: readonly { role: string; text: string }[], current: string): Promise<string> {
  const note = [...messages.filter((m) => m.role === 'user').map((m) => m.text), current].map(handoffNote).find(Boolean)
  if (!note) return ''
  try {
    return noteTitle(await fs.read(`${home}/.claude/handoffs/${note}`))
  } catch {
    return ''
  }
}

/** Ranks the session's skills against a message: the block for the model when one fits well and is new to it. */
async function suggest($: Engine, run: Run, words: string): Promise<string | null> {
  const home = (await $.env.get('HOME')) ?? ''
  const fs = fsOf($)
  const session = await $.session.id()
  const file = sessionFile(home, session)
  const state = await readState(fs, file)
  const chain = await chainOf($, run, fs, home)
  if (!state || chain.length === 0 || state.roster.length === 0) {
    if (run.log) $.ui.log(`[jev-skill-suggestion] ${chain.length === 0 ? 'no backend key found' : 'no candidate skills'}`)
    return null
  }
  const pluginOf = new Map(state.roster.map((skill) => [skill.name, skill.plugin]))
  const chosen = await Promise.race([
    $.clock.sleep(BUDGET_MS),
    choose({
      chain,
      post: postOf($),
      fs,
      home,
      cwd: state.cwd,
      now: () => $.clock.now(),
      prompt: words.slice(0, 3000),
      recent: state.recent,
      skills: state.roster.map(({ name, description }) => ({ name, description })),
      pluginOf: (name) => pluginOf.get(name),
      policy: run.policy,
      excerptChars: run.excerptChars,
      timeoutMs: run.timeoutMs,
      ignoreGate: false,
      deadline: (await $.clock.now()) + BUDGET_MS,
    }).catch((error) => String(error)),
  ])
  if (!chosen || typeof chosen === 'string') {
    if (run.log) $.ui.log(`[jev-skill-suggestion] ${chosen || `no answer in ${BUDGET_MS}ms`}`)
    return null
  }
  const said = worthSaying(chosen.top, [...(state.loaded ?? []), ...(state.offered ?? [])], run.policy.fitsThreshold)
  const names = said.map((o) => o.name)
  const strong = (chosen.top[0]?.fit ?? 0) >= run.policy.fitsThreshold
  const search = strong ? null : searchBlock(chosen.top, [...(state.loaded ?? []), ...(state.offered ?? []), ...(state.hinted ?? [])])
  if (names.length > 0) await fs.write(file, JSON.stringify({ ...state, offered: [...(state.offered ?? []), ...names] }))
  else if (search) await fs.write(file, JSON.stringify({ ...state, hinted: [...new Set([...(state.hinted ?? []), ...chosen.top.filter((o) => (o.fit ?? 0) >= WEAK_FIT).map((o) => o.name)])] }))
  if (run.log) {
    const top = chosen.top.map((o) => `${o.name} ${o.fit?.toFixed(2) ?? 'n/d'}`).join(', ')
    const fallback = chosen.skipped.length > 0 ? ` · skipped ${chosen.skipped.join('; ')}` : ''
    $.ui.log(`[jev-skill-suggestion] ${chosen.by.join('+') || 'no backend'} · ${top || `none (${chosen.reason})`} · ${Math.round(chosen.ms)}ms${fallback}`)
  }
  await logLine(fs, home, await $.clock.now(), {
    kind: 'prompt',
    session,
    by: chosen.by,
    skipped: chosen.skipped,
    gate: chosen.wide?.gate ?? null,
    top: chosen.top.map((o) => ({ name: o.name, fit: o.fit })),
    shown: names,
    search: search !== null,
    reason: chosen.reason,
    ms: Math.round(chosen.ms),
  }).catch(() => {})
  return topBlock(said) ?? search
}

/** The person's own index of skills, kept to those this session has. */
async function indexOf($: Engine, skills: readonly Skill[]): Promise<string | null> {
  const file = `${(await $.env.get('HOME')) ?? ''}/${STATE}/index.md`
  return (await $.fs.exists(file)) ? indexListing((await $.fs.read(file)) as string, skills) : null
}

export const register: Register = (on, options) => {
  const text = (key: string, fallback: string) =>
    typeof options[key] === 'string' && options[key] ? (options[key] as string) : fallback
  const number = (key: string, fallback: number) => (typeof options[key] === 'number' ? (options[key] as number) : fallback)
  const flag = (key: string, fallback: boolean) => (typeof options[key] === 'boolean' ? (options[key] as boolean) : fallback)

  const hideListing = flag('hideListing', true)
  const alwaysListed = parseNames(text('alwaysListed', ''))
  const autoSuggest = flag('autoSuggest', true)
  const neverSuggested = parseNames(text('neverSuggested', ''))
  const excerptChars = number('excerptChars', 700)
  const timeoutMs = number('timeoutMs', 1500)
  const logDecisions = flag('logDecisions', true)
  const policy: PolicyConfig = {
    shortlist: Math.max(1, Math.round(number('shortlist', 3))),
    gateThreshold: number('gateThreshold', 0),
    fitsThreshold: number('fitsThreshold', 0.7),
  }

  const run: Run = {
    listed: new Map(),
    waiting: null,
    policy,
    excerptChars,
    timeoutMs,
    log: logDecisions,
    idCache: { ids: null },
    neverSuggested,
    models: { order: text('order', ''), geminiModel: text('geminiModel', ''), clefModel: text('clefModel', ''), jevModel: text('jevModel', '') },
  }

  on('prompt.attachment', { type: 'skill_listing' }, async ($, e, next) => {
    // A resumed session replays what this hook answered with: no listing, and already short.
    const listing = e.text.replace(/<skill_relevance>[\s\S]*?<\/skill_relevance>/g, '')
    if (isOurs(listing)) return next(e)
    const waiting = e.agentId ? null : run.waiting
    if (waiting) run.waiting = null
    const skills = parseListing(listing)
    for (const skill of skills) run.listed.set(skill.name, skill.description)
    // The first listing comes after the first prompt, whose roster was a guess.
    if (!e.agentId) await completeRoster($, run).catch(() => {})
    const block = waiting && waiting.session === (await $.session.id().catch(() => null)) ? await suggest($, run, waiting.words).catch(() => null) : null
    if (!hideListing) return next(block ? { ...e, text: `${e.text}\n\n${block}` } : e)
    // Answered without `next`: the engine's listing never reaches the model, nor a subagent.
    const kept = (await indexOf($, skills).catch(() => null)) ?? trimListing(listing, alwaysListed)
    return { text: [kept, LISTING_LINE, block].filter(Boolean).join('\n\n') }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin && NOT_A_TASK.has(e.origin.kind)) return next(e)
    run.waiting = null
    const prompt = e.text.trim()
    // Not a task, a typed `/name`, a one-word reply, or a prompt with a secret.
    if (!prompt || /^\/\S/.test(prompt) || prompt.length < 15 || SECRET.test(e.text)) return next(e)

    try {
      const home = (await $.env.get('HOME')) ?? ''
      const cwd = await $.session.cwd()
      const fs = fsOf($)
      const messages = await $.session.messages()
      const recent = recentContext(messages, e.text, { carried: await carriedOver(fs, home, messages, e.text), withCurrent: true })
      const file = sessionFile(home, await $.session.id())
      const old = await readState(fs, file)
      const state: SessionState = {
        prompt: await $.session.turns(),
        calls: 0,
        recent,
        cwd,
        offered: old?.offered ?? [],
        loaded: old?.loaded,
        hinted: old?.hinted,
        ...(await rosterOf($, run, old)),
      }
      await fs.write(file, JSON.stringify(state))
      // The roster above is what `jev-skill` reads; off leaves the choice to the model asking it.
      const words = ownWords(e.text)
      if (!autoSuggest || words.length < 15 || ownBrief(words)) return next(e)

      // The engine's listing follows a session's first message: only then are the names certain, so the match goes with it.
      if (!state.full) {
        run.waiting = { session: await $.session.id(), words }
        return next(e)
      }
      const block = await suggest($, run, words)
      return block ? next({ ...e, context: [...(e.context ?? []), block] }) : next(e)
    } catch (error) {
      $.ui.log(`[jev-skill-suggestion] selection failed: ${String(error)}`)
      return next(e)
    }
  })

  on('skill.prompt', async ($, e, next) => {
    // Whether the model took an offer or reached for a skill on its own: the
    // measure of whether any of this helps.
    try {
      const home = (await $.env.get('HOME')) ?? ''
      const fs = fsOf($)
      const session = await $.session.id()
      const file = sessionFile(home, session)
      const state = await readState(fs, file)
      const offered = state?.offered ?? []
      if (state) await fs.write(file, JSON.stringify({ ...state, loaded: [...new Set([...(state.loaded ?? []), shortName(e.skill)])] }))
      const how = offered.includes(e.skill) ? 'offered' : offered.length > 0 ? 'not offered' : 'nothing offered'
      await logLine(fs, home, await $.clock.now(), { kind: 'load', session, skill: e.skill, how })
    } catch {
      // The log is a convenience; a load never fails over it.
    }
    return next(e)
  })
}
