# skill-oracle

A skill router for coding agents. The agent stops carrying the full list of skills in its context. When it needs one, it runs a command:

```
$ jev-skill "polish the typography of a landing page"
Top skills for "polish the typography of a landing page" (fit 0–1; call 1/10):
- impeccable (fit 0.98): Use when the user wants to design, redesign, shape, critique…
- artifact-pages (fit 0.38): Design pass for any published page meant to be viewed or shared…
- docs (fit 0.02): Editable docs people share and comment on…
Load the one that fits with the Skill tool (skill: "<name>").
```

A small decision model ranks the skills. Decision models return probabilities and write no text, so an answer takes a second or two and costs little or nothing.

It works as a Claude Code mod, and as a plain command for any other agent that keeps skills in `SKILL.md` files.

## Why

Claude Code puts a line per installed skill into every session. With 114 skills installed, their names and descriptions come to about 48,000 characters. Hiding the list saves the context, but then the agent doesn't know what it has. The oracle gives that back on request, after the agent has understood the task, which is when the choice is easiest to make.

## How it works

1. A hook replaces the skill listing with one fixed line that tells the agent to run `jev-skill "<the task in a few words>"`. The line never changes, so the prompt cache holds. A few skills can stay listed (`alwaysListed`).
2. On each user prompt the hook saves the session's roster of skills and a short recent context to `~/.claude/jev-skill/sessions/<id>.json`.
3. The command sends two requests. The first ranks every skill by its description. The second re-reads the top three together with the opening of each `SKILL.md`, and scores each one separately: does this skill do the specific thing asked?
4. The agent gets three candidates with those scores, and loads one or none.

5. If the agent starts changing files without having looked up a skill, the hook asks the oracle itself. When a candidate scores 0.6 or more, the three go to the agent along with the result of that first edit. It happens once, and again only after ten prompts with no skill looked up. A skill that is already loaded is not pointed out again, and nothing here ever blocks an edit.

A candidate with 0.6 or more that the agent doesn't want gets a reason on the record: `jev-skill --skip <name> "<reason>"`. `jev-skill --stats 30` then shows how many strong suggestions were loaded, turned down or left without an answer, with the latest reasons.

Every call and every skill load goes to `~/.claude/jev-skill/log/<date>.jsonl`, so you can check whether the suggestions get used.

### Models

They are tried in this order, and the first one that answers wins. One key is enough to start.

| Model | Where | Median time, both requests | Right skill first | Right skill in top 3 |
|---|---|---|---|---|
| Gemini Decision 2 | Google AI Studio | 0.74 s | 24 of 28 | 28 of 28 |
| Clef | Cloudflare Workers AI | 1.73 s | 27 of 32 | 32 of 32 |
| Jev | OpenRouter | 0.53 s | 26 of 32 | 31 of 32 |

The numbers come from 32 real tasks out of our own log, with a roster of 114 skills, on 2026-12-18. The "right" skill is the one the agent went on to load. Clef had made most of those original suggestions, so the labels lean its way. Read the table as "all three are good enough", not as a ranking. Gemini has 28 tasks because it hit the free-tier limit on the other four: 50,000 input tokens per minute per key, and one call with this roster takes about 12,000. Several keys can be listed, and a refused or rate-limited key passes the call to the next one.

## Install in Claude Code

You need Claude Code 2.1.278 or newer and Node 22.18 or newer.

```sh
git clone https://github.com/nubaz/skill-oracle ~/.claude/skills/jev-skill-suggestion
mkdir -p ~/.claude/jev-skill ~/.local/bin
cp ~/.claude/skills/jev-skill-suggestion/keys.env.example ~/.claude/jev-skill/keys.env
chmod 600 ~/.claude/jev-skill/keys.env
ln -s ~/.claude/skills/jev-skill-suggestion/bin/jev-skill ~/.local/bin/jev-skill
```

Put at least one key into `~/.claude/jev-skill/keys.env`, and make sure `~/.local/bin` is on your `PATH`. Then merge this into `~/.claude/settings.json`:

