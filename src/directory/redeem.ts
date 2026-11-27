/**
 * One-time pairing-ticket redemption (`POST /mobile-access/directory/redeem`).
 *
 * The order is fixed by plan §11.4: verify the backend ticket, bound request
 * freshness and phone signature, consume the ticket id, then either issue the
 * device credential or queue an operator approval. Every rejection is uniform
 * on the wire; the distinct reasons are local diagnostics only.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto'
import type { ApprovalOutcome, ApprovalQueue, PhoneCredential } from './approvals.js'
import type { KnownPhone } from './known-phones.js'
import type { PairPublicKeys } from './pair-key.js'
import { verifyPairTicket } from './ticket.js'

/** Parsed redeem request; every field arrives from the network. */
export interface RedeemRequest {
  readonly ticket: string
  readonly phoneDeviceId: string
  readonly phoneName: string
  readonly phonePublicKey: string
  readonly timestamp: number
  readonly signature: string
}

/** Credential plus the gateway device that issued it; the device id stays off the wire. */
export interface IssuedPhoneCredential extends PhoneCredential {
  readonly deviceId: string
}

/** Durable set of phone identities a decision or policy already accepted. */
export interface KnownPhoneRegistry {
  /** Look up one accepted identity. */
  find(phoneDeviceId: string, phonePublicKey: string): Promise<KnownPhone | undefined>
  /** Record or refresh an accepted identity. */
  remember(entry: KnownPhone): Promise<void>
  /** Drop one identity whose gateway device no longer exists. */
  forget(phoneDeviceId: string, phonePublicKey: string): Promise<void>
}

/** Outcome of one redeem attempt. */
export type RedeemDecision =
  | { readonly kind: 'granted'; readonly credential: PhoneCredential }
  | { readonly kind: 'pending'; readonly approvalId: string; readonly expiresAt: number }
  | { readonly kind: 'rejected'; readonly reason: string }

/** Result of an operator decision on a pending approval. */
export type ApprovalDecision = 'approved' | 'denied' | 'missing' | 'failed'

/** Options for {@link Redeemer}. */
export interface RedeemerOptions {
  /** Backend ticket-signing keys. */
  readonly keys: PairPublicKeys
  /** Durable one-time ticket registry. */
  readonly nonces: { consume(ticketId: string): Promise<boolean> }
  /** Pending operator approvals. */
  readonly approvals: ApprovalQueue
  /** Whether a phone needs an explicit desktop approval. */
  readonly requireApproval: () => boolean
  /** This computer's directory device id, or `undefined` before the first registration. */
  readonly hostDeviceId: () => string | undefined
  /** Signed-in account id, or `undefined` while signed out. */
  readonly accountUserId: () => Promise<string | undefined>
  /**
   * Issues one device credential through the gateway's pairing write path.
   *
   * @param phoneName - validated display name from the redeem request.
   * @param origin - exact Origin the phone used; the credential is returned for it.
   */
  readonly issueDevice: (phoneName: string, origin: string) => Promise<IssuedPhoneCredential>
  /**
   * Accepted phone identities, or `undefined` to decide every redeem from the
   * current approval policy alone.
   */
  readonly knownPhones?: KnownPhoneRegistry
  /**
   * Reports whether a gateway device still exists. A binding whose device was
   * removed no longer authorizes the phone, so plan §7.4 approval behavior
   * survives the reuse path.
   */
  readonly deviceActive?: (gatewayDeviceId: string) => boolean
  /** Clock, injectable for tests. */
  readonly now?: () => number
  /** Allowed clock skew for ticket `iat`, matching the contract. */
  readonly maxSkewSeconds?: number
  /** Diagnostics sink; never receives ticket text, tokens, or keys. */
  readonly onRejected?: (reason: string) => void
  /** Binding persistence failures; the grant still proceeds. */
  readonly onError?: (error: unknown, context: string) => void
}

const MAX_FIELD_LENGTH = 1_024
const MAX_NAME_LENGTH = 64
const REQUEST_SKEW_MS = 120_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedString(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
}

function publicCredential(credential: IssuedPhoneCredential): PhoneCredential {
  return Object.freeze({ token: credential.token, origin: credential.origin, host: credential.host })
}

