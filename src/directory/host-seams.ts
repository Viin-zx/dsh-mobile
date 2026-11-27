/**
 * Structural views of the two Host services the account directory depends on.
 *
 * This package is distributed outside the Harness workspace, so it does not
 * depend on the DSH packages that declare `mioAccount` and `credentials`.
 * These interfaces mirror only the Host-only members used here, and every
 * resolver treats a service that does not answer them as absent: the account
 * directory stays idle instead of failing the whole plugin.
 */

/** Signed-in presence published by the Host account seam. */
export interface HostAccountSnapshot {
  readonly status: 'signed-out' | 'signed-in'
}

/** Bearer credential handed to one directory request. */
export interface HostAccountSession {
  readonly token: string
  /** Backend user id the token belongs to; pairing tickets bind to it. */
  readonly userId: string
}

/** Host-only subset of `ctx.mioAccount` needed for registration. */
export interface HostAccount {
  /** Current login presence, including signed-out. */
  watch(signal: AbortSignal): AsyncIterable<HostAccountSnapshot>
  /** Bearer token for `/mio/client/v1` calls, or null while signed out. */
  getBusinessSession(): Promise<HostAccountSession | null>
  /** Business backend origin plus optional path prefix, without `/mio/client/v1`. */
  getBusinessBaseUrl(): string
}

/** One stored credential record as the directory sees it. */
export interface HostCredentialRecord {
  readonly kind: string
  readonly payload?: unknown
}

/** Host-only subset of `ctx.credentials`; records are addressed as `<scope>/<id>`. */
export interface HostCredentials {
  modifyRecord(
    key: string,
    mutate: (current: HostCredentialRecord | undefined) => Promise<HostCredentialRecord | undefined>,
  ): Promise<HostCredentialRecord | undefined>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Recognize the account service by the members the directory calls.
 *
 * @param value - `ctx.get('mioAccount')`, typed `any` by Cordis.
 * @returns the service view, or `undefined` when this host does not provide one.
 */
export function resolveHostAccount(value: unknown): HostAccount | undefined {
  if (!isRecord(value)) return undefined
  const account = value as Partial<HostAccount>
  if (typeof account.watch !== 'function') return undefined
  if (typeof account.getBusinessSession !== 'function') return undefined
  if (typeof account.getBusinessBaseUrl !== 'function') return undefined
  return account as HostAccount
}

/**
 * Recognize the credential-record service.
 *
 * @param value - `ctx.get('credentials')`.
 * @returns the service view, or `undefined` when this host does not provide one.
 */
export function resolveHostCredentials(value: unknown): HostCredentials | undefined {
  if (!isRecord(value)) return undefined
  const credentials = value as Partial<HostCredentials>
  if (typeof credentials.modifyRecord !== 'function') return undefined
  return credentials as HostCredentials
}
