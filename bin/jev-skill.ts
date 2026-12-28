/**
 * jev-skill "<the task in a few words>": the top three skills for a task.
 *
 * Inside Claude Code it reads the roster the hook saved for this session and
 * allows MAX_CALLS per user prompt. Anywhere else, point it at folders of
 * skills: `jev-skill --skills ~/my-skills "<task>"` (repeatable), or set
 * JEV_SKILL_DIRS=dir1:dir2. Then each candidate comes with its file path.
 *
 * `jev-skill --stats [days]` says how the suggestions are used.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { SECRET, STRONG_FIT, WEAK_FIT, frontmatterField, modelInvocable, offeredLines, shortName } from '../hooks/policy.ts'
import { STATE, backends, choose, logLine, sessionFile } from '../hooks/select.ts'
import type { Fs, Post, SessionState } from '../hooks/select.ts'

const MAX_CALLS = 10
const home = homedir()
const quietly = (path: string, write: () => void) => {
  try {
    mkdirSync(dirname(path), { recursive: true })
    write()
  } catch (error) {
    if (!['EROFS', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}
const fs: Fs = {
  exists: async (p) => existsSync(p),
  read: async (p) => readFileSync(p, 'utf8'),
  // Only the log and the backends' rest times go through here: a sandbox where the folder is read-only still gets its answer.
  write: async (p, t) => quietly(p, () => writeFileSync(p, t)),
  append: async (p, t) => quietly(p, () => appendFileSync(p, t)),
  dirs: async (p) => readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name),
}
const post: Post = async (url, headers, body, ms) => {
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(ms) })
    return { status: res.status, text: await res.text() }
  } catch (error) {
    return String(error)
  }
}

type Entry = { name: string; description: string; plugin?: string; file?: string }

/** Every SKILL.md under a folder, at most five levels down. The first of a name wins. */
function scan(dirs: string[]): Entry[] {
  const found = new Map<string, Entry>()
  const walk = (dir: string, depth: number) => {
    const file = join(dir, 'SKILL.md')
    if (existsSync(file)) {
      const markdown = readFileSync(file, 'utf8')
      const name = frontmatterField(markdown, 'name') ?? basename(dir)
      if (!found.has(name) && modelInvocable(markdown)) found.set(name, { name, description: frontmatterField(markdown, 'description') ?? '', file })
    }
    if (depth === 0) return
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if ((d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.') && d.name !== 'node_modules' && existsSync(join(dir, d.name, '.'))) walk(join(dir, d.name), depth - 1)
    }
  }
  for (const dir of dirs) if (existsSync(dir)) walk(dir, 5)
  return [...found.values()]
}

type LogEntry = { ts: string; kind: string; session: string; top?: { name: string; fit: number | null }[]; skill?: string; shown?: string[]; search?: boolean }

/** How many strong suggestions were followed by a load of one of them. */
function stats(days: number): void {
  const dir = `${home}/${STATE}/log`
  const since = new Date(Date.now() - days * 86_400_000).toISOString()
  const sessions = new Map<string, LogEntry[]>()
  for (const file of existsSync(dir) ? readdirSync(dir).sort() : []) {
    if (file < since.slice(0, 10)) continue
    for (const line of readFileSync(join(dir, file), 'utf8').split('\n').filter(Boolean)) {
      const entry = JSON.parse(line) as LogEntry
      if (entry.ts >= since && entry.session) sessions.set(entry.session, [...(sessions.get(entry.session) ?? []), entry])
    }
  }
  const rows = { command: [0, 0], prompt: [0, 0] }
  const reminded = [0, 0]
  let asks = 0
  for (const entries of sessions.values()) {
    for (const [i, entry] of entries.entries()) {
      if (entry.kind === 'command') asks += 1
      if (entry.kind !== 'command' && entry.kind !== 'prompt') continue
      if (entry.search) {
        reminded[0]! += 1
        const until = entries.findIndex((e, j) => j > i && e.kind === 'prompt')
        if (entries.slice(i + 1, until < 0 ? undefined : until).some((e) => e.kind === 'command' || e.kind === 'load')) reminded[1]! += 1
      }
      const names = new Set((entry.kind === 'prompt' ? (entry.shown ?? []) : (entry.top ?? []).filter((o) => (o.fit ?? 0) >= STRONG_FIT).map((o) => o.name)).map(shortName))
      if (names.size === 0) continue
      rows[entry.kind][0]! += 1
      if (entries.slice(i).some((e) => e.kind === 'load' && names.has(shortName(e.skill ?? '')))) rows[entry.kind][1]! += 1
    }
  }
  console.log(`Last ${days} days: ${sessions.size} sessions in the log, ${asks} questions to the oracle.`)
  console.log(`Strong answers to a question: ${rows.command[0]}, loaded afterwards ${rows.command[1]}.`)
  console.log(`Suggested with a message: ${rows.prompt[0]}, loaded afterwards ${rows.prompt[1]}.`)
  console.log(`Reminded to search: ${reminded[0]}, searched or loaded before the next message ${reminded[1]}.`)
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args[0] === '--stats') {
    stats(Number(args[1]) || 30)
    return 0
  }
  const dirs = (process.env.JEV_SKILL_DIRS ?? '').split(':').filter(Boolean)
  const words: string[] = []
  while (args.length > 0) {
    const arg = args.shift() as string
    if (arg === '--skills' && args.length > 0) dirs.push(args.shift() as string)
    else words.push(arg)
  }
  const query = words.join(' ').trim()
  if (!query || query.startsWith('-')) {
    console.log('Usage: jev-skill [--skills <folder>]... "<the task in a few words>" | --stats [days]')
    return 2
  }
  if (SECRET.test(query)) {
    console.log('The request looks like it holds a key or password; it was not sent. Rephrase without it.')
    return 2
  }

  // Folders given: a plain roster. None: the one the hook saved for this Claude Code session.
  const id = process.env.CLAUDE_CODE_SESSION_ID ?? ''
  const file = sessionFile(home, id)
  let state: SessionState
  if (dirs.length > 0) {
    state = { prompt: 0, calls: 0, recent: '', cwd: process.cwd(), roster: scan(dirs) }
  } else if (id && existsSync(file)) {
    state = JSON.parse(readFileSync(file, 'utf8')) as SessionState
    if (state.calls >= MAX_CALLS) {
      console.log(`Limit reached: ${MAX_CALLS} jev-skill calls per user message. Pick from the candidates you already have, or go on without a skill.`)
      return 1
    }
    state.calls += 1
    quietly(file, () => writeFileSync(file, JSON.stringify(state)))
  } else {
    console.log('No skill roster: the mod writes one on the first prompt of a Claude Code session. Elsewhere, pass --skills <folder>.')
    return 1
  }
  if (state.roster.length === 0) {
    console.log('The roster is empty: no SKILL.md found.')
    return 1
  }

  const settingsFile = `${home}/.claude/settings.json`
  const settings = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {}
  const options = settings?.pluginConfigs?.['jev-skill-suggestion@skills-dir']?.options ?? {}
  const chain = await backends(fs, home, options, Math.floor(Date.now() / 1000))
  if (chain.length === 0) {
    console.log('No decision-model key found in ~/.claude/jev-skill/keys.env.')
    return 1
  }
  const roster = new Map(state.roster.map((s) => [s.name, s as Entry]))
  const chosen = await choose({
    chain,
    post,
    fs,
    home,
    cwd: state.cwd || process.cwd(),
    now: () => Date.now(),
    prompt: query,
    recent: state.recent,
    skills: state.roster.map(({ name, description }) => ({ name, description })),
    pluginOf: (name) => roster.get(name)?.plugin,
    fileOf: (name) => roster.get(name)?.file,
    policy: { shortlist: 3, gateThreshold: 0, fitsThreshold: 0.3 },
    excerptChars: Number(options.excerptChars) || 700,
    timeoutMs: 5000,
    ignoreGate: true,
  })
  // A strong answer has been seen: it does not come again with a later message.
  const strong = chosen.top.filter((o) => (o.fit ?? 0) >= STRONG_FIT).map((o) => o.name)
  if (dirs.length === 0 && strong.length > 0) {
    state.offered = [...new Set([...(state.offered ?? []), ...strong])]
    quietly(file, () => writeFileSync(file, JSON.stringify(state)))
  }
  await logLine(fs, home, Date.now(), {
    kind: 'command',
    session: id,
    call: state.calls,
    query,
    by: chosen.by,
    skipped: chosen.skipped,
    top: chosen.top.map((o) => ({ name: o.name, fit: o.fit })),
    reason: chosen.reason,
    ms: chosen.ms,
  })
  if (chosen.top.length === 0) {
    console.log(`No candidates (${chosen.reason}${chosen.skipped.length ? `; ${chosen.skipped.join('; ')}` : ''}). Go on without a skill.`)
    return 1
  }
  const best = chosen.top[0]?.fit ?? 0
  const shown = chosen.top.filter((o, i) => i === 0 || (o.fit ?? 0) >= WEAK_FIT)
  console.log(best >= WEAK_FIT ? `Closest skills (fit 0–1${dirs.length ? '' : `; call ${state.calls}/${MAX_CALLS}`}):` : 'No close match. Nearest:')
  for (const [i, line] of offeredLines(shown).entries()) {
    console.log(line)
    const path = roster.get(shown[i]?.name ?? '')?.file
    if (path) console.log(`  ${path}`)
  }
  if (best >= WEAK_FIT) console.log(`${dirs.length ? 'Read the SKILL.md of one' : 'Load one with the Skill tool'} if it gives this work facts, access or a method you lack; otherwise carry on.`)
  return 0
}

process.exitCode = await main()
