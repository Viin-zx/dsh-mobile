/**
 * Verification of the backend-signed pairing ticket (plan §8.4).
 *
 * The ticket binds one phone (`pid`, `pk`), one computer (`hid`), and one
 * account (`uid`). Every failure maps to the same wire response; the distinct
 * reasons exist for local diagnostics only.
 */
import { verify } from 'node:crypto'
import type { PairPublicKeys } from './pair-key.js'

/** Validated claims of one pairing ticket. */
export interface PairTicketClaims {
  readonly v: 1
  readonly tid: string
  /** Account id; the backend sends a number, projections may use a string. */
  readonly uid: string
  readonly hid: string
  readonly pid: string
  /** Base64url SPKI P-256 public key of the phone. */
  readonly pk: string
  readonly iat: number
  readonly exp: number
}

/** Why a ticket was refused; never shown to the phone. */
export type PairTicketReason =
  | 'malformed'
  | 'bad-header'
  | 'unknown-kid'
  | 'bad-signature'
  | 'bad-version'
  | 'expired'
  | 'issued-in-future'
  | 'wrong-host'
  | 'wrong-account'
  | 'phone-mismatch'

/** Verification verdict. */
export type PairTicketVerdict =
  | { readonly ok: true; readonly claims: PairTicketClaims }
  | { readonly ok: false; readonly reason: PairTicketReason }

/** What the ticket must match on this computer. */
export interface PairTicketExpectations {
  /** This computer's directory device id. */
  readonly hostDeviceId: string
  /** Account id of the signed-in desktop user. */
  readonly accountUserId: string
  /** Phone device id from the redeem request. */
  readonly phoneDeviceId: string
  /** Phone public key from the redeem request. */
  readonly phonePublicKey: string
  /** Current wall-clock time in milliseconds. */
  readonly now: number
  /** Allowed clock skew for `iat`; defaults to 120 seconds. */
  readonly maxSkewSeconds?: number
  /** Backend signing keys. */
  readonly keys: PairPublicKeys
}

const MAX_TICKET_LENGTH = 8_192

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodePart(part: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    // A ticket that does not decode is indistinguishable from a forged one.
    return undefined
  }
}

function boundedString(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
}

function accountId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'string' && value.length > 0 && value.length <= 64) return value
  return undefined
}

/**
 * Verify signature, freshness, and bindings of one ticket.
 *
 * @param token - compact JWS from the backend.
 * @param expectations - local identity, account, phone claims, and clock.
 * @returns the claims, or the first failed check.
 */
export async function verifyPairTicket(token: string, expectations: PairTicketExpectations): Promise<PairTicketVerdict> {
  if (token.length > MAX_TICKET_LENGTH) return { ok: false, reason: 'malformed' }
  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed' }
  const [encodedHeader, encodedPayload, encodedSignature] = parts
  if (encodedHeader === undefined || encodedPayload === undefined || encodedSignature === undefined) {
    return { ok: false, reason: 'malformed' }
  }
  const header = decodePart(encodedHeader)
  const payload = decodePart(encodedPayload)
  if (header === undefined || payload === undefined) return { ok: false, reason: 'malformed' }
  if (header.alg !== 'EdDSA' || header.typ !== 'JWT' || !boundedString(header.kid, 64)) {
    return { ok: false, reason: 'bad-header' }
  }
  if (payload.v !== 1) return { ok: false, reason: 'bad-version' }
  const claims = parseClaims(payload)
  if (claims === undefined) return { ok: false, reason: 'malformed' }

  let publicKey
  try {
    publicKey = await expectations.keys.publicKey(header.kid)
  } catch {
    // A key fetch failure is a local transport problem, but the phone must not
    // learn the difference; the caller logs the reason locally.
    return { ok: false, reason: 'unknown-kid' }
  }
  if (publicKey === undefined) return { ok: false, reason: 'unknown-kid' }
  const valid = verify(
    null,
    Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii'),
    publicKey,
    Buffer.from(encodedSignature, 'base64url'),
  )
  if (!valid) return { ok: false, reason: 'bad-signature' }

  const nowSeconds = Math.floor(expectations.now / 1_000)
  const skew = expectations.maxSkewSeconds ?? 120
  if (claims.exp <= nowSeconds) return { ok: false, reason: 'expired' }
  if (claims.iat > nowSeconds + skew) return { ok: false, reason: 'issued-in-future' }
  if (claims.hid !== expectations.hostDeviceId) return { ok: false, reason: 'wrong-host' }
  if (claims.uid !== expectations.accountUserId) return { ok: false, reason: 'wrong-account' }
  if (claims.pid !== expectations.phoneDeviceId || claims.pk !== expectations.phonePublicKey) {
    return { ok: false, reason: 'phone-mismatch' }
  }
  return { ok: true, claims }
}

function parseClaims(payload: Record<string, unknown>): PairTicketClaims | undefined {
  const uid = accountId(payload.uid)
  if (payload.v !== 1) return undefined
  if (!boundedString(payload.tid, 128) || uid === undefined) return undefined
  if (!boundedString(payload.hid, 128) || !boundedString(payload.pid, 128) || !boundedString(payload.pk, 1_024)) {
    return undefined
  }
  if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp)) return undefined
  return Object.freeze({
    v: 1,
    tid: payload.tid,
    uid,
    hid: payload.hid,
    pid: payload.pid,
    pk: payload.pk,
    iat: Number(payload.iat),
    exp: Number(payload.exp),
  })
}
