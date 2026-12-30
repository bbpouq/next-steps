import { describe, expect, test } from 'claude-code/testing'

import {
  collectFacts,
  drawsAppButtons,
  hasNewFiles,
  isBacked,
  isTestCommand,
  modelPrompt,
  newTurn,
  parseGitStatus,
  parseSteps,
  parseTestRun,
  questionIn,
  ruleSteps,
  shouldGenerate,
} from '../hooks/logic'
import type { Turn } from '../hooks/logic'

const END = { isAborted: false, reason: 'answer', answer: 'Done.' }
const FACTS = [
  { kind: 'tests', text: 'npm test failed: Tests: 2 failed, 5 passed' },
  { kind: 'git', text: 'modified src/auth.ts' },
]
const STEP = {
  label: 'Fix 2 failing auth tests',
  prompt: 'Fix the 2 failing auth tests.',
  evidence: 'tests: npm test failed: Tests: 2 failed, 5 passed',
  risk: 'low',
}
const parse = (...items: unknown[]) => parseSteps(JSON.stringify(items), FACTS)

describe('trigger', () => {
  const did = (part: Partial<Turn>) => ({ ...newTurn(), ...part })

  test('a turn that did nothing of note asks nothing', () => {
    expect(shouldGenerate(END, newTurn())).toBe(false)
  })

  test('an edit, a test run, an error or a question each trigger', () => {
    expect(shouldGenerate(END, did({ edited: ['a.ts'] }))).toBe(true)
    expect(shouldGenerate(END, newTurn(), true)).toBe(true)
    expect(shouldGenerate(END, did({ ranTests: true }))).toBe(true)
    expect(shouldGenerate(END, did({ hitError: true }))).toBe(true)
    expect(shouldGenerate({ ...END, reason: 'error' }, newTurn())).toBe(true)
    expect(shouldGenerate(END, did({ askedWithTool: true }))).toBe(true)
    expect(shouldGenerate({ ...END, answer: 'Ship it?' }, newTurn())).toBe(true)
  })

  test('aborted turns and subagents never trigger', () => {
    const busy = did({ edited: ['a.ts'] })
    const aborted = { ...END, isAborted: true, reason: 'aborted' }
    expect(shouldGenerate(aborted, busy)).toBe(false)
    expect(shouldGenerate({ ...END, agentId: 'a1' }, busy)).toBe(false)
  })

  test('a turn the app draws answer buttons for is left to the app', () => {
    const turn = did({ edited: ['a.ts'], hasAppButtons: true })
    expect(shouldGenerate({ ...END, answer: 'Ship it?' }, turn)).toBe(false)

    const box = (actions: unknown[]) => ({ nextStep: { actions } })
    expect(drawsAppButtons(box([{ label: 'Ship' }]))).toBe(true)
    expect(drawsAppButtons(box([]))).toBe(false)
    expect(drawsAppButtons({ asks: false })).toBe(false)
    expect(drawsAppButtons(null)).toBe(false)
  })

  test('only a question the answer closes on counts', () => {
    expect(questionIn('Done.\n\nShould I also update the docs?')).toBe(
      'Should I also update the docs?',
    )
    expect(questionIn('Want A or B? Both work.')).toBe('Want A or B?')
    expect(questionIn('要我继续吗？')).toBe('要我继续吗？')
    expect(questionIn('Why did it fail? A typo.\n\nFixed now.')).toBeNull()
    expect(questionIn('Use this:\n```\na ? b : c?\n```')).toBeNull()
  })

  test('test commands are told from look-alikes', () => {
    for (const yes of [
      'npm test',
      'cd app && CI=1 npm run test:unit -- auth',
      'npx vitest run',
      'python -m pytest -q | tail -5',
      './gradlew :app:test',
      'go test ./...',
      'node --test',
      'yarn test',
    ]) {
      expect(isTestCommand(yes), yes).toBe(true)
    }
    for (const no of [
      'cat test.log',
      'git commit -m "npm test"',
      'npm install jest',
      'test -f package.json',
      'npm run build',
    ]) {
      expect(isTestCommand(no), no).toBe(false)
    }
  })
})