/**
 * Validate the redeem body at the wire boundary.
 *
 * @param value - parsed JSON body.
 * @returns the typed request, or `undefined` when a field is unusable.
 */
export function parseRedeemRequest(value: unknown): RedeemRequest | undefined {
  if (!isRecord(value)) return undefined
  if (!boundedString(value.ticket, 8_192) || !boundedString(value.signature, 1_024)) return undefined
  if (!boundedString(value.phoneDeviceId, 128) || !boundedString(value.phonePublicKey, MAX_FIELD_LENGTH)) return undefined
  if (typeof value.phoneName !== 'string' || value.phoneName.length < 1 || value.phoneName.length > MAX_NAME_LENGTH) {
    return undefined
  }
  if (!Number.isSafeInteger(value.timestamp) || Number(value.timestamp) < 0) return undefined
  return Object.freeze({
    ticket: value.ticket,
    phoneDeviceId: value.phoneDeviceId,
    phoneName: value.phoneName,
    phonePublicKey: value.phonePublicKey,
    timestamp: Number(value.timestamp),
    signature: value.signature,
  })
}

function parsePhoneKey(value: string): KeyObject | undefined {
  try {
    const key = createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ec') return undefined
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return undefined
    return key
  } catch {
    // A key that does not parse cannot verify anything.
    return undefined
  }
}

/**
 * Verify the phone's possession proof over the ticket.
 *
 * The signed bytes are `sha256Hex(ticket)|phoneDeviceId|timestamp` (UTF-8),
 * matching plan §11.4; the signature is a DER-encoded ECDSA P-256 value.
 */
function verifyPhoneSignature(request: RedeemRequest): boolean {
  const key = parsePhoneKey(request.phonePublicKey)
  if (key === undefined) return false
  const digest = createHash('sha256').update(request.ticket, 'utf8').digest('hex')
  const message = Buffer.from(`${digest}|${request.phoneDeviceId}|${String(request.timestamp)}`, 'utf8')
  try {
    return verify('sha256', message, key, Buffer.from(request.signature, 'base64url'))
  } catch {
    return false
  }
}

/** Ticket redemption and approval orchestration. */
export class Redeemer {
  private readonly options: RedeemerOptions
  private readonly now: () => number

  /** @param options - key lookup, nonce registry, approvals, and issuance seam. */
  constructor(options: RedeemerOptions) {
    this.options = options
    this.now = options.now ?? Date.now
  }

  /**
   * Redeem one ticket.
   *
   * @param raw - parsed JSON body from the phone.
   * @param origin - exact Origin the phone reached this computer through.
   * @returns a credential, a pending approval, or a uniform rejection.
   */
  async redeem(raw: unknown, origin: string): Promise<RedeemDecision> {
    const request = parseRedeemRequest(raw)
    if (request === undefined) return this.reject('malformed-request')
    const hostDeviceId = this.options.hostDeviceId()
    if (hostDeviceId === undefined) return this.reject('no-device')
    let accountUserId: string | undefined
    try {
      accountUserId = await this.options.accountUserId()
    } catch {
      return this.reject('account-unavailable')
    }
    if (accountUserId === undefined) return this.reject('signed-out')

    const verdict = await verifyPairTicket(request.ticket, {
      hostDeviceId,
      accountUserId,
      phoneDeviceId: request.phoneDeviceId,
      phonePublicKey: request.phonePublicKey,
      now: this.now(),
      ...this.options.maxSkewSeconds === undefined ? {} : { maxSkewSeconds: this.options.maxSkewSeconds },
      keys: this.options.keys,
    })
    if (!verdict.ok) return this.reject(verdict.reason)
    if (Math.abs(this.now() - request.timestamp) > REQUEST_SKEW_MS) return this.reject('stale-request')
    if (!verifyPhoneSignature(request)) return this.reject('bad-phone-signature')

    let fresh: boolean
    try {
      fresh = await this.options.nonces.consume(verdict.claims.tid)
    } catch {
      return this.reject('nonce-unavailable')
    }
    if (!fresh) return this.reject('replay')

    if (await this.isKnownPhone(request)) {
      const credential = await this.issue(request.phoneName, origin)
      if (credential === undefined) return this.reject('issue-failed')
      await this.remember(request, credential)
      return Object.freeze({ kind: 'granted', credential: publicCredential(credential) })
    }

    if (this.options.requireApproval()) {
      const pending = this.options.approvals.request({
        phoneDeviceId: request.phoneDeviceId,
        phoneName: request.phoneName,
        phonePublicKey: request.phonePublicKey,
        ticketId: verdict.claims.tid,
        origin,
      })
      if (pending === undefined) return this.reject('approval-queue-full')
      return Object.freeze({ kind: 'pending', approvalId: pending.id, expiresAt: pending.expiresAt })
    }
    const credential = await this.issue(request.phoneName, origin)
    if (credential === undefined) return this.reject('issue-failed')
    await this.remember(request, credential)
    return Object.freeze({ kind: 'granted', credential: publicCredential(credential) })
  }

