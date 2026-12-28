# Setup for agents

You are installing skill-oracle: the command `jev-skill "<task>"`, which returns the three installed skills that best fit a task.

## Claude Code

Follow "Install in Claude Code" in [README.md](README.md). Ask the user which 10 to 25 skills belong in `~/.claude/jev-skill/index.md`, or propose them from the skills they load most. Merge the settings block into the existing `~/.claude/settings.json` and keep everything already there. The user puts the keys into `~/.claude/jev-skill/keys.env` themselves.

## Any other agent

1. Check that `node --version` is 22.18 or newer.
2. Clone the repository and symlink `bin/jev-skill` into a folder on `PATH`.
3. Copy `keys.env.example` to `~/.claude/jev-skill/keys.env` with mode 600. The path is the same for every agent. Ask the user to fill in at least one key.
4. Set `JEV_SKILL_DIRS` to the colon-separated folders that hold your skills. Each skill is a folder with a `SKILL.md` whose frontmatter has `name` and `description`.
5. Take the full skill listing out of your system prompt, and put this in its place:

   ```
   Skills are searched with `jev-skill "<what you need to know or do>"` (shell, top 3 with fit). When the work needs facts, access or a method you lack, ask it, read the SKILL.md of the one that fits, and follow it.
   ```

6. Check it: run `jev-skill` on a task that one of the skills covers. That skill should come back with a fit above 0.6.

## Working on the code

- `hooks/policy.ts`: questions, parsing and wording, with no I/O.
- `hooks/select.ts`: the model chain, the two requests and the log. The hook and the command share it.
- `hooks/jev-skill-suggestion.ts`: the Claude Code hooks.
- `bin/jev-skill.ts`: the command.
- Run `node tests/select.check.ts` and `claude plugin test .` after a change. Neither makes network calls.
- Claude Code reads the hooks module statically: a function that takes `$` has to be declared at the top level of its file. `claude plugin validate .` reports it when one is not.
- To add a model, add its wire shape to `policy.ts` if it needs a new one, and a block to `backends()` in `select.ts`.
