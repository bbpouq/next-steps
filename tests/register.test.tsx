import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { ModelForkResult, On } from 'claude-code'

const BAND = {
  plugin: 'next-steps',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const FIX = {
  label: 'Fix 2 failing auth tests',
  prompt: 'Fix the 2 failing auth tests.',
  evidence: 'npm test failed: 2 failed, 5 passed',
  risk: 'low',
}
const PUSH = {
  label: 'Push 2 commits',
  prompt: 'Push the 2 commits to origin/main.',
  evidence: 'branch main vs origin/main is ahead 2',
  risk: 'low',
}

const answered = (steps: unknown): ModelForkResult =>
  ({ isAnswered: true, text: JSON.stringify(steps), usage: {} }) as never

/** Stands for the engine beneath the mod, and plays a session's turns. */
function engine($: Engine, on: On, store: Record<string, unknown> = {}) {
  const clock = mock.clock(on)
  mock.store(on, store)
  const seen = { forks: 0, submitted: [] as string[] }
  const world = {
    surfaces: ['terminal'] as string[],
    fork: async (): Promise<ModelForkResult> => answered([FIX, PUSH]),
  }

  on('command.register', () => ({ value: { command: 'next-steps' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.surfaces', () => ({ value: world.surfaces }) as never)
  on('process.run', () => ({
    value: {
      exitCode: 0,
      stdout: '## main...origin/main [ahead 2]\n',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('tool.call', (_, e) =>
    e.tool === 'TaskList'
      ? ({ result: { tasks: [] } } as never)
      : ({ result: {}, text: '2 failed, 5 passed', isError: true } as never),
  )
  on('model.fork', async () => {
    seen.forks += 1

    return { value: await world.fork() } as never
  })
  on('prompt.submit', (_, e) => {
    seen.submitted.push(e.text)

    return { text: e.text }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))

  const begin = (turnId: string) => $.turn.start({ turnId, text: 'go' })
  const runTests = (agentId?: string) =>
    $.tool.call({ tool: 'Bash', command: 'npm test', agentId })
  const end = async (turnId: string, more: object = {}) => {
    await $.turn.complete({
      turnId,
      answer: 'Done.',
      durationMs: 1,
      isAborted: false,
      reason: 'answer',
      ...more,
    } as never)
    await clock.advance(1)
  }

  return {
    clock,
    seen,
    world,
    begin,
    runTests,
    end,
    turn: async (turnId = 't1') => {
      await begin(turnId)
      await runTests()
      await end(turnId)
    },
    labels: async () => {
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
      const found = await ui.findAll({ type: 'Button' })
      await ui.unmount()

      return found.map(b => b.props.label)
    },
  }
}

test('buttons show with hotkeys 1 to 3, on every surface', async ($, on) => {
  const s = engine($, on)
  await s.turn()

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const buttons = await ui.findAll({ type: 'Button' })
    expect(buttons.map(b => b.props.label)).toEqual([FIX.label, PUSH.label])
    expect(buttons.map(b => b.props.hotkey)).toEqual(['1', '2'])
    await ui.unmount()
  }
})

test('no request for idle, aborted, subagent or headless turns', async ($, on) => {
  const s = engine($, on)
  await s.begin('t1')
  await s.end('t1')

  await s.begin('t2')
  await s.runTests()
  await s.end('t2', { isAborted: true, reason: 'aborted' })

  await s.begin('t3')
  await s.runTests('agent-1')
  await s.end('t3')
  await s.end('t3', { agentId: 'agent-1' })

  s.world.surfaces = []
  await s.turn('t4')

  expect(s.seen.forks).toBe(0)
  expect(await s.labels()).toEqual([])
})

test('low risk submits on the first press, once', async ($, on) => {
  const s = engine($, on)
  await s.turn()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'step-1' })

  expect(s.seen.submitted).toEqual([FIX.prompt])
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(0)
  await ui.unmount()
})

test('a push needs a second press, though the model said low', async ($, on) => {
  const s = engine($, on)
  await s.turn()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })

  await ui.press({ key: 'step-2' })
  expect(s.seen.submitted).toEqual([])
  expect((await ui.find({ key: 'step-2' }))?.props.label).toBe('Confirm: Push 2 commits')
  expect(await ui.find({ type: 'Text', text: PUSH.prompt })).toBeDefined()

  await ui.press({ key: 'step-2' })
  expect(s.seen.submitted).toEqual([PUSH.prompt])
  await ui.unmount()
})

test('a new turn clears the buttons', async ($, on) => {
  const s = engine($, on)
  await s.turn()
  expect(await s.labels()).toHaveLength(2)
  await s.begin('t2')
  expect(await s.labels()).toEqual([])
})

test('an answer that lands after the next turn began is dropped', async ($, on) => {
  const s = engine($, on)
  let land = (_: ModelForkResult) => {}
  s.world.fork = () => new Promise(resolve => (land = resolve))
  await s.turn('t1')
  expect(s.seen.forks).toBe(1)

  await s.begin('t2')
  land(answered([FIX]))
  await s.clock.settle()
  expect(await s.labels()).toEqual([])

  // Nor does it stand in for the next turn's own.
  s.world.fork = async () => answered([PUSH])
  await s.runTests()
  await s.end('t2')
  expect(await s.labels()).toEqual([PUSH.label])
})

test('turning it off drops an answer under way', async ($, on) => {
  const s = engine($, on)
  let land = (_: ModelForkResult) => {}
  s.world.fork = () => new Promise(resolve => (land = resolve))
  await s.turn()
  await command($, 'off')
  land(answered([FIX]))
  await s.clock.settle()
  expect(await s.labels()).toEqual([])
})

test('a failed, throwing or empty model call shows nothing', async ($, on) => {
  const s = engine($, on)
  const calls: (() => Promise<ModelForkResult>)[] = [
    async () => ({ isAnswered: false, reason: 'nothing-to-fork' }) as never,
    async () => Promise.reject(new Error('down')),
    async () => answered([]),
    async () => answered([{ ...FIX, evidence: 'a hunch' }]),
  ]

  for (const [i, fork] of calls.entries()) {
    s.world.fork = fork
    await s.turn(`t${i}`)
    expect(await s.labels()).toEqual([])
  }
  expect(s.seen.forks).toBe(4)
})

const command = ($: Engine, args: string) =>
  $.command.run({
    command: 'next-steps',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  } as never)

test('/next-steps off stops it, on resumes, and shown and clicked are counted', async ($, on) => {
  const s = engine($, on)
  await s.turn('t1')
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  // Arming is no click.
  await ui.press({ key: 'step-2' })
  expect((await command($, '')).text).toContain('on. Shown 2, clicked 0')
  await ui.press({ key: 'step-1' })
  await ui.unmount()
  expect((await command($, '')).text).toContain('on. Shown 2, clicked 1')

  await command($, 'off')
  await s.turn('t2')
  expect(s.seen.forks).toBe(1)
  expect((await command($, '')).text).toContain('off.')

  await command($, 'on')
  await s.turn('t3')
  expect(s.seen.forks).toBe(2)
  expect((await command($, 'maybe')).text).toContain('Usage')
})

test("other mods' rows in the band are left as they were", async ($, on) => {
  const s = engine($, on)
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)

    return <Text>theirs</Text>
  })
  await s.turn()

  const list = await $.ui.mount({
    ...BAND,
    surface: 'terminal',
    component: 'AbovePromptList',
    props: {
      ...BAND.props,
      rows: [
        { plugin: 'other', tree: { type: 'Text', props: {}, children: ['theirs'] } },
        { plugin: 'next-steps', tree: { type: 'Text', props: {}, children: ['ours'] } },
      ],
    },
  } as never)
  const drawn = JSON.stringify(await list.drawn())
  expect(drawn).toContain('theirs')
  expect(drawn).toContain('ours')
  await list.unmount()
})
