/**
 * jev-skill-suggestion: a Claude Code mod (function hooks).
 *
 * Takes the skill listing out of the context window and puts one line in its
 * place: ask `jev-skill "<task>"` when you need a skill. The command (bin/)
 * ranks every installed skill with a small decision model and answers with the
 * top three and a fit score each. This hook leaves the command what it needs:
 * the session's roster and a short recent context, in
 * ~/.claude/jev-skill/sessions/<session>.json.
 *
 * With `autoSuggest` on, the same selection also runs on every prompt and the
 * candidates go to the model as a `<skill_relevance>` block.
 *
 * Hooks:
 *   prompt.attachment  the engine's `skill_listing` is answered with
 *                      LISTING_LINE, the same every time (prompt cache).
 *   prompt.submit      writes the session file; with autoSuggest, the block.
 *   tool.call          the first file change with no skill looked up in the last
 *                      QUIET_PROMPTS prompts asks the oracle itself, and a
 *                      strong candidate goes to the model with the tool result.
 *   skill.prompt       logs which skill the model loaded, and whether the
 *                      oracle had offered it.
 *
 * Every failure is fail-open: no answer, no block, the prompt goes through.
 * Log: ~/.claude/jev-skill/log/<date>.jsonl, one line per selection and load.
 *
 * Needs CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 and Claude Code >= 2.1.278.
 */
import type { EngineInterface as Engine, Register } from 'claude-code'
import { LISTING_LINE, SECRET, STRONG_FIT, WRITES, canonical, catalog, commandLike, displayIds, nudgeBlock, parseListing, parseNames, recentContext, shortName, topBlock, trimListing } from './policy.ts'
import type { PolicyConfig, Skill } from './policy.ts'
import { backends, choose, logLine, sessionFile } from './select.ts'
import type { Fs, Post, SessionState } from './select.ts'

/** Prompt origins that are not a task of the person's: nothing to suggest for. */
const NOT_A_TASK = new Set(['task-notification', 'peer', 'peer-send-message', 'projects-relay', 'observer', 'observer-activity'])

/** After this many prompts with no skill looked up, a file change asks again. */
const QUIET_PROMPTS = 10
const NUDGE_TIMEOUT_MS = 4000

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
  /** The prompt at which a file change last looked at whether to ask. */
  looked: number
  idCache: { ids: Map<string, string> | null }
  neverSuggested: ReadonlySet<string>
  models: { order: string; geminiModel: string; clefModel: string; jevModel: string }
  policy: PolicyConfig
  excerptChars: number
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
  if (state) await fs.write(file, JSON.stringify({ ...state, ...(await rosterOf($, run, state)) }))
}

/** The candidates for the work under way, when no skill was looked up for it and one fits well. */
async function pointOut($: Engine, run: Run): Promise<string | null> {
  const home = (await $.env.get('HOME')) ?? ''
  const fs = fsOf($)
  const session = await $.session.id()
  const file = sessionFile(home, session)
  const state = await readState(fs, file)
  if (!state || run.looked === state.prompt) return null
  run.looked = state.prompt
  if (state.touched !== undefined && state.prompt - state.touched < QUIET_PROMPTS) return null
  const messages = await $.session.messages()
  const task = [...messages].reverse().find((m) => m.role === 'user' && m.text.trim() && !m.text.trim().startsWith('<'))?.text ?? ''
  if (!task || SECRET.test(task)) return null
  const chain = await chainOf($, run, fs, home)
  if (chain.length === 0) return null
  const plugins = new Map(state.roster.map((skill) => [skill.name, skill.plugin]))
  const chosen = await choose({
    chain,
    post: postOf($),
    fs,
    home,
    cwd: state.cwd,
    now: () => $.clock.now(),
    prompt: task.slice(0, 3000),
    recent: recentContext(messages, task),
    skills: state.roster.map(({ name, description }) => ({ name, description })),
    pluginOf: (name) => plugins.get(name),
    policy: run.policy,
    excerptChars: run.excerptChars,
    timeoutMs: NUDGE_TIMEOUT_MS,
    ignoreGate: false,
  })
  // Read again: the model may have asked while this was out.
  const now = (await readState(fs, file)) ?? state
  // The best fit already loaded means the work has its skill: nothing to say.
  const has = now.loaded?.includes(shortName(chosen.top[0]?.name ?? '')) ?? false
  const strong = (chosen.top[0]?.fit ?? 0) >= STRONG_FIT && !has
  const offered = strong ? [...new Set([...(now.offered ?? []), ...chosen.top.map((o) => o.name)])] : now.offered
  await fs.write(file, JSON.stringify({ ...now, offered, touched: state.prompt }))
  await logLine(fs, home, await $.clock.now(), {
    kind: 'nudge',
    session,
    shown: strong,
    by: chosen.by,
    skipped: chosen.skipped,
    top: chosen.top.map((o) => ({ name: o.name, fit: o.fit })),
    reason: has ? 'already loaded' : chosen.reason,
    ms: Math.round(chosen.ms),
  })
  return strong ? nudgeBlock(chosen.top) : null
}

