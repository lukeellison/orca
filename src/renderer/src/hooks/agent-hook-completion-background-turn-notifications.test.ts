import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, appendFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeHelperKillPoller } from '../../../shared/agent-hook-listener/providers/claude-helper-kill-poller'
import {
  clearPaneCacheState,
  createHookListenerState,
  seedLegacyAgentStatusForTests
} from '../../../shared/agent-hook-listener/listener-state'
import { cacheRelayLegacyAgentStatus } from '../../../shared/agent-status-legacy-relay-cache'
import { ClaudeOwedNotificationExpiryTimers } from '../../../shared/claude-owed-notification-expiry-timers'
import type { AgentHookEventPayload } from '../../../shared/agent-hook-listener/listener-event'
import { createTestStore, makeTab } from '../store/slices/store-test-helpers'
import { buildRunningAgentChildRowModels } from '../../../shared/running-agent-child-rows'
import { worktreeAgentChildRows } from '../../../../mobile/src/worktree/worktree-agent-child-rows'
import type { ParsedAgentStatusPayload } from '../../../shared/agent-status-types'
import { normalizeHookPayload } from '../../../shared/agent-hook-listener'
import { makePaneKey } from '../../../shared/stable-pane-id'

const dispatchTerminalNotification = vi.fn()
const dispatchAgentHookTerminalLifecycle = vi.fn()

const HOOK_DONE_QUIET_MS = 1_500
const LEAF_ID = '11111111-1111-4111-8111-111111111111'
const PANE_KEY = makePaneKey('tab-1', LEAF_ID)
const WORKTREE_ID = 'wt-1'

type MockStoreState = {
  settings: {
    experimentalTerminalAttention?: boolean
    notifications: {
      enabled: boolean
      agentTaskComplete: boolean
      agentTaskCompleteWaitForBackgroundWork?: boolean
    }
  }
  ptyIdsByTabId: Record<string, string[]>
  suppressedPtyExitIds: Record<string, boolean>
  tabsByWorktree: Record<string, { id: string; ptyId?: string | null }[]>
  terminalLayoutsByTabId: Record<string, unknown>
  agentLaunchConfigByPaneKey: Record<string, unknown>
  agentStatusByPaneKey: Record<string, unknown>
  getAgentLaunchConfigForStatusEntry: () => undefined
}

let mockStoreState: MockStoreState
let actualStore: ReturnType<typeof createTestStore> | undefined

vi.mock('@/store', () => ({
  useAppStore: {
    getState: () =>
      actualStore
        ? { ...actualStore.getState(), settings: mockStoreState.settings }
        : mockStoreState
  }
}))

vi.mock('@/components/terminal-pane/use-notification-dispatch', () => ({
  dispatchTerminalNotification
}))

vi.mock('@/components/terminal-pane/agent-hook-terminal-lifecycle', () => ({
  dispatchAgentHookTerminalLifecycle
}))

type HookRow = ParsedAgentStatusPayload & { stateStartedAt: number }

function pinStateStartedAt(
  previous: HookRow | undefined,
  payload: ParsedAgentStatusPayload,
  now: number
): HookRow {
  return {
    ...payload,
    stateStartedAt: previous && previous.state === payload.state ? previous.stateStartedAt : now
  }
}

