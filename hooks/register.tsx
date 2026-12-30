import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { LogEntry, Offer, Step } from '../types'
import {
  collectFacts,
  forkPrompt,
  hasNewFiles,
  isMainTurnEnd,
  isTestCommand,
  newTurn,
  oneLine,
  parseGitStatus,
  parseSteps,
  parseTestRun,
  questionIn,
  shouldGenerate,
} from './logic'
import type { GitStatus, TestRun } from './logic'

const NAME = 'next-steps'
const LOG_LIMIT = 500
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit']

const offer = atom({ plugin: 'next-steps', key: 'offer' } as const, null, {
  shape: 'offer-1',
})

async function gitStatus($: EngineInterface): Promise<GitStatus | null> {
  try {
    const { exitCode, stdout } = await $.process.run(
      ['git', '--no-optional-locks', 'status', '--porcelain=v1', '-b'],
      { timeoutMs: 5000 },
    )

    return exitCode === 0 ? parseGitStatus(stdout) : null
  } catch {
    return null
  }
}

/** Subjects of the session's unfinished tasks, null without a task list. */
async function openTasks($: EngineInterface): Promise<string[] | null> {
  try {
    const ran = await $.tool.call({ tool: 'TaskList' })

    if (ran.deny !== undefined || ran.isError) {
      return null
    }

    return ran.result.tasks
      .filter(task => task.status !== 'completed')
      .map(task => task.subject)
  } catch {
    return null
  }
}

async function isEnabled($: EngineInterface): Promise<boolean> {
  return (await $.store.get('isEnabled')) !== false
}

async function readLog($: EngineInterface): Promise<LogEntry[]> {
  const value = await $.store.get('log')

  return Array.isArray(value) ? (value as LogEntry[]) : []
}

/** The log is this machine's; other sessions write it too, hence the version. */
async function record(
  $: EngineInterface,
  event: LogEntry['event'],
  turnId: string,
  steps: readonly Step[],
): Promise<void> {
  try {
    const at = await $.clock.now()
    const entries = steps.map(({ label, needsConfirm }) => ({
      at,
      event,
      turnId,
      label,
      needsConfirm,
    }))

    for (let attempt = 0; attempt < 5; attempt++) {
      const held = await $.store.get('log', { isVersioned: true })
      const list = Array.isArray(held.value) ? held.value : []
      const { isSet } = await $.store.set(
        'log',
        [...list, ...entries].slice(-LOG_LIMIT),
        { ifVersion: held.version },
      )

      if (isSet) {
        return
      }
    }
  } catch {
    // A lost log line is not worth a word to the person.
  }
}

async function press(
  $: EngineInterface,
  turnId: string,
  index: number,
): Promise<void> {
  // Decided inside the versioned write, so two quick presses submit once.
  let chosen: Step | undefined

  await update($, offer, held => {
    chosen = undefined
    const step = held?.turnId === turnId ? held.steps[index] : undefined

    if (!held || !step) {
      return held
    }

    if (step.needsConfirm && held.armed !== index) {
      return { ...held, armed: index }
    }

    chosen = step

    return null
  })

  if (!chosen) {
    return
  }

  const { label, prompt } = chosen
  // Not awaited: it resolves only when the new turn starts.
  $.prompt
    .submit({ text: prompt, consent: `Pressed the button "${label}"` })
    .catch(() => {})
  await record($, 'clicked', turnId, [chosen])
}

/** What the mod knows of the conversation; a reload starts it over. */
const live = {
  /** Raised by whatever makes an answer on its way worthless. */
  generation: 0,
  pending: undefined as AbortController | undefined,
  turn: newTurn(),
  gitBefore: Promise.resolve<GitStatus | null>(null),
  lastTest: null as TestRun | null,
  todos: [] as string[],
}

/** Drops the buttons shown and any answer still on its way. */
async function invalidate($: EngineInterface): Promise<void> {
  live.generation += 1
  live.pending?.abort()
  live.pending = undefined
  await update($, offer, () => null)
}

