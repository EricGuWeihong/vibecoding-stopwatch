export const DSH_COMPANION_BOOT_GLOBAL = '__VIBECODING_DSH_COMPANION__' as const
export const DSH_COMPANION_CLIENT_READY_GLOBAL = '__VIBECODING_DSH_COMPANION_CLIENT_READY__' as const

export interface DshCompanionClientBootstrap {
  readonly port: number
  /**
   * Boot ticket created by the Host for this process. It is never the Bridge
   * token. The client removes the global when it reads it, and the Host accepts
   * the ticket only while no paired renderer is connected, so a copy taken from
   * an index page served to another client cannot displace the working renderer.
   */
  readonly rendererToken: string
  readonly bootId: string
}

export interface DshCompanionGlobalInjection {
  readonly kind: 'global'
  readonly name: typeof DSH_COMPANION_BOOT_GLOBAL
  readonly value: DshCompanionClientBootstrap
}

export interface DshCompanionScriptInjection {
  readonly kind: 'script'
  readonly placement: 'head'
  readonly text: string
}

export type DshCompanionIndexInjection = DshCompanionGlobalInjection | DshCompanionScriptInjection

export function createClientBootstrapInjection(
  bootstrap: DshCompanionClientBootstrap,
): DshCompanionGlobalInjection {
  return {
    kind: 'global',
    name: DSH_COMPANION_BOOT_GLOBAL,
    value: Object.freeze({ ...bootstrap }),
  }
}

export function readClientBootstrap(
  root: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): Partial<DshCompanionClientBootstrap> {
  const value = root[DSH_COMPANION_BOOT_GLOBAL]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const record = value as Record<string, unknown>
  return {
    ...(typeof record.port === 'number' ? { port: record.port } : {}),
    ...(typeof record.rendererToken === 'string' ? { rendererToken: record.rendererToken } : {}),
    ...(typeof record.bootId === 'string' ? { bootId: record.bootId } : {}),
  }
}
