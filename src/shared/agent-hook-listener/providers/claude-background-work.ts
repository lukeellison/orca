import { classifyClaudeBackgroundTaskKind } from '../../claude-background-task-kind'
import { isTerminalClaudeBackgroundTaskStatus } from '../../claude-background-task-inventory'
import {
  CLAUDE_OWED_TASK_NOTIFICATION_LEASE_MS,
  readClaudeBackgroundTaskLaunch,
  recordClaudeBackgroundTaskLaunch,
  type ClaudeLaunchedBackgroundTasks
} from '../../claude-owed-task-notifications'
import type { HookListenerState } from '../listener-state'
import { readString } from '../tool-input-preview'

/** A sub-agent this quiet is treated as gone, and a lead shell running this long as endless (a dev server,
 * `tail -f`); either way the shell stops holding the notification. */
const CLAUDE_SHELL_HOLD_WINDOW_MS = 30 * 60_000

/** Record sub-agent shell launches, and each launching sub-agent's activity and hand-back. */
export function trackClaudeSubagentShells(
  state: HookListenerState,
  paneKey: string,
  eventName: unknown,
  agentId: string | undefined,
  hookPayload: Record<string, unknown>,
  now: number
): void {
  if (agentId === undefined) {
    return
  }
  const toolName = readString(hookPayload, 'tool_name')
  const handedBack =
    toolName === 'SubagentHandback' && (eventName === 'PreToolUse' || eventName === 'PostToolUse')
  let tasks = state.claudeLaunchedBackgroundTasksByPaneKey.get(paneKey)
  for (const task of tasks?.values() ?? []) {
    if (task.launchedByAgentId === agentId) {
      task.agentLastSeenAt = now
      if (handedBack) {
        task.agentHandedBackAt ??= now
      }
    }
  }
  const launch =
    eventName === 'PostToolUse'
      ? readClaudeBackgroundTaskLaunch(toolName, hookPayload['tool_response'])
      : null
  if (launch?.kind === 'shell') {
    tasks ??= new Map()
    state.claudeLaunchedBackgroundTasksByPaneKey.set(paneKey, tasks)
    recordClaudeBackgroundTaskLaunch(tasks, { id: launch.id, kind: 'shell' }, { now, agentId })
  }
}

/** When a listed shell stops holding: a lead shell a window after launch; a sub-agent shell a window after
 * that sub-agent was last heard from. A hand-back holds one notification lease longer, so the lead's wake-up
 * turn it triggers ends the hold and announces once; a lost wake-up still lapses. 0 once the record is gone. */
function shellHoldEndsAt(tasks: ClaudeLaunchedBackgroundTasks | undefined, id: string): number {
  const task = tasks?.get(id)
  if (!task) {
    return 0
  }
  if (task.agentHandedBackAt !== undefined) {
    return task.agentHandedBackAt + CLAUDE_OWED_TASK_NOTIFICATION_LEASE_MS
  }
  const since = task.launchedByAgentId === undefined ? task.launchedAt : task.agentLastSeenAt
  return (since ?? 0) + CLAUDE_SHELL_HOLD_WINDOW_MS
}

/** Marks a held turn whose Stop lists finite work the session waits on: a sub-agent, workflow, MCP task or
 * cloud session, a lead Bash shell, or a shell of a sub-agent still working. Watchers, teammates, unknown
 * types and shells of unknown origin are not work, so an unmarked held turn notifies. Only the notification
 * reads it; the pane stays working (and keeps its icon) either way. */
export function claudeHeldTurnWorkFields(
  state: HookListenerState,
  paneKey: string,
  hookPayload: Record<string, unknown>,
  turnCompletedAt: number | undefined
): { turnHeldByPendingWork?: true; turnHeldByShellIds?: string[] } {
  const backgroundTasks = hookPayload['background_tasks']
  if (turnCompletedAt === undefined || !Array.isArray(backgroundTasks)) {
    return {}
  }
  const tasks = state.claudeLaunchedBackgroundTasksByPaneKey.get(paneKey)
  const shellIds: string[] = []
  for (const item of backgroundTasks) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const task: Record<string, unknown> = { ...item }
    const type = typeof task.type === 'string' ? task.type.trim().toLowerCase() : ''
    if (isTerminalClaudeBackgroundTaskStatus(task.status) || type === 'teammate') {
      continue
    }
    const kind = classifyClaudeBackgroundTaskKind(type)
    if (
      kind === 'agent' ||
      kind === 'workflow' ||
      type === 'mcp task' ||
      type === 'cloud session'
    ) {
      return { turnHeldByPendingWork: true }
    }
    const id = typeof task.id === 'string' ? task.id.trim() : ''
    const launched = kind === 'command' ? tasks?.get(id) : undefined
    if (
      launched?.kind !== 'shell' ||
      launched.watcher ||
      launched.agentHandedBackAt !== undefined
    ) {
      continue
    }
    if (shellHoldEndsAt(tasks, id) > turnCompletedAt) {
      shellIds.push(id)
    }
  }
  return shellIds.length > 0 ? { turnHeldByPendingWork: true, turnHeldByShellIds: shellIds } : {}
}

/** When a turn held only by shells stops being held: once none of them holds any more. */
export function claudeHeldTurnQuietDeadline(
  state: HookListenerState,
  paneKey: string
): number | undefined {
  const lead = state.claudeLeadStateByPaneKey.get(paneKey)
  const ids = lead?.turnHeldByPendingWork ? lead.turnHeldByShellIds : undefined
  if (!ids) {
    return undefined
  }
  const tasks = state.claudeLaunchedBackgroundTasksByPaneKey.get(paneKey)
  return Math.max(0, ...ids.map((id) => shellHoldEndsAt(tasks, id)))
}

/** Drop a lapsed shell hold so the restated row notifies. */
export function releaseLapsedClaudeHeldTurn(
  state: HookListenerState,
  paneKey: string,
  now: number
): void {
  const deadline = claudeHeldTurnQuietDeadline(state, paneKey)
  const lead = state.claudeLeadStateByPaneKey.get(paneKey)
  if (deadline !== undefined && deadline <= now && lead) {
    lead.turnHeldByPendingWork = undefined
    lead.turnHeldByShellIds = undefined
  }
}
