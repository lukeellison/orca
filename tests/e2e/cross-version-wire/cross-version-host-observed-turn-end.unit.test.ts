import { beforeAll, describe, expect, it, vi } from 'vitest'
import { importReleaseCheckoutModule, materializeReleaseCheckout } from './release-checkout'
import { projectStructuredAgentSessionStatusSummary } from '../../../src/shared/structured-agent-session-projection'
import type { AgentJournalRenderItem } from '../../../src/shared/agent-session-journal-types'
import type { ParsedAgentStatusPayload } from '../../../src/shared/agent-status-types'
import { createAgentCompletionCoordinator } from '../../../src/renderer/src/components/terminal-pane/agent-completion-coordinator'

// Pin an older reader that validates mainAgent.outcome; new interruption/unconfirmed arms must retain its normal done fallback.
const OLD_REF = 'v1.4.214'
const SUITE_TIMEOUT_MS = 180_000
// `superseded` is also journaled: a newer request replaced the turn, recorded at the replacement.
const NEW_ARMS = ['interruption', 'unconfirmed', 'superseded'] as const

type ParsedStatus = { state: string; interrupted?: boolean; mainAgent?: Record<string, unknown> }
type OldBuild = {
  normalizeAgentStatusPayload: (payload: unknown) => ParsedStatus | null
  structuredAgentSessionAgentStatus: (summary: Record<string, unknown>) => {
    state: string
    mainAgent: { state: string; outcome?: string }
  }
  mainAgentTurnInterrupted: (record: { outcome?: string } | undefined) => boolean
  sleepingAgentSessionsByPaneKeySchema: {
    safeParse: (value: unknown) => { success: boolean; data?: Record<string, unknown> }
  }
  isAdmissibleAgentJournalRenderItem: (value: unknown) => boolean
  readAgentJournalTurnOutcome: (turn: { outcome?: string } | null | undefined) => string | null
  createHookListenerState: () => unknown
  normalizeHookPayload: (
    state: unknown,
    source: 'claude',
    body: { paneKey: string; payload: Record<string, unknown> },
    env: 'production'
  ) => { payload: ParsedAgentStatusPayload } | null
}

let old: OldBuild

beforeAll(async () => {
  const checkout = await materializeReleaseCheckout(OLD_REF)
  const [types, agentStatus, fold, sleeping, journalSchemas, turnRecord, listener, listenerState] =
    await Promise.all([
      importReleaseCheckoutModule(checkout, 'src/shared/agent-status-types.ts'),
      importReleaseCheckoutModule(checkout, 'src/shared/structured-agent-session-agent-status.ts'),
      importReleaseCheckoutModule(checkout, 'src/shared/agent-lead-status-fold.ts'),
      importReleaseCheckoutModule(checkout, 'src/shared/workspace-session-sleeping-agents.ts'),
      importReleaseCheckoutModule(checkout, 'src/shared/agent-session-journal-schemas.ts'),
      importReleaseCheckoutModule(checkout, 'src/shared/agent-session-turn-record.ts'),
      importReleaseCheckoutModule(checkout, 'src/shared/agent-hook-listener.ts'),
      importReleaseCheckoutModule(checkout, 'src/shared/agent-hook-listener/listener-state.ts')
    ])
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the pinned release exports each member read below by these names; a missing one fails the test.
  old = {
    ...types,
    ...agentStatus,
    ...fold,
    ...sleeping,
    ...journalSchemas,
    ...turnRecord,
    ...listener,
    ...listenerState
  } as unknown as OldBuild
}, SUITE_TIMEOUT_MS)

/** A settled turn row this build journals when a newer request replaces the turn. */
const SUPERSEDED_TURN = {
  kind: 'turn',
  turnId: 'turn-1',
  state: 'interrupted',
  outcome: 'superseded',
  startedAt: 1,
  completedAt: 2
} as const

/** The summary this build's host projects for a turn it settled with no provider verdict. */
function newHostSummary(
  state: 'interrupted' | 'unverifiable',
  turn: Record<string, unknown> = { kind: 'turn', turnId: 'turn-1', state }
) {
  const items: AgentJournalRenderItem[] = [
    {
      itemId: 'u1',
      sequence: 1,
      revision: 1,
      observedAt: 1,
      body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'go' }] }
    },
    {
      itemId: 't1',
      sequence: 2,
      revision: 1,
      observedAt: 2,
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a turn body built from the literal fields above, which this build's journal type admits.
      body: turn as AgentJournalRenderItem['body']
    }
  ]
  return JSON.parse(JSON.stringify(projectStructuredAgentSessionStatusSummary(items)))
}