  private async issue(phoneName: string, origin: string): Promise<IssuedPhoneCredential | undefined> {
    try {
      return await this.options.issueDevice(phoneName, origin)
    } catch {
      return undefined
    }
  }

  /**
   * Whether a still-active gateway device authorizes this phone identity.
   *
   * A binding whose device was removed, expired, or never existed is forgotten
   * so plan §7.4's "re-pair requires approval again" holds.
   */
  private async isKnownPhone(request: RedeemRequest): Promise<boolean> {
    const registry = this.options.knownPhones
    const deviceActive = this.options.deviceActive
    if (registry === undefined || deviceActive === undefined) return false
    let binding: KnownPhone | undefined
    try {
      binding = await registry.find(request.phoneDeviceId, request.phonePublicKey)
    } catch (error) {
      this.options.onError?.(error, 'known-phone')
      return false
    }
    if (binding === undefined) return false
    if (deviceActive(binding.gatewayDeviceId)) return true
    try {
      await registry.forget(request.phoneDeviceId, request.phonePublicKey)
    } catch (error) {
      this.options.onError?.(error, 'known-phone-forget')
    }
    return false
  }

  private async remember(
    identity: Pick<RedeemRequest, 'phoneDeviceId' | 'phonePublicKey'>,
    credential: IssuedPhoneCredential,
  ): Promise<void> {
    const registry = this.options.knownPhones
    if (registry === undefined) return
    try {
      await registry.remember({
        phoneDeviceId: identity.phoneDeviceId,
        phonePublicKey: identity.phonePublicKey,
        gatewayDeviceId: credential.deviceId,
        approvedAt: this.now(),
      })
    } catch (error) {
      // The phone holds a valid credential either way; only the next re-pair
      // loses the reuse shortcut.
      this.options.onError?.(error, 'known-phone-remember')
    }
  }

  /**
   * Poll one approval; the credential is returned only on the first poll after approval.
   *
   * @param approvalId - id returned by {@link redeem}.
   * @returns the current status, with the credential when still unclaimed.
   */
  approvalStatus(approvalId: unknown): ApprovalOutcome | undefined {
    if (!boundedString(approvalId, 128)) return undefined
    return this.options.approvals.outcome(approvalId)
  }

  /**
   * Apply an operator decision; allowing issues the credential immediately so
   * the phone's next poll can pick it up.
   *
   * @param approvalId - pending approval id.
   * @param allow - operator decision.
   * @returns how the decision was applied.
   */
  async decide(approvalId: unknown, allow: boolean): Promise<ApprovalDecision> {
    if (!boundedString(approvalId, 128)) return 'missing'
    const pending = this.options.approvals.pendingRequest(approvalId)
    if (pending === undefined) return 'missing'
    if (!allow) return this.options.approvals.deny(approvalId) ? 'denied' : 'missing'
    try {
      const credential = await this.options.issueDevice(pending.phoneName, pending.origin)
      await this.remember(pending, credential)
      return this.options.approvals.approve(approvalId, publicCredential(credential)) ? 'approved' : 'missing'
    } catch {
      this.options.approvals.deny(approvalId)
      return 'failed'
    }
  }

  private reject(reason: string): RedeemDecision {
    this.options.onRejected?.(reason)
    return Object.freeze({ kind: 'rejected', reason })
  }
}
