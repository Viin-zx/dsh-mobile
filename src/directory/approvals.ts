/**
 * In-memory queue of phones waiting for a desktop operator to allow them.
 *
 * Only the desktop process can decide; the phone polls by id and receives the
 * issued credential exactly once. A pending request expires after the
 * configured timeout; decided entries linger briefly so delayed polls still
 * observe the final status.
 */
import { randomUUID } from 'node:crypto'

/** Credential handed to a phone once its pairing is approved. */
export interface PhoneCredential {
  /** Persistent device token; the phone stores it in its keystore. */
  readonly token: string
  /** Exact Origin the credential is bound to. */
  readonly origin: string
  /** Gateway host the phone should open. */
  readonly host: string
}

/** One phone waiting for (or already past) an operator decision. */
export interface ApprovalRequest {
  readonly id: string
  readonly phoneDeviceId: string
  readonly phoneName: string
  readonly phonePublicKey: string
  readonly ticketId: string
  /** Exact Origin the phone used to redeem, returned with the issued credential. */
  readonly origin: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** Poll result for one approval id. */
export interface ApprovalOutcome {
  readonly status: 'pending' | 'approved' | 'denied' | 'expired'
  /** Present only on the first `approved` poll. */
  readonly credential?: PhoneCredential
}

/** Input accepted by {@link ApprovalQueue.request}. */
export interface ApprovalInput {
  readonly phoneDeviceId: string
  readonly phoneName: string
  readonly phonePublicKey: string
  readonly ticketId: string
  readonly origin: string
}

/** Options for {@link ApprovalQueue}. */
export interface ApprovalQueueOptions {
  /** How long a request stays pending. */
  readonly timeoutMs: number
  /** Clock, injectable for tests. */
  readonly now?: () => number
  /** Identifier generator, injectable for tests. */
  readonly createId?: () => string
}

/** Upper bound on simultaneous pending requests; excess phones are rejected. */
const MAX_PENDING = 16
/** Settled entries are dropped this long after their decision. */
const SETTLED_RETENTION_MS = 10 * 60_000

type Decision = 'approved' | 'denied' | 'expired'

interface Entry {
  readonly request: ApprovalRequest
  status: 'pending' | Decision
  credential: PhoneCredential | undefined
  settledAt: number | undefined
}

/** Bounded pending queue with one-shot credential delivery. */
export class ApprovalQueue {
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly createId: () => string
  private readonly entries = new Map<string, Entry>()

  /** @param options - timeout, clock, and id source. */
  constructor(options: ApprovalQueueOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new TypeError('approval timeout must be a positive integer')
    }
    this.timeoutMs = options.timeoutMs
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? randomUUID
  }

  /**
   * Add one phone to the queue.
   *
   * @param input - identity claims from the verified ticket.
   * @returns the queued request, or `undefined` when the queue is full.
   */
  request(input: ApprovalInput): ApprovalRequest | undefined {
    this.prune()
    if (this.pending().length >= MAX_PENDING) return undefined
    const now = this.now()
    const request: ApprovalRequest = Object.freeze({
      id: this.createId(),
      phoneDeviceId: input.phoneDeviceId,
      phoneName: input.phoneName,
      phonePublicKey: input.phonePublicKey,
      ticketId: input.ticketId,
      origin: input.origin,
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    })
    this.entries.set(request.id, { request, status: 'pending', credential: undefined, settledAt: undefined })
    return request
  }

  /** Requests still awaiting an operator decision, oldest first. */
  pending(): readonly ApprovalRequest[] {
    return [...this.entries.values()]
      .filter(entry => entry.status === 'pending' && entry.request.expiresAt > this.now())
      .map(entry => entry.request)
      .sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * Fetch a pending request for the desktop decision path.
   *
   * @param id - approval id.
   * @returns the request, or `undefined` when unknown, decided, or expired.
   */
  pendingRequest(id: string): ApprovalRequest | undefined {
    return this.pending().find(request => request.id === id)
  }

  /**
   * Attach the issued credential and mark the request approved.
   *
   * @param id - approval id.
   * @param credential - token and addresses returned to the phone.
   * @returns `false` when the id is no longer pending.
   */
  approve(id: string, credential: PhoneCredential): boolean {
    const entry = this.entries.get(id)
    if (entry === undefined || entry.status !== 'pending' || entry.request.expiresAt <= this.now()) return false
    entry.status = 'approved'
    entry.credential = credential
    entry.settledAt = this.now()
    return true
  }

  /**
   * Reject one pending request.
   *
   * @param id - approval id.
   * @returns `false` when the id is no longer pending.
   */
  deny(id: string): boolean {
    const entry = this.entries.get(id)
    if (entry === undefined || entry.status !== 'pending' || entry.request.expiresAt <= this.now()) return false
    entry.status = 'denied'
    entry.settledAt = this.now()
    return true
  }

  /**
   * Report the current state, delivering an approved credential once.
   *
   * @param id - approval id.
   * @returns the outcome, or `undefined` for unknown ids.
   */
  outcome(id: string): ApprovalOutcome | undefined {
    this.prune()
    const entry = this.entries.get(id)
    if (entry === undefined) return undefined
    if (entry.status === 'pending' && entry.request.expiresAt <= this.now()) {
      entry.status = 'expired'
      entry.settledAt = this.now()
    }
    if (entry.status === 'approved' && entry.credential !== undefined) {
      const credential = entry.credential
      entry.credential = undefined
      return Object.freeze({ status: 'approved', credential })
    }
    return Object.freeze({ status: entry.status })
  }

  private prune(): void {
    const now = this.now()
    for (const [id, entry] of this.entries) {
      if (entry.settledAt !== undefined && entry.settledAt + SETTLED_RETENTION_MS <= now) this.entries.delete(id)
    }
  }
}
