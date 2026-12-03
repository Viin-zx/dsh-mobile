/**
 * Payload parsing for the 「手机连接」 page.
 *
 * The page reads `/api/mobile-access/directory/*`, an HTTP boundary, so every
 * field is validated here instead of trusted from `Record<string, unknown>`.
 */

/** One pending phone approval rendered by the page. */
export interface DirectoryApprovalEntry {
  readonly id: string
  readonly phoneDeviceId: string
  readonly phoneName: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** One address reported to the backend, as displayed by the page. */
export interface DirectoryOriginEntry {
  readonly url: string
  readonly kind: string
  readonly stable: boolean
}

/** Status snapshot the page renders. */
export interface DirectoryStatusPage {
  readonly available: boolean
  readonly requireApproval: boolean
  readonly phase: string
  readonly reason: string | null
  readonly deviceId: string
  readonly deviceName: string
  readonly subdomain: string
  readonly publicUrl: string
  readonly relayConnected: boolean
  readonly origins: readonly DirectoryOriginEntry[]
  readonly tlsFingerprint: string
  readonly lastHeartbeatAt: number | null
  readonly retryAt: number | null
  readonly approvals: readonly DirectoryApprovalEntry[]
}

const PHASE_MESSAGE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'disabled': 'directoryPhaseDisabled',
  'waiting-account': 'directoryPhaseWaitingAccount',
  'waiting-gateway': 'directoryPhaseWaitingGateway',
  'registering': 'directoryPhaseRegistering',
  'relay-connecting': 'directoryPhaseRelayConnecting',
  'online': 'directoryPhaseOnline',
  'backoff': 'directoryPhaseBackoff',
  'removed': 'directoryPhaseRemoved',
  'blocked': 'directoryPhaseBlocked',
})

/**
 * Translation key for one registrar phase.
 *
 * @param phase - phase string from the status payload.
 * @returns the matching message key, or the unknown-phase fallback.
 */
export function directoryPhaseMessageKey(phase: string): string {
  return PHASE_MESSAGE_KEYS[phase] ?? 'directoryPhaseUnknown'
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function timeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Keep the approval entries the page can render.
 *
 * @param value - `approvals` array from the status payload.
 * @returns well-formed entries; malformed ones are dropped.
 */
export function parseDirectoryApprovals(value: unknown): readonly DirectoryApprovalEntry[] {
  if (!Array.isArray(value)) return []
  const entries: DirectoryApprovalEntry[] = []
  for (const candidate of value) {
    const approval = recordOf(candidate)
    if (approval === undefined) continue
    const id = textOf(approval.id)
    const createdAt = timeOrNull(approval.createdAt)
    const expiresAt = timeOrNull(approval.expiresAt)
    if (id === '' || createdAt === null || expiresAt === null) continue
    entries.push(Object.freeze({
      id,
      phoneDeviceId: textOf(approval.phoneDeviceId),
      phoneName: textOf(approval.phoneName),
      createdAt,
      expiresAt,
    }))
  }
  return entries
}

function parseOrigins(value: unknown): readonly DirectoryOriginEntry[] {
  if (!Array.isArray(value)) return []
  const origins: DirectoryOriginEntry[] = []
  for (const candidate of value) {
    const origin = recordOf(candidate)
    if (origin === undefined) continue
    const url = textOf(origin.url)
    if (url === '') continue
    origins.push(Object.freeze({ url, kind: textOf(origin.kind), stable: origin.stable === true }))
  }
  return origins
}

/**
 * Parse the payload of `GET /api/mobile-access/directory/status`.
 *
 * @param value - decoded JSON body.
 * @returns every field the page renders, with safe defaults for missing values.
 */
export function parseDirectoryStatus(value: Readonly<Record<string, unknown>>): DirectoryStatusPage {
  const status = recordOf(value.status) ?? {}
  const reason = textOf(status.reason)
  return Object.freeze({
    available: value.available === true,
    requireApproval: value.requireApproval === true,
    phase: textOf(status.phase),
    reason: reason === '' ? null : reason,
    deviceId: textOf(status.deviceId),
    deviceName: textOf(status.deviceName),
    subdomain: textOf(status.subdomain),
    publicUrl: textOf(status.publicUrl),
    relayConnected: status.relayConnected === true,
    origins: parseOrigins(status.origins),
    tlsFingerprint: textOf(status.tlsFingerprint),
    lastHeartbeatAt: timeOrNull(status.lastHeartbeatAt),
    retryAt: timeOrNull(status.retryAt),
    approvals: parseDirectoryApprovals(value.approvals),
  })
}
