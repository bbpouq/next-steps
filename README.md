# next-steps

A Claude Code mod. Early version: tested by its suite and briefly in a real
terminal session; the desktop, VS Code and mobile layouts are covered by tests only.

After a turn that edited files, ran tests, hit an error or ended on a question,
shows up to 3 buttons above the prompt with what to do next. Each one must quote
evidence the mod collected (git status, the latest test result, unfinished
tasks, open errors, the question asked); anything else is dropped, and no
buttons is a normal outcome.

- `1`-`3` in an empty prompt, or a click, presses a button.
- Commit, push, deploy, delete and similar steps need a second press, whatever
  risk the model gave them. The first press shows the full prompt.
- Buttons go when a new turn starts. A late answer is discarded.
- `/next-steps on|off` switches it, for all sessions. `/next-steps` alone shows
  the state and the shown and clicked counts.

## What it runs, reads and sends

**Programs.** One, fixed: `git --no-optional-locks status --porcelain=v1 -b`, at
the start of each turn (also while the mod is switched off) and after a turn that
finished while it is on. It finds changed files and unpushed commits, and changes
nothing.

**Tools.** One: `TaskList`, after a qualifying turn, to read the subjects of
unfinished tasks.

**Model requests.** One per qualifying turn, through your own Claude Code session
and its model provider. Like any request in the session it carries the
conversation so far (mostly read from the prompt cache), and after it the
evidence: changed file names, branch state, the latest test command, its
summary and up to 3 failing tests, commands that failed with the last line of their error, unfinished
tasks, and the question the answer ended on. It counts toward your usage. The mod
makes no other network call: no server of its own, no telemetry.

**Prompts.** Nothing is submitted until you press a button. Then the mod submits
the text the model wrote for that button, marked as coming from this plugin, with
a note for Claude Code that you pressed it. The text can say more than the label.
Commit, push, deploy, delete and similar steps show it in full before the second
press. Your permission rules still apply to whatever Claude then does.

**Hooks.** None of them changes, blocks or approves anything:

- `tool.call`: notes the main agent's edits, test runs, errors and to-do list
  from calls and their results, and passes each on as it was.
- `turn.start`, `turn.complete`: clear the buttons, and start the work above.
- `session.start`, `classic.SessionStart`: register `/next-steps`, and forget the
  evidence on `/clear` or resume.
- `command.run`: answers `/next-steps` only.
- `ui.render`: draws this mod's own row above the prompt, never another mod's.

**Stored on your machine.** The on/off setting, and a log of the last 500 events:
the button's label, the time, the turn's id, whether it needed confirming, and
shown or clicked. It is kept in Claude Code's local store for this plugin and is
never sent anywhere.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install next-steps --marketplace bbpouq/next-steps
```

From a shell:

```bash
claude plugin install next-steps --marketplace bbpouq/next-steps
```

In the desktop app: click + next to the prompt box, then Plugins, Add
marketplace with `bbpouq/next-steps`, then Add plugin.

## Tests

```bash
claude plugin test .
```

## License

MIT
