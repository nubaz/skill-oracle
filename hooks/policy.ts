/**
 * jev-skill-suggestion: pure decision logic, no I/O.
 *
 * Two requests per selection, after TypeSafe's "Skill suggestion" cookbook
 * (https://docs.typesafe.ai/cookbooks/skill_suggestion):
 *
 *   request 1  rank every skill by its one-line description (`which`, a Choice)
 *              and ask three yes/no questions about the request itself. Their
 *              mean is the gate: does this request want a skill at all?
 *   request 2  re-read the top few with the opening of their SKILL.md and ask
 *              one yes/no per candidate: does it do the specific thing asked?
 *
 * Two wire shapes carry the same questions: SystemOne (Clef, Jev) takes
 * `{ model, state, questions }`, Gemini's Decisions API takes
 * `{ model, input, questions }` with `input` as one string.
 */

export type Wire = 'systemone' | 'gemini'

/** One skill as the model could be told about it: its name and one line. */
export interface Skill {
  name: string
  description: string
}

/** A shortlisted skill with the longer text the second request reads. */
export interface Candidate extends Skill {
  /** The full description and the opening of the skill's body, joined. */
  detail: string
}

/** What the first request answered. */
export interface Wide {
  /** Every skill with the probability it was given, surest first. */
  ranked: { name: string; probability: number | null }[]
  /** The mean of the oriented gate nouls, or null when none was answered. */
  gate: number | null
  /** Each gate noul as answered, for the log. */
  gateValues: Record<string, number>
}

/** What the second request answered. */
export interface Rerank {
  /** The candidate the Choice named. */
  winner: string
  /** Confidence in that choice, or null when the backend reported none. */
  confidence: number | null
  /** P(true) per candidate that it does the specific thing asked. */
  fits: Record<string, number>
}

/** A comma-separated option as a set of trimmed, non-empty names. */
export function parseNames(option: string): Set<string> {
  return new Set(
    option
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  )
}

/**
 * Reads the engine's `skill_listing` attachment: a header line, then one
 * `- name: description` per skill. A description may run over several lines,
 * and an entry the engine trimmed to fit its budget has no description at
 * all. Anything before the first entry is the header and is skipped.
 */
export function parseListing(text: string): Skill[] {
  const skills: Skill[] = []
  let current: Skill | null = null
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    // A name has no spaces, so it runs up to the first `: `; a name that
    // itself contains `:` (`engineering:code-review`) is kept whole.
    const entry = /^- (\S+?)(?::\s(.*))?$/.exec(line)
    if (entry) {
      current = { name: entry[1] as string, description: (entry[2] ?? '').trim() }
      skills.push(current)
    } else if (current && line.trim()) {
      current.description = `${current.description} ${line.trim()}`.trim()
    }
  }
  return skills
}

/**
 * The skills the decision model is offered. Once the engine's listing has been
 * seen (name to description), exactly what it listed, Claude Code's own skills
 * included: the listing is the engine's word on what the Skill tool will load.
 * Before that, every command that is not a built-in (`/help`, `/clear`).
 */
export function catalog(
  commands: readonly { name: string; description: string; source: string }[],
  listed: ReadonlyMap<string, string>,
  excluded: ReadonlySet<string>,
): Skill[] {
  const skills = new Map<string, Skill>()
  const add = (name: string, description: string) => {
    const known = skills.get(name)?.description ?? ''
    if (!isExcluded(name, excluded)) skills.set(name, { name, description: description.trim().length > known.length ? description.trim() : known })
  }
  for (const [name, description] of listed) add(name, description)
  for (const command of commands) {
    if (listed.size > 0 ? listed.has(command.name) : command.source !== 'builtin') add(command.name, command.description)
  }
  return withoutCopies([...skills.values()])
}

/** Whether a name is configured out: by itself, under any plugin prefix, or by its prefix as `plugin:*`. */
const isExcluded = (name: string, excluded: ReadonlySet<string>) =>
  excluded.has(name) || excluded.has(shortName(name)) || (name.includes(':') && excluded.has(`${name.slice(0, name.indexOf(':'))}:*`))

