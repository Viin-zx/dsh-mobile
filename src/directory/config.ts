/**
 * Directory (account + relay) configuration.
 *
 * The business backend address is deliberately absent: the runtime reads it
 * from the mio-account service so the deployment keeps one authority. Nothing
 * here touches the network or the file system.
 */

/** Operator-facing directory settings; every field is optional in cordis.yml. */
export interface DirectoryConfig {
  /** Enable the account directory; defaults to true. */
  readonly enabled?: boolean
  /** Display name reported for this computer; defaults to the stored name, then the host name. */
  readonly deviceName?: string
  /** Require an explicit desktop approval before a phone joins; defaults to false. */
  readonly requireApproval?: boolean
  /** How long an approval request stays pending; defaults to 60 seconds. */
  readonly approvalTimeoutMs?: number
  /** Heartbeat period before ±20% jitter; defaults to 30 seconds. */
  readonly heartbeatIntervalMs?: number
  /** Serve plain-HTTP LAN origins; development only, defaults to false. */
  readonly allowInsecureLan?: boolean
}

/** Validated directory settings with defaults applied. */
export interface ResolvedDirectoryConfig {
  readonly enabled: true
  readonly deviceName: string | undefined
  readonly requireApproval: boolean
  readonly approvalTimeoutMs: number
  readonly heartbeatIntervalMs: number
  readonly allowInsecureLan: boolean
}

/** Defaults documented in the plan; exported for tests and the settings page. */
export const DIRECTORY_DEFAULTS = Object.freeze({
  requireApproval: false,
  approvalTimeoutMs: 60_000,
  heartbeatIntervalMs: 30_000,
  allowInsecureLan: false,
})

const MIN_HEARTBEAT_MS = 5_000
const MAX_HEARTBEAT_MS = 300_000
const MAX_APPROVAL_TIMEOUT_MS = 600_000

function positiveInteger(value: number, field: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new TypeError(`directory.${field} must be an integer between 1 and ${maximum}`)
  }
  return value
}

/**
 * Apply defaults and validate the directory section.
 *
 * @param raw - loader-provided settings, possibly absent.
 * @returns resolved settings, or `undefined` when the directory is disabled.
 */
export function resolveDirectoryConfig(raw: DirectoryConfig | undefined): ResolvedDirectoryConfig | undefined {
  if (raw === undefined || raw.enabled === false) return undefined
  if (raw.deviceName !== undefined && (typeof raw.deviceName !== 'string' || raw.deviceName.length > 256)) {
    throw new TypeError('directory.deviceName must be a string of at most 256 characters')
  }
  const heartbeatIntervalMs = positiveInteger(
    raw.heartbeatIntervalMs ?? DIRECTORY_DEFAULTS.heartbeatIntervalMs,
    'heartbeatIntervalMs',
    MAX_HEARTBEAT_MS,
  )
  if (heartbeatIntervalMs < MIN_HEARTBEAT_MS) {
    throw new TypeError(`directory.heartbeatIntervalMs must be at least ${MIN_HEARTBEAT_MS}`)
  }
  return Object.freeze({
    enabled: true,
    deviceName: raw.deviceName,
    requireApproval: raw.requireApproval ?? DIRECTORY_DEFAULTS.requireApproval,
    approvalTimeoutMs: positiveInteger(
      raw.approvalTimeoutMs ?? DIRECTORY_DEFAULTS.approvalTimeoutMs,
      'approvalTimeoutMs',
      MAX_APPROVAL_TIMEOUT_MS,
    ),
    heartbeatIntervalMs,
    allowInsecureLan: raw.allowInsecureLan ?? DIRECTORY_DEFAULTS.allowInsecureLan,
  })
}
