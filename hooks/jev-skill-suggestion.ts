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
 *   skill.prompt       logs which skill the model loaded, and whether the
 *                      oracle had offered it.
 *
 * Every failure is fail-open: no answer, no block, the prompt goes through.
 * Log: ~/.claude/jev-skill/log/<date>.jsonl, one line per selection and load.
 *
 * Needs CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 and Claude Code >= 2.1.278.
 */
import type { EngineInterface as Engine, Register } from 'claude-code'
import { LISTING_LINE, SECRET, canonical, catalog, commandLike, displayIds, parseListing, parseNames, recentContext, topBlock, trimListing } from './policy.ts'
import type { PolicyConfig } from './policy.ts'
import { backends, choose, logLine, sessionFile } from './select.ts'
import type { Fs, Post, SessionState } from './select.ts'

/** Prompt origins that are not a task of the person's: nothing to suggest for. */
const NOT_A_TASK = new Set(['task-notification', 'peer', 'peer-send-message', 'projects-relay', 'observer', 'observer-activity'])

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

export const register: Register = (on, options) => {
  const text = (key: string, fallback: string) =>
    typeof options[key] === 'string' && options[key] ? (options[key] as string) : fallback
  const number = (key: string, fallback: number) => (typeof options[key] === 'number' ? (options[key] as number) : fallback)
  const flag = (key: string, fallback: boolean) => (typeof options[key] === 'boolean' ? (options[key] as boolean) : fallback)

  const hideListing = flag('hideListing', true)
  const alwaysListed = parseNames(text('alwaysListed', ''))
  const autoSuggest = flag('autoSuggest', false)
  const neverSuggested = parseNames(text('neverSuggested', ''))
  const excerptChars = number('excerptChars', 700)
  const timeoutMs = number('timeoutMs', 1500)
  const logDecisions = flag('logDecisions', true)
  const policy: PolicyConfig = {
    shortlist: Math.max(1, Math.round(number('shortlist', 3))),
    gateThreshold: number('gateThreshold', 0.3),
    fitsThreshold: number('fitsThreshold', 0.3),
  }

  // The names every skill_listing carried: the engine's word on which skills
  // the Skill tool will load.
  const listed = new Set<string>()
  const idCache: { ids: Map<string, string> | null } = { ids: null }

  on('prompt.attachment', { type: 'skill_listing' }, async ($, e, next) => {
    for (const skill of parseListing(e.text)) listed.add(skill.name)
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
      const commands = await listCommands($, idCache)
      const skills = catalog(commands, listed, neverSuggested)
      const pluginOf = new Map(commands.map((command) => [command.name, command.plugin]))
      const recent = recentContext(await $.session.messages(), e.text)

      // The command reads the roster from here, and counts its calls per prompt.
      const id = await $.session.id()
      const file = sessionFile(home, id)
      const offered = (await fs.exists(file)) ? ((JSON.parse(await fs.read(file)) as SessionState).offered ?? []) : []
      const state: SessionState = {
        prompt: await $.session.turns(),
        calls: 0,
        recent,
        cwd,
        offered,
        roster: skills.map((skill) => ({ ...skill, plugin: pluginOf.get(skill.name) })),
      }
      await fs.write(file, JSON.stringify(state))
      // The roster above is what `jev-skill` reads; off leaves the choice to the model asking it.
      if (!autoSuggest) return next(e)

      const chain = await backends(fs, home, {
        order: text('order', ''),
        geminiModel: text('geminiModel', ''),
        clefModel: text('clefModel', ''),
        jevModel: text('jevModel', ''),
      }, Math.floor((await $.clock.now()) / 1000))
      if (chain.length === 0 || skills.length === 0) {
        if (logDecisions) $.ui.log(`[jev-skill-suggestion] ${chain.length === 0 ? 'no backend key found' : 'no candidate skills'}`)
        return next(e)
      }

      const post: Post = async (url, headers, body, ms) => {
        try {
          const response = await Promise.race([$.http.fetch(url, { method: 'POST', headers, body }), $.clock.sleep(ms)])
          return response ? { status: response.status, text: response.text } : `timeout ${ms}ms`
        } catch (error) {
          return String(error)
        }
      }
      const chosen = await choose({
        chain,
        post,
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
      await fs.write(file, JSON.stringify({ ...state, offered: [...new Set([...offered, ...names])] }))

      if (logDecisions) {
        const top = chosen.top.map((o) => `${o.name} ${o.fit?.toFixed(2) ?? 'n/d'}`).join(', ')
        const fallback = chosen.skipped.length > 0 ? ` · skipped ${chosen.skipped.join('; ')}` : ''
        $.ui.log(`[jev-skill-suggestion] ${chosen.by.join('+') || 'no backend'} · ${top || `none (${chosen.reason})`} · ${Math.round(chosen.ms)}ms${fallback}`)
        $.ui.status(names[0] ? `skill: ${names[0]}` : 'no skill')
      }
      await logLine(fs, home, await $.clock.now(), {
        kind: 'prompt',
        session: id,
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
      const offered = (await fs.exists(file)) ? ((JSON.parse(await fs.read(file)) as SessionState).offered ?? []) : []
      const how = offered.includes(e.skill) ? 'offered' : offered.length > 0 ? 'not offered' : 'nothing offered'
      await logLine(fs, home, await $.clock.now(), { kind: 'load', session, skill: e.skill, how })
    } catch {
      // The log is a convenience; a load never fails over it.
    }
    return next(e)
  })
}