/**
 * One of each skill that two plugins ship under the same short name and the
 * same opening of the description: the copy from the plugin with more skills here, whose
 * other skills refer to it. Two copies would take two of the three places.
 */
export function withoutCopies(skills: readonly Skill[]): Skill[] {
  const prefix = (name: string) => name.slice(0, name.lastIndexOf(':') + 1)
  const keyOf = (skill: Skill) => `${shortName(skill.name)}\n${skill.description.slice(0, 40)}`
  const family = new Map<string, number>()
  for (const { name } of skills) family.set(prefix(name), (family.get(prefix(name)) ?? 0) + 1)
  const best = new Map<string, Skill>()
  for (const skill of skills) {
    const key = keyOf(skill)
    const other = best.get(key)
    if (!other || (family.get(prefix(skill.name)) ?? 0) > (family.get(prefix(other.name)) ?? 0)) best.set(key, skill)
  }
  return skills.filter((skill) => best.get(keyOf(skill)) === skill)
}

/** `plugin:skill` without its prefix, which changes when a skill moves between plugins. */
export const shortName = (name: string) => name.slice(name.lastIndexOf(':') + 1)

/**
 * The listing with only `keep` left in it, or null when nothing is kept: what
 * the model reads in place of the engine's full listing.
 */
export function trimListing(text: string, keep: ReadonlySet<string>): string | null {
  if (keep.size === 0) return null
  const wanted = parseListing(text).filter((skill) => keep.has(skill.name) || keep.has(shortName(skill.name)))
  // Two plugins may carry the same skill: the one without a prefix, else the first, stands for both.
  const kept = wanted.filter((skill) => skill === (wanted.find((s) => s.name === shortName(skill.name)) ?? wanted.find((s) => shortName(s.name) === shortName(skill.name))))
  if (kept.length === 0) return null
  const header = text.split('\n').find((line) => line.trim() && !line.startsWith('- ')) ?? ''
  return [header.trim(), '', ...kept.map(line)].join('\n')
}

function line(skill: Skill): string {
  return skill.description ? `- ${skill.name}: ${skill.description}` : `- ${skill.name}`
}

/**
 * Whether a skill or plugin name may be spliced into a path: the engine's
 * names are directory basenames, so anything with a path separator or a
 * `..` segment is refused rather than resolved.
 */
function safeName(name: string): boolean {
  return name.length > 0 && !name.includes('/') && !name.includes('\\') && !name.split(':').includes('..')
}

/**
 * The relative files a skill's body may live in, project or user level, by
 * how Claude Code lays skills and commands out. A plugin's are under its
 * install path instead, with the plugin prefix taken off the name.
 */
export function skillFileCandidates(name: string, plugin?: string): string[] {
  if (!safeName(name) || (plugin !== undefined && !safeName(plugin))) return []
  const short = plugin && name.startsWith(`${plugin}:`) ? name.slice(plugin.length + 1) : name
  const asPath = short.replace(/:/g, '/')
  const files = [
    `.claude/skills/${short}/SKILL.md`,
    `.claude/commands/${asPath}.md`,
    `.claude/skills/${asPath}/SKILL.md`,
  ]
  if (plugin) {
    // A plugin auto-loaded from a skills dir keeps its own `skills/` inside.
    files.push(`.claude/skills/${plugin}/skills/${short}/SKILL.md`)
    files.push(`.claude/skills/${plugin}/commands/${asPath}.md`)
  }
  return files
}

/** Whether a name is one the engine would run as `/name`: no whitespace. */
export function commandLike(name: string): boolean {
  return name.length > 0 && !/\s/.test(name)
}

