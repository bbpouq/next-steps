import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { LogEntry, Offer, Step } from '../types'
import {
  collectFacts,
  drawsAppButtons,
  hasNewFiles,
  isMainTurnEnd,
  isTestCommand,
  modelPrompt,
  newTurn,
  oneLine,
  parseGitStatus,
  parseSteps,
  parseTestRun,
  questionIn,
  ruleSteps,
  shouldGenerate,
} from './logic'
import type { Fact, GitStatus, TestRun } from './logic'

const NAME = 'next-steps'
const LOG_LIMIT = 500
const MODEL = 'haiku'
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit']

const offer = atom({ plugin: 'next-steps', key: 'offer' } as const, null, {
  shape: 'offer-2',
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

/** The status a turn starts from; switched off, nothing is run. */
async function gitAtStart($: EngineInterface): Promise<GitStatus | null> {
  try {
    return (await isEnabled($)) ? await gitStatus($) : null
  } catch {
    return null
  }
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
    const entries = steps.map(({ label, needsConfirm, source }) => ({
      at,
      event,
      turnId,
      label,
      needsConfirm,
      source,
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
  /** What the person asked for in this turn. */
  request: '',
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

/** The small model's steps; none when the call fails or is cut. */
async function modelSteps(
  $: EngineInterface,
  facts: readonly Fact[],
  answer: string,
): Promise<Step[]> {
  const controller = new AbortController()
  live.pending = controller

  try {
    const reply = await $.model.complete(
      {
        model: MODEL,
        prompt: modelPrompt({ facts, request: live.request, answer }),
        effort: 'low',
        maxTokens: 800,
      },
      { signal: controller.signal },
    )

    return reply.isAnswered ? parseSteps(reply.text, facts) : []
  } catch {
    return []
  }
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

  const question = questionIn(end.answer)
  const rules = ruleSteps({ before, git, test: live.lastTest, turn: live.turn })
  let steps = rules

  // A rule cannot answer a question, so that is the model's; so is a turn no
  // rule covers.
  if (question !== null || rules.length === 0) {
    const tasks = (await openTasks($)) ?? []

    if (isStale()) {
      return
    }

    const facts = collectFacts({
      git,
      test: live.lastTest,
      tasks: tasks.length > 0 ? tasks : live.todos,
      turn: live.turn,
      question,
    })
    // Without facts no step could be backed: there is nothing to ask.
    const made = facts.length > 0 ? await modelSteps($, facts, end.answer) : []

    if (isStale()) {
      return
    }

    steps = made.length > 0 ? made : rules
  }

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
      argumentHint: '[on|off|status]',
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
      live.gitBefore = gitAtStart($)
      live.request = e.text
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
    } else if (e.tool === 'WrapUp') {
      live.turn.hasAppButtons = drawsAppButtons(ran.result)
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

    if (word !== '' && word !== 'status') {
      return { text: 'Usage: /next-steps [on|off|status]', isTextDisplayOnly: true }
    }

    const log = await readLog($)
    const tally = (list: readonly LogEntry[]) => {
      const count = (event: LogEntry['event']) =>
        list.filter(entry => entry.event === event).length

      return `clicked ${count('clicked')} of ${count('shown')}`
    }
    const from = (source: Step['source']) =>
      tally(log.filter(entry => entry.source === source))
    const state = (await isEnabled($)) ? 'on' : 'off'

    return {
      text: `Next steps: ${state}. Buttons ${tally(log)} (last ${LOG_LIMIT} events). By rule: ${from('rule')}. By the model: ${from('model')}.`,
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