```json
{
  "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1" },
  "permissions": { "allow": ["Bash(jev-skill:*)"] },
  "enabledPlugins": { "jev-skill-suggestion@skills-dir": true },
  "pluginConfigs": {
    "jev-skill-suggestion@skills-dir": {
      "options": { "alwaysListed": "", "neverSuggested": "" }
    }
  }
}
```

Keep the folder name `jev-skill-suggestion`: the settings refer to the mod by it.

Add one line to `~/.claude/CLAUDE.md`, so the agent's standing instructions name the oracle too:

```
Skills sit behind the oracle `jev-skill "<task in a few words>"` (Bash, top 3 with fit). Once the task is understood, and at each new phase, ask the oracle and load the fitting skill.
```

Start a new session, send a prompt, and ask the agent to run `jev-skill` on something one of your skills does.

## Use it with another agent

The command needs no Claude Code. Point it at folders of skills:

```sh
jev-skill --skills ~/my-skills --skills ./skills "write a database migration plan"
```

Or set `JEV_SKILL_DIRS=~/my-skills:./skills`. Each candidate then comes with the path of its `SKILL.md`, and the agent reads that file. [AGENTS.md](AGENTS.md) has setup steps written for an agent, so you can hand it this repository and ask it to install the oracle.

## Options

Set them in `pluginConfigs`, as above.

| Option | Default | What it does |
|---|---|---|
| `order` | `gemini,clef,jev` | Which models to try, first to last |
| `geminiModel`, `clefModel`, `jevModel` | `gemini-decision-2`, `clef`, `~typesafe/jev-latest` | Model ids |
| `hideListing` | `true` | Replace the skill listing with the one line |
| `alwaysListed` | empty | Skills that stay listed. `humanizer` also matches `any-plugin:humanizer` |
| `neverSuggested` | empty | Skills the oracle never offers; `plugin:*` covers a whole plugin |
| `nudge` | `true` | Ask the oracle at the first file change when no skill was looked up |
| `autoSuggest` | `false` | Also rank skills on every prompt and attach the candidates |
| `excerptChars` | `700` | How much of each `SKILL.md` the second request reads |

`autoSuggest` was on at first. We turned it off because the first prompt of a session often doesn't yet say what the work is, and the suggestions missed.

## What leaves your machine

The model receives the task text, your skills' names and descriptions, and the opening of three `SKILL.md` files. Inside Claude Code it also gets a short recent context: the first task of the session, the last two messages and the end of the last reply.

Text that looks like a key or password is dropped before sending, by a pattern that will not catch everything. Google may use free-tier AI Studio content to improve its products. If that matters for your work, use a paid key or set `order` to `clef,jev`.

## What we learned from two months of use

Between 2026-10-20 and 2026-12-18, in 146 Claude Code sessions:

- When the oracle's best candidate scored 0.6 or more, the agent loaded one of the three, or already had it loaded, in 39 of 60 cases.
- In 72 sessions the agent neither asked the oracle nor loaded any skill. Some of those sessions had no use for one, and the log can't tell which. We think this is the bigger gap: ranking is already decent, asking is not a habit yet. The question at the first file change is our answer to it, added on 2026-12-18, so there are no numbers on it yet.
- The first request sees only names and descriptions, so a vague description can keep a good skill out of the top three. The same skill installed through two plugins took two of the three places, so copies are now folded into one.
- When a skill moves to another plugin, its prefix changes, and a list of full names stops matching without any error. Two of our five `alwaysListed` skills dropped out that way, so bare names work there now.

## Tests

```sh
node tests/select.check.ts   # models, parsing, context
claude plugin test .         # the hooks, against a stubbed engine
```

## Credits

Built on the `jev-skill-suggestion` mod from [davila7/claude-code-templates](https://github.com/davila7/claude-code-templates) (MIT), which follows TypeSafe's [skill suggestion cookbook](https://docs.typesafe.ai/cookbooks/skill_suggestion). The command, the fallback chain, the recent context, the log and the use outside Claude Code were added here. The names `jev-skill` and `jev-skill-suggestion` come from the first model it used.

MIT license.