/** One top-level frontmatter field as a single line, or null. Reads `>` and `|` blocks too. */
export function frontmatterField(markdown: string, key: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (!frontmatter) return null
  const lines = (frontmatter[1] as string).split(/\r?\n/)
  const at = lines.findIndex((l) => l.startsWith(`${key}:`))
  if (at < 0) return null
  const parts = [(lines[at] as string).slice(key.length + 1).trim().replace(/^[>|][+-]?$/, '')]
  for (const l of lines.slice(at + 1)) {
    if (l.trim() && !/^\s/.test(l)) break
    parts.push(l.trim())
  }
  return parts.filter(Boolean).join(' ').replace(/^["']|["']$/g, '') || null
}

/** The `name:` a SKILL.md's frontmatter declares, or null. */
export const frontmatterName = (markdown: string) => frontmatterField(markdown, 'name')

/**
 * Display name → directory name, from the skills found on disk: only the
 * ones whose frontmatter `name:` differs from their directory, since those
 * are the ones `$.command.list()` reports under a name the engine will not
 * run, list or override. First found wins.
 */
export function displayIds(found: readonly { dir: string; markdown: string }[]): Map<string, string> {
  const ids = new Map<string, string>()
  for (const { dir, markdown } of found) {
    const declared = frontmatterName(markdown)
    if (declared && declared !== dir && !ids.has(declared)) ids.set(declared, dir)
  }
  return ids
}

/** Commands with every display name replaced by the engine's id. */
export function canonical<T extends { name: string }>(commands: readonly T[], ids: ReadonlyMap<string, string>): T[] {
  if (ids.size === 0) return [...commands]
  return commands.map((command) => (ids.has(command.name) ? { ...command, name: ids.get(command.name) as string } : command))
}

/**
 * A claude.ai-synced skill's file: Claude Code keeps them under
 * `~/.claude/skills/synced/<account>/<skill>/SKILL.md`, listed to the model
 * with a prefix (`anthropic-skills:pptx`) that is not on disk.
 */
export function syncedFileCandidates(home: string, accounts: readonly string[], name: string): string[] {
  if (!safeName(name)) return []
  const short = name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name
  return accounts.filter(safeName).map((account) => `${home}/.claude/skills/synced/${account}/${short}/SKILL.md`)
}

/**
 * The same files under a plugin's install path, as
 * `~/.claude/plugins/installed_plugins.json` records it.
 */
export function pluginFileCandidates(installPath: string, name: string, plugin: string): string[] {
  if (!safeName(name) || !safeName(plugin)) return []
  const short = name.startsWith(`${plugin}:`) ? name.slice(plugin.length + 1) : name
  const root = installPath.replace(/\/+$/, '')
  return [`${root}/skills/${short}/SKILL.md`, `${root}/commands/${short.replace(/:/g, '/')}.md`]
}

/**
 * The install paths `installed_plugins.json` records for a plugin name, any
 * marketplace: the keys are `name@marketplace`.
 */
export function installPathsOf(installedJson: string, plugin: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(installedJson)
  } catch {
    return []
  }
  const plugins = (parsed as { plugins?: Record<string, { installPath?: string }[]> }).plugins
  if (!plugins) return []
  const paths: string[] = []
  for (const [key, entries] of Object.entries(plugins)) {
    if (key !== plugin && !key.startsWith(`${plugin}@`)) continue
    for (const entry of entries ?? []) {
      if (typeof entry?.installPath === 'string') paths.push(entry.installPath)
    }
  }
  return paths
}

/**
 * What the second request reads for one skill: its full frontmatter
 * description, then the opening of its body with the frontmatter taken off.
 * With no file found, the one-line description alone.
 */
export function detailOf(skill: Skill, markdown: string | null, excerptChars: number): string {
  if (!markdown) return skill.description || `A skill named ${skill.name}.`
  let body = markdown
  let description = skill.description
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown)
  if (frontmatter) {
    body = markdown.slice(frontmatter[0].length)
    const value = frontmatterField(markdown, 'description')
    if (value && value.length > description.length) description = value
  }
  const excerpt = body.trim().slice(0, Math.max(0, excerptChars))
  if (!excerpt) return description || `A skill named ${skill.name}.`
  return description ? `${description} — ${excerpt}` : excerpt
}