describe('an older desktop reading a host-observed turn end', () => {
  it('receives the new arms from this host', () => {
    expect(newHostSummary('interrupted').turnOutcome).toBe('interruption')
    expect(newHostSummary('unverifiable').turnOutcome).toBe('unconfirmed')
    expect(newHostSummary('interrupted', SUPERSEDED_TURN).turnOutcome).toBe('superseded')
  })

  it('builds a structured row from the summary that reads done, never as a user stop', () => {
    for (const summary of [
      newHostSummary('interrupted'),
      newHostSummary('unverifiable'),
      newHostSummary('interrupted', SUPERSEDED_TURN)
    ]) {
      const agentStatus = old.structuredAgentSessionAgentStatus(summary)
      expect(agentStatus.state, summary.turnOutcome).toBe('done')
      expect(old.mainAgentTurnInterrupted(agentStatus.mainAgent), summary.turnOutcome).toBe(false)
    }
  })

  it('keeps a journaled superseded turn and reads its verdict as unknown', () => {
    const row = {
      itemId: 't1',
      sequence: 2,
      revision: 1,
      observedAt: 2,
      body: SUPERSEDED_TURN
    }
    expect(old.isAdmissibleAgentJournalRenderItem(row)).toBe(true)
    // Unknown is exactly what this turn carried before it was recorded: an interrupted end.
    expect(old.readAgentJournalTurnOutcome(SUPERSEDED_TURN)).toBeNull()
  })

  it('keeps a status row carrying a new arm, dropping only the verdict', () => {
    for (const outcome of NEW_ARMS) {
      const parsed = old.normalizeAgentStatusPayload({
        state: 'done',
        prompt: 'keep me',
        mainAgent: { state: 'done', outcome, stateStartedAt: 5 }
      })
      expect(parsed, outcome).toMatchObject({ state: 'done', prompt: 'keep me' })
      expect(parsed?.mainAgent, outcome).toEqual({ state: 'done', stateStartedAt: 5 })
      expect(parsed?.interrupted ?? false, outcome).toBe(false)
    }
  })

  it('keeps a sleeping agent record a newer build wrote with a new arm', () => {
    for (const outcome of NEW_ARMS) {
      const parsed = old.sleepingAgentSessionsByPaneKeySchema.safeParse({
        'tab1:pane-1': {
          paneKey: 'tab1:pane-1',
          tabId: 'tab1',
          worktreeId: 'wt',
          agent: 'codex',
          providerSession: { key: 'session_id', id: 'codex-session' },
          prompt: 'continue',
          state: 'done',
          capturedAt: 10,
          updatedAt: 9,
          mainAgent: { state: 'done', outcome, stateStartedAt: 9 },
          origin: 'live'
        }
      })
      expect(parsed.success, outcome).toBe(true)
      expect(parsed.data?.['tab1:pane-1'], outcome).toMatchObject({ prompt: 'continue' })
    }
  })
})

describe('a newer desktop waiting for background work, reading an older host', () => {
  it('still announces a held turn the older host could not mark as pending work', () => {
    const paneKey = 'tab-1:11111111-1111-4111-8111-111111111111'
    const listener = old.createHookListenerState()
    const dispatchCompletion = vi.fn()
    const coordinator = createAgentCompletionCoordinator({
      paneKey,
      getPtyId: () => 'pty-1',
      inspectProcess: vi.fn(),
      dispatchCompletion,
      waitsForBackgroundWork: () => true,
      isLive: () => true
    })
    let held: { state: string; turnCompletedAt?: number } | undefined
    for (const payload of [
      { hook_event_name: 'UserPromptSubmit', prompt: 'review the PR' },
      { hook_event_name: 'SubagentStart', agent_id: 'a1' },
      {
        hook_event_name: 'Stop',
        background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }]
      }
    ]) {
      const row = old.normalizeHookPayload(listener, 'claude', { paneKey, payload }, 'production')
      if (row) {
        held = row.payload
        coordinator.observeHookStatus({ ...row.payload, stateStartedAt: 1 })
      }
    }
    expect(held).toMatchObject({ state: 'working', turnCompletedAt: expect.any(Number) })
    expect(dispatchCompletion).toHaveBeenCalledTimes(1)
    coordinator.dispose()
  })
})
