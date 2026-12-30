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

Each qualifying turn costs one extra model request over the conversation, mostly
read from the prompt cache. The log (label, time, shown or clicked; the last 500)
stays in the mod's local store.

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