/**
 * Whether a skill's own frontmatter lets the model invoke it. A skill with
 * `disable-model-invocation: true` is left out of the engine's listing and
 * refused by the Skill tool, so it must never be suggested; before the
 * listing has been seen, this is the only way to tell. No file, or no such
 * field, reads as invocable.
 */
export function modelInvocable(markdown: string | null): boolean {
  if (!markdown) return true
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (!frontmatter) return true
  return !/^disable-model-invocation:\s*true\s*$/m.test(frontmatter[1] as string)
}

/**
 * The three questions about the request, each asking a different way whether
 * it wants an action taken rather than an explanation given. Questions about
 * subject matter would not separate "explain what a monad is" from a task
 * that needs a skill, since both are software.
 */
export const GATE_QUESTIONS: Record<string, string> = {
  acts_on_user_system:
    "Is the assistant being asked to act on the user's files, accounts, devices, or online services, rather than only to explain or advise?",
  would_follow_documented_procedure:
    'Would a careful expert answering this consult a specific documented procedure or set of commands, rather than answering from general understanding?',
  prose_suffices:
    "Could a knowledgeable generalist fully satisfy this request in prose, with no tools, no documentation, and no access to the user's files or accounts?",
}

/** Gate questions where a yes points away from needing a skill. */
const INVERTED = new Set(['prose_suffices'])

const yesNo = (instructions: string) => ({ type: 'noul', instructions })

/** The first request's `questions`: the ranking and the gate. */
export function wideQuestions(skills: readonly Skill[]): Record<string, unknown> {
  const criteria: Record<string, string> = {}
  for (const skill of skills) criteria[skill.name] = skill.description || `A skill named ${skill.name}.`
  const questions: Record<string, unknown> = {
    which: {
      type: 'choice',
      instructions:
        "Which of these skills, if any, is the right one to load to help with the user's latest request?",
      criteria,
    },
  }
  for (const [key, text] of Object.entries(GATE_QUESTIONS)) {
    questions[`gate-${key}`] = yesNo(text)
  }
  return questions
}

/** The second request's `questions`: the shortlist re-read, one `fits` each. */
export function rerankQuestions(candidates: readonly Candidate[]): Record<string, unknown> {
  const criteria: Record<string, string> = {}
  for (const candidate of candidates) criteria[candidate.name] = candidate.detail
  // Clef and Gemini refuse a choice with fewer than two options.
  if (candidates.length < 2) criteria.none_of_these = 'None of these skills fits the request.'
  const questions: Record<string, unknown> = {
    which: {
      type: 'choice',
      instructions:
        "Exactly one of these skills is the right one to load for the user's latest request. Which one? Read what each actually does, not just its name.",
      criteria,
    },
  }
  // Question ids must match [A-Za-z0-9_-]{1,64} on Gemini, and skill names hold
  // `:`, so each `fits` goes by its place in the shortlist.
  for (const [i, candidate] of candidates.entries()) {
    questions[`fits-${i}`] = yesNo(
      `Does the skill '${candidate.name}' do the specific thing the user's request asks for? It is described as: ${candidate.description || candidate.detail}`,
    )
  }
  return questions
}

/** A request body in the backend's wire shape. */
export function requestBody(
  wire: Wire,
  prompt: string,
  questions: Record<string, unknown>,
  model: string,
  recent = '',
): string {
  if (wire === 'gemini') {
    const input = `Latest request:\n${prompt}${recent ? `\n\nRecent context:\n${recent}` : ''}`
    return JSON.stringify({ model, input, questions })
  }
  return JSON.stringify({ model, state: { request: prompt, recent_context: recent }, questions })
}

/** The request headers. */
export function requestHeaders(wire: Wire, key: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(wire === 'gemini' ? { 'x-goog-api-key': key } : { authorization: `Bearer ${key}` }),
  }
}