async function generate(
  $: EngineInterface,
  end: { turnId: string; answer: string; isAborted: boolean; reason: string },
  mine: number,
): Promise<void> {
  const isStale = () => mine !== live.generation

  if (isStale() || !(await isEnabled($))) {
    return
  }

  // Nothing to draw on (`claude -p`): do not pay for a request.
  if ((await $.session.surfaces()).length === 0) {
    return
  }

  const [before, git] = await Promise.all([live.gitBefore, gitStatus($)])

  if (isStale() || !shouldGenerate(end, live.turn, hasNewFiles(before, git))) {
    return
  }

  const tasks = (await openTasks($)) ?? []

  if (isStale()) {
    return
  }

  const facts = collectFacts({
    git,
    test: live.lastTest,
    tasks: tasks.length > 0 ? tasks : live.todos,
    turn: live.turn,
    question: questionIn(end.answer),
  })

  // No step could be backed, so there is nothing to ask.
  if (facts.length === 0) {
    return
  }

  const controller = new AbortController()
  live.pending = controller
  const reply = await $.model.fork(
    { prompt: forkPrompt(facts) },
    { signal: controller.signal },
  )

  if (isStale() || !reply.isAnswered) {
    return
  }

  const steps = parseSteps(reply.text, facts)

  if (steps.length === 0) {
    return
  }

  const made: Offer = { turnId: end.turnId, steps, armed: null }
  // Asked again inside the write: a turn may start while it is under way.
  await update($, offer, held => (isStale() ? held : made))

  if (!isStale()) {
    await record($, 'shown', end.turnId, steps)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: NAME,
      description: 'Next-step buttons above the prompt: on, off, or status',
      argumentHint: '[on|off]',
      immediate: true,
    })

    return next(e)
  })

  // `/clear` and a resume change the conversation the evidence came from.
  on('classic.SessionStart', async ($, e, next) => {
    if (e.source === 'clear' || e.source === 'resume') {
      live.turn = newTurn()
      live.lastTest = null
      live.todos = []
      await invalidate($)
    }

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      live.turn = newTurn()
      live.gitBefore = gitStatus($)
      await invalidate($)
    }

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)

    // The main agent's own calls: not a subagent's, nor another mod's.
    if (e.agentId !== undefined || next.origin.plugin !== 'engine') {
      return ran
    }

    // Declined by the person or a rule: nothing ran, nothing broke.
    if (ran.deny !== undefined) {
      return ran
    }

    const isError = ran.isError === true
    const output = ran.text ?? ''

    if (e.tool === 'Bash' && isTestCommand(e.command)) {
      live.turn.ranTests = true
      live.lastTest = parseTestRun(e.command, output, isError)

      return ran
    }

    const input = e as unknown as Record<string, unknown>
    const target = input.command ?? input.file_path ?? input.notebook_path
    const call = `${e.tool} ${typeof target === 'string' ? target : ''}`.trim()

    if (isError) {
      const reason = output.trim().split('\n').at(-1) ?? ''
      live.turn.hitError = true
      live.turn.openErrors.set(call, `${oneLine(call, 80)}: ${oneLine(reason, 110)}`)

      return ran
    }

    live.turn.openErrors.delete(call)

    if (e.tool === 'AskUserQuestion') {
      live.turn.askedWithTool = true
    } else if (e.tool === 'TodoWrite') {
      live.todos = e.todos
        .filter(todo => todo.status !== 'completed')
        .map(todo => todo.content)
    } else if (EDIT_TOOLS.includes(e.tool)) {
      live.turn.edited.push(typeof target === 'string' ? target : e.tool)

      if (live.lastTest) {
        live.lastTest = { ...live.lastTest, isStale: true }
      }
    }

    return ran
  })

  on('turn.complete', async ($, e, next) => {
    if (isMainTurnEnd(e)) {
      const { turnId, answer, isAborted, reason } = e
      const mine = live.generation
      // On a timer, so the turn's end never waits for the model.
      $.clock.after(0, () =>
        generate($, { turnId, answer, isAborted, reason }, mine).catch(
          () => {},
        ),
      )
    }

    return next(e)
  })

  on('command.run', { command: NAME }, async ($, e) => {
    const word = e.args.trim().toLowerCase()

    if (word === 'on' || word === 'off') {
      await $.store.set('isEnabled', word === 'on')

      if (word === 'off') {
        await invalidate($)
      }

      return { text: `Next steps: ${word}.`, isTextDisplayOnly: true }
    }

    if (word !== '') {
      return { text: 'Usage: /next-steps [on|off]', isTextDisplayOnly: true }
    }

    const log = await readLog($)
    const count = (event: LogEntry['event']) =>
      log.filter(entry => entry.event === event).length
    const state = (await isEnabled($)) ? 'on' : 'off'

    return {
      text: `Next steps: ${state}. Shown ${count('shown')}, clicked ${count('clicked')} (last ${LOG_LIMIT} events).`,
      isTextDisplayOnly: true,
    }
  })

  // This is the mod's own row. Other mods' rows are theirs: AbovePromptList,
  // which could hide them, is left alone.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const held = await read($, offer)
    const isQuiet =
      held === null ||
      e.props.hasSurvey ||
      e.props.isWorking ||
      e.props.view.agentId !== undefined

    if (isQuiet) {
      return next(e)
    }

    const { Box, Button, Text } = $.ui.resolve(e)
    const armed = held.armed === null ? undefined : held.steps[held.armed]

    return (
      <Box flexDirection="column">
        <Box flexWrap="wrap" columnGap={3}>
          {held.steps.map((step, i) => (
            <Button
              key={`step-${i + 1}`}
              hotkey={String(i + 1)}
              plain
              label={step === armed ? `Confirm: ${step.label}` : step.label}
              onPress={() => press($, held.turnId, i)}
            />
          ))}
        </Box>
        {armed && (
          <Text dimColor>Press again to send: {armed.prompt}</Text>
        )}
      </Box>
    )
  })
}