describe('Claude background-turn completion notifications', () => {
  beforeEach(() => {
    actualStore = undefined
    vi.resetModules()
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    dispatchTerminalNotification.mockClear()
    dispatchAgentHookTerminalLifecycle.mockClear()
    mockStoreState = {
      settings: {
        experimentalTerminalAttention: false,
        notifications: {
          enabled: true,
          agentTaskComplete: true
        }
      },
      ptyIdsByTabId: {
        'tab-1': ['pty-1']
      },
      suppressedPtyExitIds: {},
      tabsByWorktree: {
        [WORKTREE_ID]: [{ id: 'tab-1', ptyId: 'pty-1' }]
      },
      terminalLayoutsByTabId: {},
      agentLaunchConfigByPaneKey: {},
      agentStatusByPaneKey: {},
      getAgentLaunchConfigForStatusEntry: () => undefined
    }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  type PlayEvent = {
    at: number
    payload?: Record<string, unknown>
    /** A terminal title the PTY lane sees on this pane. */
    title?: string
    /** Renderer reload: fresh modules, then the host replays its last row. */
    reloadAndReplay?: true
    /** No hook arrives until `at`; only the host's own timers may restate the row. */
    quietUntil?: true
  }

  async function play(events: PlayEvent[]): Promise<{
    banners: { at: number; body: string | undefined; stateStartedAt: number | undefined }[]
    rows: HookRow[]
  }> {
    let { observeAgentHookCompletionForNotification } =
      await import('./agent-hook-completion-notifications')
    const listener = createHookListenerState()
    const rows: HookRow[] = []
    let previous: HookRow | undefined
    let ptyLane: { observeTitle: (title: string) => void } | undefined
    const banners: {
      at: number
      body: string | undefined
      stateStartedAt: number | undefined
    }[] = []

    dispatchTerminalNotification.mockImplementation((_worktreeId, event) => {
      banners.push({
        at: Date.now(),
        body: event.agentStatusSnapshot?.lastAssistantMessage,
        stateStartedAt: event.agentStatusSnapshot?.stateStartedAt
      })
    })

    const hostTimers = new ClaudeOwedNotificationExpiryTimers(listener)
    const deliver = (event: AgentHookEventPayload, at: number) => {
      cacheRelayLegacyAgentStatus(listener, event, 16, (key) => clearPaneCacheState(listener, key))
      const row = pinStateStartedAt(previous, event.payload, at)
      previous = row
      rows.push(row)
      mockStoreState.agentStatusByPaneKey[PANE_KEY] = { ...row, updatedAt: at }
      observeAgentHookCompletionForNotification({
        paneKey: PANE_KEY,
        worktreeId: WORKTREE_ID,
        payload: row
      })
      hostTimers.arm(PANE_KEY, function publish(restated) {
        deliver(restated, Date.now())
        hostTimers.arm(PANE_KEY, publish)
      })
    }

    for (const event of events) {
      if (event.quietUntil) {
        vi.advanceTimersByTime(event.at - Date.now())
        continue
      }
      vi.setSystemTime(event.at)
      if (event.reloadAndReplay && previous) {
        vi.resetModules()
        ;({ observeAgentHookCompletionForNotification } =
          await import('./agent-hook-completion-notifications'))
        observeAgentHookCompletionForNotification({
          paneKey: PANE_KEY,
          worktreeId: WORKTREE_ID,
          payload: previous,
          seedOnly: true
        })
        continue
      }
      if (event.title !== undefined) {
        ptyLane ??= await createPtyLane()
        ptyLane.observeTitle(event.title)
        continue
      }
      const normalized = normalizeHookPayload(
        listener,
        'claude',
        { paneKey: PANE_KEY, payload: event.payload ?? {} },
        'production'
      )
      if (!normalized) {
        continue
      }
      deliver(normalized, event.at)
      vi.advanceTimersByTime(HOOK_DONE_QUIET_MS)
    }
    hostTimers.clearAll()

    return { banners, rows }
  }

  // The pane's PTY lane: same pane identity store, title authority from the real hook-lane check.
  async function createPtyLane() {
    const { createAgentCompletionCoordinator } =
      await import('@/components/terminal-pane/agent-completion-coordinator')
    const { hookLaneTitleTurnEndEvidence } = await import('./agent-hook-turn-end-ownership')
    return createAgentCompletionCoordinator({
      paneKey: PANE_KEY,
      statusLane: 'pty',
      getPtyId: () => 'pty-1',
      inspectProcess: async () => ({ foregroundProcess: 'claude', hasChildProcesses: true }),
      dispatchCompletion: vi.fn(),
      isLive: () => true,
      titleTurnEndEvidence: (title, foregroundAgent) =>
        hookLaneTitleTurnEndEvidence(PANE_KEY, 'pty-1', title, foregroundAgent)
    })
  }

  it('announces a subagent turn at Stop with that turn’s text, not when the child later drains', async () => {
    const { banners, rows } = await play([
      {
        at: 1_700_000_000_000,
        payload: { hook_event_name: 'UserPromptSubmit', prompt: 'review the PR' }
      },
      {
        at: 1_700_000_001_000,
        payload: {
          hook_event_name: 'SubagentStart',
          agent_id: 'a1',
          agent_type: 'general-purpose'
        }
      },
      {
        at: 1_700_000_006_000,
        payload: {
          hook_event_name: 'Stop',
          last_assistant_message: 'Which cells need hand-verification?',
          background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }]
        }
      },
      {
        at: 1_700_000_055_000,
        payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' }
      }
    ])

    const stop = rows.find((row) => row.lastAssistantMessage?.includes('hand-verification'))
    expect(stop?.state).toBe('working')
    expect(stop?.turnCompletedAt).toBe(1_700_000_006_000)
    expect(banners).toHaveLength(1)
    expect(banners[0]?.at).toBe(1_700_000_006_000)
    expect(banners[0]?.body).toBe('Which cells need hand-verification?')
    expect(banners[0]?.stateStartedAt).toBe(1_700_000_006_000)
  })

  it('notifies each background-shell turn with a distinct notification identity', async () => {
    const { banners } = await play([
      {
        at: 1_700_000_000_000,
        payload: { hook_event_name: 'UserPromptSubmit', prompt: 'start the server' }
      },
      {
        at: 1_700_000_001_000,
        payload: {
          hook_event_name: 'Stop',
          last_assistant_message: 'Dev server is up.',
          background_tasks: [{ id: 'shell-1', type: 'shell', status: 'running' }]
        }
      },
      {
        at: 1_700_000_010_000,
        payload: { hook_event_name: 'UserPromptSubmit', prompt: 'add a route' }
      },
      {
        at: 1_700_000_011_000,
        payload: {
          hook_event_name: 'Stop',
          last_assistant_message: 'Route added.',
          background_tasks: [{ id: 'shell-1', type: 'shell', status: 'running' }]
        }
      }
    ])

    expect(banners).toHaveLength(2)
    expect(banners[0]).toMatchObject({
      at: 1_700_000_001_000,
      body: 'Dev server is up.',
      stateStartedAt: 1_700_000_001_000
    })
    expect(banners[1]).toMatchObject({
      at: 1_700_000_011_000,
      body: 'Route added.',
      stateStartedAt: 1_700_000_011_000
    })
    expect(banners[0]?.stateStartedAt).not.toBe(banners[1]?.stateStartedAt)
  })

  it('applies the provider retirement to visible rows and quit capture without announcing the parent twice', async () => {
    const { observeAgentHookCompletionForNotification } =
      await import('./agent-hook-completion-notifications')
    actualStore = createTestStore()
    const store = actualStore
    store.setState({
      tabsByWorktree: {
        [WORKTREE_ID]: [makeTab({ id: 'tab-1', worktreeId: WORKTREE_ID, ptyId: 'pty-1' })]
      },
      ptyIdsByTabId: { 'tab-1': ['pty-1'] },
      terminalLayoutsByTabId: {
        'tab-1': {
          root: { type: 'leaf', leafId: LEAF_ID },
          activeLeafId: LEAF_ID,
          expandedLeafId: null
        }
      }
    })
    const dir = await mkdtemp(join(tmpdir(), 'helper-consumers-'))
    const path = join(dir, 'session.jsonl')
    await mkdir(join(dir, 'session', 'subagents'), { recursive: true })
    const child = await readFile(
      new URL(
        '../../../shared/__fixtures__/claude-helper-kill-2.1.310-child.jsonl',
        import.meta.url
      ),
      'utf8'
    )
    const kill = { type: 'system', subtype: 'agents_killed', timestamp: '2026-10-29T11:38:18.695Z' }
    vi.setSystemTime(Date.parse(kill.timestamp) - 1_000)
    await writeFile(path, '')
    await writeFile(join(dir, 'session', 'subagents', 'agent-a123.jsonl'), child)
    const state = createHookListenerState()
    let current: AgentHookEventPayload | undefined
    const apply = (event: AgentHookEventPayload) => {
      current = event
      seedLegacyAgentStatusForTests(state, event)
      store.getState().setAgentStatus(
        PANE_KEY,
        event.payload,
        'Claude',
        {
          updatedAt: Date.now(),
          stateStartedAt: Date.now(),
          turnEndedAt: event.turnEndedAt,
          turnEndDisposition: event.turnEndDisposition
        },
        { tabId: 'tab-1', worktreeId: WORKTREE_ID },
        { providerSession: event.providerSession }
      )
      observeAgentHookCompletionForNotification({
        paneKey: PANE_KEY,
        worktreeId: WORKTREE_ID,
        payload: { ...event.payload, stateStartedAt: Date.now() }
      })
    }
    const poller = new ClaudeHelperKillPoller(state, {
      current: () => current,
      publish: apply,
      listening: () => true
    })
    try {
      for (const payload of [
        { hook_event_name: 'UserPromptSubmit', prompt: 'work' },
        { hook_event_name: 'SubagentStart', agent_id: 'a123' },
        {
          hook_event_name: 'Stop',
          last_assistant_message: 'READY',
          background_tasks: [{ id: 'a123', type: 'subagent', status: 'running' }]
        }
      ]) {
        const event = normalizeHookPayload(
          state,
          'claude',
          {
            paneKey: PANE_KEY,
            payload: { session_id: 'session', transcript_path: path, ...payload }
          },
          'production'
        )
        if (!event) {
          throw new Error('hook declined')
        }
        apply(event)
      }
      const before = store.getState().agentStatusByPaneKey[PANE_KEY]!
      const beforeEvent = current!
      expect(beforeEvent.payload.turnCompletedAt).toBe(Date.parse(kill.timestamp) - 1_000)
      expect(before.turnEndedAt).toBeUndefined()
      expect(before.turnEndDisposition).toBeUndefined()
      expect(before.subagents?.[0]?.id).toBe('a123')
      poller.schedule(current!)
      vi.advanceTimersByTime(HOOK_DONE_QUIET_MS)
      await poller.poll(PANE_KEY)
      expect(dispatchTerminalNotification).toHaveBeenCalledTimes(1)
      await appendFile(path, `${JSON.stringify(kill)}\n`)
      await poller.poll(PANE_KEY)
      vi.advanceTimersByTime(HOOK_DONE_QUIET_MS)
      const after = store.getState().agentStatusByPaneKey[PANE_KEY]!
      expect(after.state).toBe('done')
      expect(after.subagents ?? []).toEqual([])
      expect(after.mainAgent).toEqual(before.mainAgent)
      expect(current?.hookEventName).toBe('SubagentStop')
      expect(current?.toolAgentId).toBe('a123')
      expect(current?.payload.turnCompletedAt).toBe(beforeEvent.payload.turnCompletedAt)
      expect(after.turnEndedAt).toBeUndefined()
      expect(after.turnEndDisposition).toBeUndefined()
      expect(dispatchTerminalNotification).toHaveBeenCalledTimes(1)
      expect(
        buildRunningAgentChildRowModels(after, {
          parentEvidenceFresh: true,
          transportObservation: 'live',
          parentObservedAt: after.updatedAt,
          hostClockOffsetMs: 0
        })
      ).toEqual([])
      expect(
        worktreeAgentChildRows(
          {
            paneKey: PANE_KEY,
            parentPaneKey: null,
            state: after.state,
            agentType: 'claude',
            prompt: after.prompt,
            taskTitle: null,
            displayName: null,
            lastAssistantMessage: after.lastAssistantMessage ?? null,
            toolName: null,
            toolInput: null,
            interrupted: false,
            stateStartedAt: after.stateStartedAt,
            updatedAt: after.updatedAt,
            subagents: after.subagents,
            subagentObservation: 'live'
          },
          true
        )
      ).toEqual([])
      store.getState().captureAllSleepingAgentSessions('quit')
      expect(store.getState().sleepingAgentSessionsByPaneKey[PANE_KEY]).toMatchObject({
        origin: 'live',
        providerSession: { id: 'session', transcriptPath: path }
      })
    } finally {
      poller.clearAll()
      await rm(dir, { recursive: true, force: true })
      actualStore = undefined
    }
  })

  describe('when waiting for background work', () => {
    beforeEach(() => {
      mockStoreState.settings.notifications.agentTaskCompleteWaitForBackgroundWork = true
    })

    it('stays silent for turns a subagent holds open and announces once when it drains', async () => {
      const { banners, rows } = await play([
        {
          at: 1_700_000_000_000,
          payload: { hook_event_name: 'UserPromptSubmit', prompt: 'review the PR' }
        },
        {
          at: 1_700_000_001_000,
          payload: {
            hook_event_name: 'SubagentStart',
            agent_id: 'a1',
            agent_type: 'general-purpose'
          }
        },
        {
          at: 1_700_000_006_000,
          payload: {
            hook_event_name: 'Stop',
            last_assistant_message: 'Reviewer started.',
            background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }]
          }
        },
        {
          at: 1_700_000_010_000,
          payload: { hook_event_name: 'UserPromptSubmit', prompt: 'any news?' }
        },
        {
          at: 1_700_000_011_000,
          payload: {
            hook_event_name: 'Stop',
            last_assistant_message: 'Still reviewing.',
            background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }]
          }
        },
        {
          at: 1_700_000_055_000,
          payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' }
        }
      ])

      expect(
        rows.filter((row) => row.turnCompletedAt !== undefined && row.state === 'working')
      ).toHaveLength(2)
      expect(rows.at(-1)).toMatchObject({ state: 'done', turnCompletedAt: 1_700_000_011_000 })
      expect(banners).toHaveLength(1)
      expect(banners[0]?.at).toBeGreaterThanOrEqual(1_700_000_055_000)
      expect(banners[0]?.body).toBe('Still reviewing.')
    })

    const subagentHeldOpenThenDrains = (middle: PlayEvent[]): PlayEvent[] => [
      {
        at: 1_700_000_000_000,
        payload: { hook_event_name: 'UserPromptSubmit', prompt: 'review the PR' }
      },
      {
        at: 1_700_000_001_000,
        payload: { hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'general-purpose' }
      },
      {
        at: 1_700_000_006_000,
        payload: {
          hook_event_name: 'Stop',
          last_assistant_message: 'Reviewer started.',
          background_tasks: [{ id: 'a1', type: 'subagent', status: 'running' }]
        }
      },
      ...middle,
      {
        at: 1_700_000_055_000,
        payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' }
      }
    ]

    it('announces the drain once even when the idle title arrived at the held-open Stop', async () => {
      const { banners } = await play(
        subagentHeldOpenThenDrains([
          { at: 1_700_000_006_100, title: '⠂ Claude Code' },
          { at: 1_700_000_006_200, title: '✳ Claude Code' },
          { at: 1_700_000_010_000, title: '✳ Claude Code' }
        ])
      )

      expect(banners).toHaveLength(1)
      expect(banners[0]?.at).toBeGreaterThanOrEqual(1_700_000_055_000)
    })

    it('announces the drain once after a reload replays the held-open row', async () => {
      const { banners } = await play(
        subagentHeldOpenThenDrains([{ at: 1_700_000_020_000, reloadAndReplay: true }])
      )

      expect(banners).toHaveLength(1)
      expect(banners[0]?.at).toBeGreaterThanOrEqual(1_700_000_055_000)
    })

    it('still notifies a permission prompt raised while a background shell runs', async () => {
      const { banners, rows } = await play([
        {
          at: 1_700_000_000_000,
          payload: { hook_event_name: 'UserPromptSubmit', prompt: 'start the server' }
        },
        {
          at: 1_700_000_000_500,
          payload: {
            hook_event_name: 'PostToolUse',
            tool_name: 'Bash',
            tool_response: { backgroundTaskId: 'shell-1' }
          }
        },
        {
          at: 1_700_000_001_000,
          payload: {
            hook_event_name: 'Stop',
            last_assistant_message: 'Dev server is up.',
            background_tasks: [{ id: 'shell-1', type: 'shell', status: 'running' }]
          }
        },
        {
          at: 1_700_000_010_000,
          payload: { hook_event_name: 'UserPromptSubmit', prompt: 'restart it' }
        },
        {
          at: 1_700_000_011_000,
          payload: {
            hook_event_name: 'PermissionRequest',
            tool_name: 'Bash',
            tool_input: { command: 'pnpm dev' }
          }
        }
      ])

      expect(rows.at(-1)?.state).toBe('waiting')
      expect(banners).toHaveLength(1)
      expect(banners[0]?.at).toBe(1_700_000_011_000)
    })
  })

  describe('which background tasks hold the notification back', () => {
    const T0 = 1_700_000_000_000
    const prompt = { at: T0, payload: { hook_event_name: 'UserPromptSubmit', prompt: 'go' } }
    const stop = (at: number, backgroundTasks: Record<string, unknown>[]) => ({
      at,
      payload: {
        hook_event_name: 'Stop',
        last_assistant_message: 'Finished.',
        background_tasks: backgroundTasks
      }
    })
    const running = (id: string, type: string) => ({ id, type, status: 'running' })
    const childEvent = (at: number, agentId: string, payload: Record<string, unknown>) => ({
      at,
      payload: { agent_id: agentId, ...payload }
    })
    const bashLaunch = (id: string) => ({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_response: { stdout: '', backgroundTaskId: id }
    })

    async function bannersWhenWaiting(events: PlayEvent[], wait = true): Promise<number> {
      mockStoreState.settings.notifications.agentTaskCompleteWaitForBackgroundWork = wait
      const { banners } = await play(events)
      return banners.length
    }

    it('notifies when only an endless watcher is listed', async () => {
      expect(await bannersWhenWaiting([prompt, stop(T0 + 1_000, [running('s1', 'monitor')])])).toBe(
        1
      )
    })

    it('stays silent for a watcher beside a running subagent', async () => {
      const events = [
        prompt,
        { at: T0 + 500, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        stop(T0 + 1_000, [running('s1', 'monitor'), running('a1', 'subagent')])
      ]
      expect(await bannersWhenWaiting(events)).toBe(0)
    })

    it('notifies when only the lead’s Monitor-tool task is listed', async () => {
      const events = [
        prompt,
        {
          at: T0 + 500,
          payload: {
            hook_event_name: 'PostToolUse',
            tool_name: 'Monitor',
            tool_response: { taskId: 'b1', timeoutMs: 600_000 }
          }
        },
        stop(T0 + 1_000, [running('b1', 'shell')])
      ]
      expect(await bannersWhenWaiting(events)).toBe(1)
    })

    it('stays silent for a lead Bash shell until it ends, then notifies once', async () => {
      const held = [
        prompt,
        { at: T0 + 500, payload: bashLaunch('b2') },
        stop(T0 + 1_000, [running('b2', 'shell')])
      ]
      expect(await bannersWhenWaiting(held)).toBe(0)
      vi.resetModules()
      expect(
        await bannersWhenWaiting([
          ...held,
          {
            at: T0 + 60_000,
            payload: {
              hook_event_name: 'UserPromptSubmit',
              prompt:
                '<task-notification><task-id>b2</task-id><status>completed</status><summary>done</summary></task-notification>'
            }
          },
          stop(T0 + 61_000, [])
        ])
      ).toBe(1)
    })

    it('notifies for a shell left by a subagent that handed back', async () => {
      const events = [
        prompt,
        { at: T0 + 100, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        childEvent(T0 + 200, 'a1', bashLaunch('b3')),
        childEvent(T0 + 300, 'a1', {
          hook_event_name: 'PreToolUse',
          tool_name: 'SubagentHandback'
        }),
        { at: T0 + 400, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } },
        stop(T0 + 1_000, [running('b3', 'shell')])
      ]
      expect(await bannersWhenWaiting(events)).toBe(1)
    })

    it('stays silent while a parked subagent waits on its own shell', async () => {
      const events = [
        prompt,
        { at: T0 + 100, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        childEvent(T0 + 200, 'a1', bashLaunch('b4')),
        { at: T0 + 400, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } },
        stop(T0 + 1_000, [running('b4', 'shell')])
      ]
      expect(await bannersWhenWaiting(events)).toBe(0)
    })

    it('notifies for a subagent’s shell once that subagent has been quiet for 30 minutes', async () => {
      const events = [
        prompt,
        { at: T0 + 100, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        childEvent(T0 + 200, 'a1', bashLaunch('b5')),
        { at: T0 + 400, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } },
        stop(T0 + 31 * 60_000, [running('b5', 'shell')])
      ]
      expect(await bannersWhenWaiting(events)).toBe(1)
    })

    it('notifies when only a session cron keeps the pane working', async () => {
      const cronOnly = stop(T0 + 1_000, [])
      const events = [
        prompt,
        { ...cronOnly, payload: { ...cronOnly.payload, session_crons: [{ id: 'c1' }] } }
      ]
      mockStoreState.settings.notifications.agentTaskCompleteWaitForBackgroundWork = true
      const { banners, rows } = await play(events)
      expect(rows.at(-1)).toMatchObject({ state: 'working', turnCompletedAt: T0 + 1_000 })
      expect(rows.at(-1)?.turnHeldByPendingWork).toBeUndefined()
      expect(banners).toHaveLength(1)
    })

    it('notifies for a shell whose launch it never saw', async () => {
      expect(await bannersWhenWaiting([prompt, stop(T0 + 1_000, [running('b9', 'shell')])])).toBe(1)
    })

    it('stays silent for a running workflow', async () => {
      expect(
        await bannersWhenWaiting([prompt, stop(T0 + 1_000, [running('w1', 'workflow')])])
      ).toBe(0)
    })

    it('notifies once a parked subagent goes quiet, with no further Stop', async () => {
      const quietUntil = (at: number): PlayEvent[] => [
        prompt,
        { at: T0 + 100, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        childEvent(T0 + 200, 'a1', bashLaunch('b6')),
        { at: T0 + 400, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } },
        stop(T0 + 1_000, [running('b6', 'shell')]),
        { at, quietUntil: true }
      ]
      expect(await bannersWhenWaiting(quietUntil(T0 + 29 * 60_000))).toBe(0)
      vi.resetModules()
      expect(await bannersWhenWaiting(quietUntil(T0 + 32 * 60_000))).toBe(1)
    })

    it('notifies once a lead shell that never ends has held for 30 minutes, with no further Stop', async () => {
      const quietUntil = (at: number): PlayEvent[] => [
        prompt,
        { at: T0 + 500, payload: bashLaunch('b7') },
        stop(T0 + 1_000, [running('b7', 'shell')]),
        { at, quietUntil: true }
      ]
      expect(await bannersWhenWaiting(quietUntil(T0 + 29 * 60_000))).toBe(0)
      vi.resetModules()
      expect(await bannersWhenWaiting(quietUntil(T0 + 31 * 60_000))).toBe(1)
    })

    it('stays held through a subagent permission prompt, then announces the drain once', async () => {
      const events: PlayEvent[] = [
        prompt,
        { at: T0 + 100, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        stop(T0 + 1_000, [running('a1', 'subagent')]),
        childEvent(T0 + 10_000, 'a1', {
          hook_event_name: 'PermissionRequest',
          tool_name: 'Bash',
          tool_input: { command: 'rm x' },
          tool_use_id: 'tu1'
        }),
        childEvent(T0 + 12_000, 'a1', {
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_response: { stdout: '' },
          tool_use_id: 'tu1'
        }),
        childEvent(T0 + 30_000, 'a1', { hook_event_name: 'PreToolUse', tool_name: 'Read' }),
        { at: T0 + 55_000, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } }
      ]
      mockStoreState.settings.notifications.agentTaskCompleteWaitForBackgroundWork = true
      const { banners } = await play(events)
      // The prompt itself, then the drain.
      expect(banners).toHaveLength(2)
      expect(banners[0]?.at).toBe(T0 + 10_000)
      expect(banners[1]?.at).toBeGreaterThanOrEqual(T0 + 55_000)
    })

    it('announces once, at the lead’s wake-up end, when a parked subagent hands back after its shell ends', async () => {
      mockStoreState.settings.notifications.agentTaskCompleteWaitForBackgroundWork = true
      const { banners } = await play([
        prompt,
        { at: T0 + 100, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        childEvent(T0 + 200, 'a1', bashLaunch('b4')),
        { at: T0 + 400, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } },
        stop(T0 + 1_000, [running('b4', 'shell')]),
        childEvent(T0 + 60_000, 'a1', { hook_event_name: 'PreToolUse', tool_name: 'Read' }),
        childEvent(T0 + 61_000, 'a1', {
          hook_event_name: 'PreToolUse',
          tool_name: 'SubagentHandback'
        }),
        { at: T0 + 61_500, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } },
        {
          at: T0 + 62_000,
          payload: {
            hook_event_name: 'UserPromptSubmit',
            prompt:
              '<task-notification><task-id>a1</task-id><status>completed</status><summary>done</summary></task-notification>'
          }
        },
        stop(T0 + 63_000, [])
      ])
      expect(banners).toHaveLength(1)
      expect(banners[0]?.at).toBeGreaterThanOrEqual(T0 + 63_000)
    })

    it('still notifies after a hand-back whose wake-up never arrives', async () => {
      const events: PlayEvent[] = [
        prompt,
        { at: T0 + 100, payload: { hook_event_name: 'SubagentStart', agent_id: 'a1' } },
        childEvent(T0 + 200, 'a1', bashLaunch('b8')),
        { at: T0 + 400, payload: { hook_event_name: 'SubagentStop', agent_id: 'a1' } },
        stop(T0 + 1_000, [running('b8', 'shell')]),
        childEvent(T0 + 10_000, 'a1', {
          hook_event_name: 'PreToolUse',
          tool_name: 'SubagentHandback'
        }),
        { at: T0 + 3 * 60_000, quietUntil: true }
      ]
      expect(await bannersWhenWaiting(events)).toBe(1)
    })

    it('notifies when only a teammate is listed', async () => {
      expect(
        await bannersWhenWaiting([prompt, stop(T0 + 1_000, [running('t1', 'teammate')])])
      ).toBe(1)
    })

    it('keeps today’s behaviour with the setting off', async () => {
      const events = [
        prompt,
        { at: T0 + 500, payload: bashLaunch('b2') },
        stop(T0 + 1_000, [running('b2', 'shell')])
      ]
      expect(await bannersWhenWaiting(events, false)).toBe(1)
    })
  })
})