describe('evidence', () => {
  test('test output is read as passed, failed or unclear', () => {
    const jest = 'Test Suites: 1 failed, 3 passed\nTests: 2 failed, 5 passed'
    expect(parseTestRun('npm test', jest, true)).toMatchObject({
      isFailed: true,
      summary: 'Tests: 2 failed, 5 passed',
    })
    expect(parseTestRun('pytest', '12 passed in 1s', false)?.isFailed).toBe(false)
    expect(parseTestRun('node --test', '# pass 3\n# fail 0', false)?.isFailed).toBe(false)
    expect(parseTestRun('node --test', '# pass 3\n# fail 1', false)?.isFailed).toBe(true)
    expect(parseTestRun('cargo test', 'test result: ok. 3 passed; 0 failed', false)?.isFailed).toBe(false)
    // The pipe hides the exit code, and nothing is counted.
    expect(parseTestRun('npm test | tail -1', 'bye', false)).toBeNull()
  })

  test('git status becomes facts', () => {
    const git = parseGitStatus(
      '## main...origin/main [ahead 2]\n M src/a.ts\n?? new.ts\n',
    )
    expect(git.branch).toBe('branch main vs origin/main is ahead 2')
    expect(git.files).toEqual(['modified src/a.ts', 'untracked new.ts'])
    expect(hasNewFiles({ ...git, files: ['untracked new.ts'] }, git)).toBe(true)
    expect(hasNewFiles(git, git)).toBe(false)
    expect(hasNewFiles(null, git)).toBe(false)
  })

  test('a result older than the last edit says so', () => {
    const run = parseTestRun('npm test', '3 passed', false)!
    const [fact] = collectFacts({
      git: null,
      test: { ...run, isStale: true },
      tasks: [],
      turn: newTurn(),
      question: null,
    })
    expect(fact?.text).toBe('npm test passed (before later edits): 3 passed')
  })
})

describe('filtering', () => {
  test('a backed step is kept', () => {
    expect(parse(STEP)).toHaveLength(1)
    expect(parse(STEP)[0]?.needsConfirm).toBe(false)
  })

  test('no evidence, vague or invented evidence: dropped', () => {
    for (const evidence of [
      undefined,
      '',
      'the tests',
      'git',
      'modified src/other.ts',
    ]) {
      expect(parse({ ...STEP, evidence }), String(evidence)).toEqual([])
    }
  })

  test('evidence may differ in case, spacing and quotes, or add words', () => {
    expect(isBacked('git: `Modified  src/auth.ts` in this turn', FACTS)).toBe(true)
  })

  test('a very short fact must be quoted with its kind', () => {
    const facts = [{ kind: 'unfinished task', text: 'docs' }]
    expect(isBacked('update the docs', facts)).toBe(false)
    expect(isBacked('unfinished task: docs', facts)).toBe(true)
  })

  test('labels must be under 40 characters', () => {
    expect(parse({ ...STEP, label: 'x'.repeat(39) })).toHaveLength(1)
    expect(parse({ ...STEP, label: 'x'.repeat(40) })).toEqual([])
    expect(parse({ ...STEP, label: ' ' })).toEqual([])
  })

  test('at most three, without repeats', () => {
    const labels = ['a1', 'a1', 'b2', 'c3', 'd4']
    const kept = parse(...labels.map(label => ({ ...STEP, label })))
    expect(kept.map(s => s.label)).toEqual(['a1', 'b2', 'c3'])
  })

  test('zero items, prose and broken JSON are no steps', () => {
    for (const reply of ['[]', '', 'Nothing to do.', '[{"label":', '{"a":[1]}', '[null, 3]']) {
      expect(parseSteps(reply, FACTS), reply).toEqual([])
    }
    expect(parseSteps('```json\n' + JSON.stringify([STEP]) + '\n```', FACTS)).toHaveLength(1)
  })

  test('the model cannot call a risky step low', () => {
    const risky = (label: string, prompt = 'Do it.', risk: unknown = 'low') =>
      parse({ ...STEP, label, prompt, risk })[0]?.needsConfirm
    for (const label of [
      'Commit auth fix',
      'Push 2 commits',
      'Deploy to staging',
      'Delete old fixtures',
      'Deleting old fixtures',
      '提交并推送修改',
    ]) {
      expect(risky(label), label).toBe(true)
    }
    expect(risky('Finish auth fix', 'Fix it, then git push.')).toBe(true)
    expect(risky('Finish auth fix', 'Fix it.', 'high')).toBe(true)
    expect(risky('Finish auth fix', 'Fix it.', null)).toBe(true)
    expect(risky('Finish auth fix', 'Fix it.')).toBe(false)
  })
})

