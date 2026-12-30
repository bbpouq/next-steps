export type Step = {
  label: string
  prompt: string
  evidence: string
  /** Commit, push, deploy, delete and the like: a second press submits. */
  needsConfirm: boolean
}

export type Offer = {
  /** The turn the steps were made for. */
  turnId: string
  steps: Step[]
  /** Index of the step waiting for its second press. */
  armed: number | null
}

export type LogEntry = {
  at: number
  event: 'shown' | 'clicked'
  turnId: string
  label: string
  needsConfirm: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'next-steps': { offer: Shaped<Offer | null> }
  }
}
