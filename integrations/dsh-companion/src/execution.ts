import type { CompanionCommand } from './protocol.js'

export interface CommandExecutionResult {
  status: 'applied' | 'rejected' | 'unavailable'
  actualActiveSessionId: string | null
  code?: string
  message?: string
}

export interface ExactSessionExecutor {
  readonly name: string
  readonly exactSessionGuard: true
  executeExact(command: CompanionCommand, signal?: AbortSignal): Promise<CommandExecutionResult>
}