describe('risk wording', () => {
  const asks = (prompt: string) =>
    parse({ ...STEP, label: 'Next', prompt })[0]?.needsConfirm

  test('being told not to is no risk', () => {
    for (const prompt of [
      'Draft the README. Do not push.',
      "Prepare the files, but don't commit or push yet.",
      'Show the plan without committing, pushing, or deploying.',
      'Draft it, no push.',
      "Run the tests; don't force-push.",
      '写好草稿，不要提交或推送。',
    ]) {
      expect(asks(prompt), prompt).toBe(false)
    }
  })

  test('a real one beside or behind a "not" still asks', () => {
    for (const prompt of [
      "Don't commit, push.",
      'Do not push. Deploy to staging.',
      'Do not deploy until the tests pass.',
      "Don't commit without pushing.",
      "Don't forget to push.",
      "Don't just commit, push it too.",
      'Commit it, but do not push.',
      'Without asking, delete the branch.',
      'No. Push it.',
      'Why not push it now?',
      '不要提交，直到测试通过再推送',
      '不要推送，直接部署',
    ]) {
      expect(asks(prompt), prompt).toBe(true)
    }
  })
})

describe('rules', () => {
  const git = (head: string, ...files: string[]) =>
    parseGitStatus([`## main...origin/main${head}`, ...files].join('\n'))
  const run = (output: string, isError: boolean, isStale = false) => ({
    ...parseTestRun('npm test', output, isError)!,
    isStale,
  })
  const tested = { ...newTurn(), ranTests: true }
  const clean = git('')

  test('failing tests are named and counted', () => {
    const steps = ruleSteps({
      before: clean,
      git: clean,
      test: run('FAIL src/auth.test.ts\nTests: 2 failed, 5 passed', true),
      turn: tested,
    })
    expect(steps.map(s => s.label)).toEqual(['Fix 2 failing tests'])
    expect(steps[0]?.prompt).toContain('src/auth.test.ts')
    expect(steps[0]).toMatchObject({ needsConfirm: false, source: 'rule' })
  })

  test('an uncounted failure is still offered', () => {
    const test = run('boom', true)
    const steps = ruleSteps({ before: null, git: null, test, turn: tested })
    expect(steps.map(s => s.label)).toEqual(['Fix the failing tests'])
  })

  test('edits after the run ask for a new one, not a fix or a commit', () => {
    const steps = ruleSteps({
      before: clean,
      git: git('', ' M a.ts'),
      test: run('Tests: 2 failed, 5 passed', true, true),
      turn: { ...tested, edited: ['a.ts'] },
    })
    expect(steps.map(s => s.label)).toEqual(['Re-run npm test'])
  })

  test('green tests over new edits offer a commit, to confirm', () => {
    const from = {
      before: clean,
      git: git('', ' M a.ts'),
      test: run('5 passed', false),
      turn: { ...tested, edited: ['a.ts'] },
    }
    const [step] = ruleSteps(from)
    expect(step?.label).toBe('Commit 1 changed file')
    expect(step?.needsConfirm).toBe(true)
    // Files that were already changed before a turn that only ran tests.
    expect(ruleSteps({ ...from, before: from.git, turn: tested })).toEqual([])
  })

  test('a push is offered by the turn that committed, and only then', () => {
    const from = { before: clean, git: git(' [ahead 2]'), test: null, turn: newTurn() }
    expect(ruleSteps(from)[0]).toMatchObject({
      label: 'Push 2 commits',
      needsConfirm: true,
    })
    expect(ruleSteps({ ...from, before: from.git })).toEqual([])
    expect(ruleSteps({ ...from, before: null })).toEqual([])
    expect(ruleSteps({ ...from, git: git(' [ahead 2, behind 1]') })).toEqual([])
  })
})

test('the model gets a bounded excerpt, not the conversation', () => {
  const prompt = modelPrompt({
    facts: FACTS,
    request: 'r'.repeat(9000),
    answer: 'a'.repeat(90000) + ' Shall I?',
  })
  expect(prompt.length).toBeLessThan(5000)
  expect(prompt).toContain('Shall I?')
  expect(prompt).toContain('modified src/auth.ts')
})
