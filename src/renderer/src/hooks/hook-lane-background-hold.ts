import { hookLaneHoldsTurnForBackgroundWork } from './agent-hook-completion-notifications'
import { isPaneAgentRowWorking } from '@/components/terminal-pane/pty-connection/agent-task-complete-settings'

/** The hook lane is keeping this pane's turn end quiet for background work, and the row still works. */
export function isHookLaneTurnHeldForBackgroundWork(paneKey: string): boolean {
  return hookLaneHoldsTurnForBackgroundWork(paneKey) && isPaneAgentRowWorking(paneKey)
}