export const register: Register = (on, options) => {
  const text = (key: string, fallback: string) =>
    typeof options[key] === 'string' && options[key] ? (options[key] as string) : fallback
  const number = (key: string, fallback: number) => (typeof options[key] === 'number' ? (options[key] as number) : fallback)
  const flag = (key: string, fallback: boolean) => (typeof options[key] === 'boolean' ? (options[key] as boolean) : fallback)

  const hideListing = flag('hideListing', true)
  const alwaysListed = parseNames(text('alwaysListed', ''))
  const autoSuggest = flag('autoSuggest', false)
  const nudge = flag('nudge', true)
  const neverSuggested = parseNames(text('neverSuggested', ''))
  const excerptChars = number('excerptChars', 700)
  const timeoutMs = number('timeoutMs', 1500)
  const logDecisions = flag('logDecisions', true)
  const policy: PolicyConfig = {
    shortlist: Math.max(1, Math.round(number('shortlist', 3))),
    gateThreshold: number('gateThreshold', 0.3),
    fitsThreshold: number('fitsThreshold', 0.3),
  }

  const run: Run = {
    listed: new Map(),
    looked: -1,
    idCache: { ids: null },
    neverSuggested,
    models: { order: text('order', ''), geminiModel: text('geminiModel', ''), clefModel: text('clefModel', ''), jevModel: text('jevModel', '') },
    policy,
    excerptChars,
  }

  if (nudge) {
    on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit', 'Bash'] }, async ($, e, next) => {
      if (e.agentId) return next(e)
      if (e.tool === 'Bash' && (/\bjev-skill\b/.test(e.command) || !WRITES.test(e.command))) return next(e)
      // Asked beside the tool, so the wait is mostly the tool's own.
      const asked = pointOut($, run).catch((error) => {
        $.ui.log(`[jev-skill-suggestion] nudge failed: ${String(error)}`)
        return null
      })
      const result = await next(e)
      const block = await asked
      return block && result.deny === undefined ? { ...result, context: [...(result.context ?? []), block] } : result
    })
  }

  on('prompt.attachment', { type: 'skill_listing' }, async ($, e, next) => {
    // A resumed session replays the line this hook answered with: no listing, and already short.
    if (e.text.includes(LISTING_LINE)) return next(e)
    for (const skill of parseListing(e.text)) run.listed.set(skill.name, skill.description)
    // The first listing comes after the first prompt, whose roster was a guess.
    if (!e.agentId) await completeRoster($, run).catch(() => {})
    // A subagent's listing is left alone: nothing here suggests for a subagent.
    if (!hideListing || e.agentId) return next(e)
    // Answered without `next`: the engine's listing never reaches the model.
    const kept = trimListing(e.text, alwaysListed)
    return { text: kept ? `${kept}\n\n${LISTING_LINE}` : LISTING_LINE }
  })

  on('prompt.submit', async ($, e, next) => {
    const prompt = e.text.trim()
    // Not a task, a typed `/name`, a one-word reply, or a prompt with a secret.
    if (!prompt || /^\/\S/.test(prompt) || prompt.length < 15 || SECRET.test(e.text)) return next(e)
    if (e.origin && NOT_A_TASK.has(e.origin.kind)) return next(e)

    try {
      const home = (await $.env.get('HOME')) ?? ''
      const cwd = await $.session.cwd()
      const fs = fsOf($)
      const recent = recentContext(await $.session.messages(), e.text)
      const file = sessionFile(home, await $.session.id())
      const old = await readState(fs, file)
      const state: SessionState = {
        prompt: await $.session.turns(),
        calls: 0,
        recent,
        cwd,
        offered: old?.offered ?? [],
        touched: old?.touched,
        loaded: old?.loaded,
        ...(await rosterOf($, run, old)),
      }
      await fs.write(file, JSON.stringify(state))
      const skills = state.roster.map(({ name, description }) => ({ name, description }))
      const pluginOf = new Map(state.roster.map((skill) => [skill.name, skill.plugin]))
      // The roster above is what `jev-skill` reads; off leaves the choice to the model asking it.
      if (!autoSuggest) return next(e)

      const chain = await chainOf($, run, fs, home)
      if (chain.length === 0 || skills.length === 0) {
        if (logDecisions) $.ui.log(`[jev-skill-suggestion] ${chain.length === 0 ? 'no backend key found' : 'no candidate skills'}`)
        return next(e)
      }

      const chosen = await choose({
        chain,
        post: postOf($),
        fs,
        home,
        cwd,
        now: () => $.clock.now(),
        prompt: e.text,
        recent,
        skills,
        pluginOf: (name) => pluginOf.get(name),
        policy,
        excerptChars,
        timeoutMs,
        ignoreGate: false,
      })
      const names = chosen.top.map((o) => o.name)
      await fs.write(file, JSON.stringify({ ...state, offered: [...new Set([...(state.offered ?? []), ...names])] }))

      if (logDecisions) {
        const top = chosen.top.map((o) => `${o.name} ${o.fit?.toFixed(2) ?? 'n/d'}`).join(', ')
        const fallback = chosen.skipped.length > 0 ? ` · skipped ${chosen.skipped.join('; ')}` : ''
        $.ui.log(`[jev-skill-suggestion] ${chosen.by.join('+') || 'no backend'} · ${top || `none (${chosen.reason})`} · ${Math.round(chosen.ms)}ms${fallback}`)
        $.ui.status(names[0] ? `skill: ${names[0]}` : 'no skill')
      }
      await logLine(fs, home, await $.clock.now(), {
        kind: 'prompt',
        session: await $.session.id(),
        by: chosen.by,
        skipped: chosen.skipped,
        gate: chosen.wide?.gate ?? null,
        top: chosen.top.map((o) => ({ name: o.name, fit: o.fit })),
        reason: chosen.reason,
        ms: Math.round(chosen.ms),
        recentChars: recent.length,
      })

      const block = topBlock(chosen.top, policy.fitsThreshold)
      if (!block) return next(e)
      return next({ ...e, context: [...(e.context ?? []), block] })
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
      if (state) await fs.write(file, JSON.stringify({ ...state, touched: state.prompt, loaded: [...new Set([...(state.loaded ?? []), shortName(e.skill)])] }))
      const how = offered.includes(e.skill) ? 'offered' : offered.length > 0 ? 'not offered' : 'nothing offered'
      await logLine(fs, home, await $.clock.now(), { kind: 'load', session, skill: e.skill, how })
    } catch {
      // The log is a convenience; a load never fails over it.
    }
    return next(e)
  })
}