type Answers = Record<string, Record<string, unknown>>

function answersOf(responseText: string): Answers | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(responseText)
  } catch {
    return null
  }
  // Cloudflare's REST API wraps the answer: `{ result: { answers }, success }`.
  const root = (parsed as { result?: unknown }).result ?? parsed
  const answers = (root as { answers?: Answers }).answers
  return answers && typeof answers === 'object' ? answers : null
}

/** P(true) of a yes/no answer. */
function yesNoOf(answer: Record<string, unknown> | undefined): number | null {
  return typeof answer?.noul === 'number' ? answer.noul : null
}

/**
 * Reads the first request's answer. The ranking is the Choice's probability
 * distribution, surest first; a backend that sends none ranks the named
 * choice alone, at the reported confidence or none. The gate is the mean of
 * the oriented nouls that were answered, or null when none was.
 */
export function readWide(responseText: string): Wide | null {
  const answers = answersOf(responseText)
  const which = answers?.which
  if (!answers || !which || typeof which.choice !== 'string') return null

  const probabilities = which.probabilities as Record<string, number> | undefined
  const ranked: Wide['ranked'] = []
  if (probabilities) {
    for (const [name, probability] of Object.entries(probabilities)) {
      if (typeof probability === 'number') ranked.push({ name, probability })
    }
    ranked.sort((a, b) => (b.probability ?? 0) - (a.probability ?? 0))
  }
  if (ranked.length === 0) {
    ranked.push({
      name: which.choice,
      probability: typeof which.confidence === 'number' ? which.confidence : null,
    })
  }

  const gateValues: Record<string, number> = {}
  const oriented: number[] = []
  for (const key of Object.keys(GATE_QUESTIONS)) {
    const value = yesNoOf(answers[`gate-${key}`])
    if (value === null) continue
    gateValues[key] = value
    oriented.push(INVERTED.has(key) ? 1 - value : value)
  }
  const gate = oriented.length > 0 ? oriented.reduce((a, b) => a + b, 0) / oriented.length : null
  return { ranked, gate, gateValues }
}

/** Reads the second request's answer. */
export function readRerank(responseText: string, names: readonly string[]): Rerank | null {
  const answers = answersOf(responseText)
  const which = answers?.which
  if (!answers || !which || typeof which.choice !== 'string') return null
  const fits: Record<string, number> = {}
  for (const [key, answer] of Object.entries(answers)) {
    if (!key.startsWith('fits-')) continue
    const name = names[Number(key.slice('fits-'.length))]
    const value = yesNoOf(answer)
    if (name !== undefined && value !== null) fits[name] = value
  }
  return {
    winner: which.choice,
    confidence: typeof which.confidence === 'number' ? which.confidence : null,
    fits,
  }
}

export interface PolicyConfig {
  /** How many of the ranking the second request re-reads. */
  shortlist: number
  /** The gate mean under which nothing is suggested. */
  gateThreshold: number
  /** The best `fits` under which the whole shortlist is dropped. */
  fitsThreshold: number
}

/** The shortlist the second request reads: the top of the ranking, by name. */
export function shortlistOf(wide: Wide, skills: readonly Skill[], count: number): Skill[] {
  const byName = new Map(skills.map((skill) => [skill.name, skill]))
  const picked: Skill[] = []
  for (const entry of wide.ranked) {
    const skill = byName.get(entry.name)
    if (skill) picked.push(skill)
    if (picked.length >= count) break
  }
  return picked
}

/** Whether the first request's answer is worth a second look at all. */
export function passesGate(wide: Wide, config: PolicyConfig): boolean {
  return wide.gate === null || wide.gate >= config.gateThreshold
}

