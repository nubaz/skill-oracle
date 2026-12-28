# skill-oracle

A skill router for coding agents. The agent stops carrying the full list of skills in its context. It gets a short index of the skills you pick, a suggestion when a message clearly matches a skill, and a command that searches the rest:

```
$ jev-skill "polish the typography of a landing page"
Closest skills (fit 0–1; call 1/10):
- impeccable (fit 0.98): Use when the user wants to design, redesign, shape, critique…
- artifact-pages (fit 0.38): Design pass for any published page meant to be viewed or shared…
Load one with the Skill tool if it gives this work facts, access or a method you lack; otherwise carry on.
```

A small decision model ranks the skills. Decision models return probabilities and write no text, so an answer takes a second or two and costs little or nothing.

It works as a Claude Code mod, and as a plain command for any other agent that keeps skills in `SKILL.md` files.

## Why

Claude Code puts a line per installed skill into every session. With 144 skills installed, their names and descriptions come to about 44,000 characters. Hiding the list saves the context, but then the agent doesn't know what it has. The index and the suggestions give that back in about 2,300 characters.

## How it works

1. A hook replaces the skill listing with your index (`~/.claude/jev-skill/index.md`) and one line about `jev-skill`. Only skills this session has are shown, under the names the Skill tool takes. The text stays the same during a session, so the prompt cache holds. Subagents get the same text.
2. On each message the hook saves the session's skills and the recent context to `~/.claude/jev-skill/sessions/<id>.json`, and ranks the skills against the message. The context is the work carried over, the first task, the last messages, the ends of the last replies, and the message itself.
3. Ranking takes two requests. The first ranks every skill by its description. The second re-reads the top three together with the opening of each `SKILL.md`, and scores each one separately: does this skill do the specific thing asked?
4. A skill that scores 0.7 or more goes to the agent with the message, once per skill and session. When the best score is between 0.3 and 0.7, the agent gets the near skills and is asked to run `jev-skill` in its own words, once for the same skills. Below 0.3 nothing is said. A message that opens with a heading or runs over 4,000 characters is a brief with its own method, so it is left alone. After three seconds the message goes through without a suggestion.
5. The line under the index asks the agent to search when it starts a piece of work and when the work changes kind. It runs `jev-skill "<what it needs to know or do>"`.

Every call, suggestion and skill load goes to `~/.claude/jev-skill/log/<date>.jsonl`. `jev-skill --stats 30` shows how many strong answers were followed by a load, and how many requests to search were followed by a search.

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
cp ~/.claude/skills/jev-skill-suggestion/index.example.md ~/.claude/jev-skill/index.md
```

Put at least one key into `~/.claude/jev-skill/keys.env`, and make sure `~/.local/bin` is on your `PATH`. List your own skills in `index.md`. Then merge this into `~/.claude/settings.json`:

```json
{
  "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1" },
  "permissions": { "allow": ["Bash(jev-skill:*)"] },
  "enabledPlugins": { "jev-skill-suggestion@skills-dir": true },
  "pluginConfigs": {
    "jev-skill-suggestion@skills-dir": {
      "options": { "neverSuggested": "" }
    }
  }
}
```

Keep the folder name `jev-skill-suggestion`: the settings refer to the mod by it.

Add one line to `~/.claude/CLAUDE.md`, so the agent's standing instructions name the oracle too:

```
The session shows a short index of skills; `jev-skill "<what you need to know or do>"` (Bash) searches the rest. Load the one that gives this work facts, access or a method you lack, before that part of the work.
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
| `alwaysListed` | empty | Without an `index.md`: skills that stay in the listing with their full descriptions |
| `neverSuggested` | empty | Skills that are never ranked. `humanizer` also matches `any-plugin:humanizer`; `plugin:*` covers a whole plugin |
| `autoSuggest` | `true` | Rank the skills against each message and attach a strong match |
| `fitsThreshold` | `0.7` | The fit from which a skill is suggested |
| `excerptChars` | `700` | How much of each `SKILL.md` the second request reads |

Put two kinds of skills into `neverSuggested`: those already in your index that match almost any task (a memory skill, for example), and general method skills such as "plan first" or "debug systematically". In our test they took the first place in most of the wrong suggestions.

## What leaves your machine

The model receives the task text, your skills' names and descriptions, and the opening of three `SKILL.md` files. With `autoSuggest` on, that happens for every message of 15 characters or more, except briefs, and the task text is the message itself. Inside Claude Code the model also gets a short recent context: the first task of the session, up to three earlier messages and the ends of the last two replies.

Text that looks like a key or password is dropped before sending, by a pattern that will not catch everything. Google may use free-tier AI Studio content to improve its products. If that matters for your work, use a paid key or set `order` to `clef,jev`.

## What we measured

On 2026-12-28 we took 114 real messages from our own sessions. A separate Claude Opus 5.6 session, which did not see the oracle's answers, marked which skills would have helped with each: 45 messages needed one and 69 did not.

| | Suggested | Helpful | Acceptable | Wrong |
|---|---|---|---|---|
| Fit 0.7, with the exclusions above | 19 | 13 | 5 | 1 |

None of the 69 messages that needed no skill got a wrong suggestion. The exclusions were chosen on the first 64 messages and checked on the other 50. The rule is quiet, though: it finds about a third of the messages where a skill would help. The index and the request to search are there for the rest. On the same messages the request would appear in 31, and 17 of those needed a skill the suggestion had missed (26 were missed in all). Our own index of 20 names covered 17 of the 21 such messages in the second set.

Earlier versions left two lessons, from a week of logs (279 sessions):

- Asking the oracle at the first file change came too late. Of 113 such hints, 9 were followed by a load, and 75 had gone to automatic reviews that already had their own instructions.
- Asking the agent to record why it passed on a skill cost one more turn over the whole context each time, and it told us little.

We also gave the same four tasks that need a skill to the old and the new version, one live session each. Both loaded the right skill every time. The old version asked the oracle first in all four, and the new one loaded the skill without asking. Version 0.5.0 added the request to search and a firmer standing line. On six vaguer tasks the agent searched in five, against two with 0.4.0. These are too few runs to claim a saving in tokens, and we have not measured whether loading a skill makes the finished work better.

## Tests

```sh
node tests/select.check.ts   # models, parsing, context
claude plugin test .         # the hooks, against a stubbed engine
```

## Credits

Built on the `jev-skill-suggestion` mod from [davila7/claude-code-templates](https://github.com/davila7/claude-code-templates) (MIT), which follows TypeSafe's [skill suggestion cookbook](https://docs.typesafe.ai/cookbooks/skill_suggestion). The command, the fallback chain, the recent context, the log and the use outside Claude Code were added here. The names `jev-skill` and `jev-skill-suggestion` come from the first model it used.

MIT license.