/** Text that looks like it holds a key or password never leaves the machine. */
export const SECRET =
  /(sk-[A-Za-z0-9_-]{16,}|AIza[\w-]{30,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY|(?:api[_-]?key|token|secret|password|пароль)\s*[:=]\s*\S{8,})/i

/** One candidate as offered to the model: its line and how well it fits. */
export interface Offered {
  name: string
  description: string
  /** The rerank's `fits`, or the ranking's probability when no rerank answered. */
  fit: number | null
}

/**
 * The shortlist ordered for the model, best first. With a rerank, by its
 * per-skill `fits`; without one, in the ranking's order with its probability.
 */
export function topOf(wide: Wide, rerank: Rerank | null, shortlist: readonly Skill[]): Offered[] {
  const offered = shortlist.map((skill) => ({
    name: skill.name,
    description: skill.description,
    fit: rerank
      ? (rerank.fits[skill.name] ?? null)
      : (wide.ranked.find((entry) => entry.name === skill.name)?.probability ?? null),
  }))
  return offered.sort((a, b) => (b.fit ?? -1) - (a.fit ?? -1))
}

/** A description cut to one short line. */
function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** The candidates as the model reads them, from `jev-skill` and in the block on a prompt. */
export function offeredLines(top: readonly Offered[]): string[] {
  return top.map((o) => `- ${o.name} (fit ${reported(o.fit)}): ${oneLine(o.description, 240) || 'no description'}`)
}

/** The fit from which a candidate is worth the model's attention unasked. */
export const STRONG_FIT = 0.6

/** Under this a candidate is not shown beside a better one. */
export const WEAK_FIT = 0.3

/** What of a selection goes to the model with a prompt: strong candidates it has not been shown or loaded yet, two at most. */
export function worthSaying(top: readonly Offered[], known: readonly string[], threshold: number): Offered[] {
  const seen = new Set(known.map(shortName))
  return top.filter((o) => (o.fit ?? 0) >= threshold && !seen.has(shortName(o.name))).slice(0, 2)
}

/** The block attached to a prompt. */
export function topBlock(top: readonly Offered[]): string | null {
  if (top.length === 0) return null
  return [
    '<skill_relevance>',
    'A small model matched this message with your skills:',
    ...offeredLines(top),
    'A match this strong is rarely wrong, and a skill holds local practice and facts that its name does not show. Load it with the Skill tool before you start that part of the work, unless the message turns out to be about something else.',
    '</skill_relevance>',
  ].join('\n')
}

/**
 * The block for a message that is near some skills and clearly at none: the ranking saw
 * only the message, so the model, which knows the work, is asked to search in its own words.
 * Null when every near skill was named before.
 */
export function searchBlock(top: readonly Offered[], known: readonly string[]): string | null {
  const seen = new Set(known.map(shortName))
  const near = top.filter((o) => (o.fit ?? 0) >= WEAK_FIT && !seen.has(shortName(o.name)))
  if (near.length === 0) return null
  return [
    '<skill_relevance>',
    'This message is near these skills, and a small model that saw only the message could not settle on one:',
    ...offeredLines(near),
    'You know the work better. In the same step as your first lookups, run `jev-skill "<the tool, service or result you need>"` with Bash and load what fits. A question or remark you can answer directly needs no search.',
    '</skill_relevance>',
  ].join('\n')
}

/**
 * A prompt that is a whole brief (it opens with a heading, or runs long) fixes
 * its own method, and a notice from the harness is no task: neither gets a suggestion.
 */
export const ownBrief = (prompt: string) => /^(#{1,6}\s|<|\/\S|\[bb (system|automation))/.test(prompt) || prompt.length > 4000

/**
 * What the model reads in place of the skill listing. Fixed for a session, so
 * the prompt cache holds.
 */
export const LISTING_LINE =
  'Many more skills and tools are installed than you see here, and only a search shows them. When you start a piece of work, and when it moves to another kind of work (finding out, building, checking, writing for people), run `jev-skill "<what you need to know or do>"` with Bash in the same step as your first lookups, and load what fits.'

const INDEX_HEAD =
  'Skills hold facts, access and working methods you would not otherwise have here. When one below covers the work in hand, load it with the Skill tool before that part of the work. Questions, remarks and ordinary engineering usually need none.'

/** Whether a listing is one this mod wrote, in this version or an earlier one: a resumed session replays it. */
export const isOurs = (text: string) => text.includes('`jev-skill "<')

/**
 * The index: `- name: a few words` lines from the person's index file, for the
 * skills this session has, under the name the Skill tool takes. Null when none is left.
 */
export function indexListing(index: string, skills: readonly Skill[]): string | null {
  const lines: string[] = []
  for (const raw of index.split('\n')) {
    // Headings, notes and blank lines are the person's own.
    const entry = /^- (\S+?)(?::(?:\s+(.*))?)?$/.exec(raw.trimEnd())
    if (!entry) continue
    const wanted = { name: entry[1] as string, description: entry[2]?.trim() ?? '' }
    const same = skills.filter((s) => s.name === wanted.name || shortName(s.name) === wanted.name)
    const skill = same.find((s) => s.name === wanted.name) ?? same[0]
    if (skill) lines.push(line({ name: skill.name, description: wanted.description || oneLine(skill.description) }))
  }
  return lines.length > 0 ? [INDEX_HEAD, '', ...lines].join('\n') : null
}

/** The note a handoff message points at, or null. Only a file name is taken, never a path to follow. */
export const handoffNote = (text: string) => /\/\.claude\/handoffs\/([\w.-]+\.md)/.exec(text)?.[1] ?? null

/** What a handoff note says the work is: its `# ` title, without the word Handoff. */
export const noteTitle = (markdown: string) => /^# (?:Handoff:\s*)?(.+)$/m.exec(markdown)?.[1]?.trim() ?? ''

/** A user message without what the harness wrapped around the person's words. */
export function ownWords(text: string): string {
  const bare = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').trim()
  if (/^This session is being continued from a previous conversation/.test(bare)) {
    return /Primary Request and Intent:?([\s\S]*)/.exec(bare)?.[1]?.trim() ?? ''
  }
  if (/^(Прочитай|Read) \S*\/\.claude\/handoffs\//.test(bare)) {
    return /(?:Моё сообщение|My message):\s*([\s\S]*)/.exec(bare)?.[1]?.trim() ?? ''
  }
  return bare.startsWith('<') ? '' : bare
}

/**
 * What the decision model reads beside the query: the work carried over from
 * an earlier session, the first task, the last three user messages, the ends
 * of the last two replies, and (for the command, whose query is the agent's
 * own wording) the message being answered. Pieces with a secret are dropped.
 */
export function recentContext(
  messages: readonly { role: 'user' | 'assistant'; text: string }[],
  current: string,
  extra: { carried?: string; withCurrent?: boolean } = {},
): string {
  const users = messages.filter((m) => m.role === 'user' && ownWords(m.text) && m.text.trim() !== current.trim())
  const replies = messages.filter((m) => m.role === 'assistant' && ownWords(m.text)).slice(-2)
  const pieces: string[] = []
  const add = (label: string, text: string | undefined, max: number, tail = false) => {
    if (!text || SECRET.test(text)) return
    const flat = ownWords(text).replace(/\s+/g, ' ').trim()
    if (!flat) return
    const cut = flat.length <= max ? flat : tail ? `…${flat.slice(-max)}` : `${flat.slice(0, max)}…`
    pieces.push(`${label}: ${cut}`)
  }
  add('Work carried over from an earlier session', extra.carried, 400)
  add('Task the session started with', users[0]?.text, 600)
  for (const m of users.slice(1).slice(-3)) add('Earlier user message', m.text, 400)
  if (replies.length > 1) add("Assistant's reply before the last (end)", replies[0]?.text, 300, true)
  add("Assistant's last reply (end)", replies.at(-1)?.text, 600, true)
  if (extra.withCurrent) add('User message being answered now', current, 1500)
  return pieces.join('\n')
}

/** A number for the log, or `n/d` when the backend reported none. */
function reported(value: number | null): string {
  return value === null ? 'n/d' : value.toFixed(2)
}
