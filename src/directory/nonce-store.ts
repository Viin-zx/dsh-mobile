import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

/** Options for {@link NonceStore}. */
export interface NonceStoreOptions {
  /** How long an accepted ticket id stays rejected. Defaults to 10 minutes. */
  readonly retentionMs?: number
  /** Clock, injectable for tests. */
  readonly now?: () => number
}

interface NonceFile {
  readonly version: 1
  readonly entries: readonly (readonly [string, number])[]
}

const DEFAULT_RETENTION_MS = 10 * 60_000
const MAX_TICKET_ID_LENGTH = 512

function parseNonceFile(value: unknown): Map<string, number> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.entries)) return undefined
  const entries = new Map<string, number>()
  for (const entry of record.entries) {
    if (!Array.isArray(entry) || entry.length !== 2) return undefined
    const [ticketId, expiresAt] = entry as readonly unknown[]
    if (typeof ticketId !== 'string' || ticketId.length === 0 || ticketId.length > MAX_TICKET_ID_LENGTH) return undefined
    if (!Number.isSafeInteger(expiresAt) || Number(expiresAt) < 0) return undefined
    entries.set(ticketId, Number(expiresAt))
  }
  return entries
}

/**
 * Persistent one-time ticket registry that rejects replay after a successful redemption.
 *
 * An accepted id is recorded durably *before* `consume` returns `true`, so a crash
 * between acceptance and the caller's side effects cannot reopen the replay window.
 * A missing or corrupt file is treated as empty rather than failing the redeem path.
 */
export class NonceStore {
  private readonly file: string
  private readonly retentionMs: number
  private readonly now: () => number
  private entries: Map<string, number> | undefined
  private queue: Promise<unknown> = Promise.resolve()

  /**
   * @param file - Absolute JSON path, e.g. `$DSH_HOME/mobile-access/directory-nonces.json`.
   * @param options - Retention and clock overrides.
   */
  constructor(file: string, options: NonceStoreOptions = {}) {
    this.file = resolve(file)
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS
    if (!Number.isSafeInteger(this.retentionMs) || this.retentionMs <= 0) throw new Error('nonce retention must be a positive integer')
    this.now = options.now ?? Date.now
  }

  /**
   * Record a ticket id and report whether it was fresh.
   *
   * @param ticketId - Ticket identifier from the signed pairing ticket.
   * @returns `true` the first time an unexpired window sees this id, otherwise `false`.
   */
  consume(ticketId: string): Promise<boolean> {
    if (typeof ticketId !== 'string' || ticketId.length === 0 || ticketId.length > MAX_TICKET_ID_LENGTH) {
      return Promise.reject(new TypeError('ticketId must be a non-empty string of at most 512 characters'))
    }
    return this.exclusive(async () => {
      const entries = await this.loadUnlocked()
      const now = this.now()
      const previous = entries.get(ticketId)
      this.pruneUnlocked(entries, now)
      if (previous !== undefined && previous > now) return false
      entries.set(ticketId, now + this.retentionMs)
      await this.writeUnlocked(entries)
      return true
    })
  }

  /** Drop expired ids from disk and memory; returns how many were removed. */
  prune(): Promise<number> {
    return this.exclusive(async () => {
      const entries = await this.loadUnlocked()
      const removed = this.pruneUnlocked(entries, this.now())
      if (removed > 0) await this.writeUnlocked(entries)
      return removed
    })
  }

  private pruneUnlocked(entries: Map<string, number>, now: number): number {
    let removed = 0
    for (const [ticketId, expiresAt] of entries) {
      if (expiresAt <= now) {
        entries.delete(ticketId)
        removed += 1
      }
    }
    return removed
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private async loadUnlocked(): Promise<Map<string, number>> {
    if (this.entries !== undefined) return this.entries
    try {
      const parsed = parseNonceFile(JSON.parse(await readFile(this.file, 'utf8')) as unknown)
      this.entries = parsed ?? new Map()
    } catch {
      // Missing or corrupt: an empty registry is safe (it only weakens replay
      // protection for ids no longer recorded, which expires anyway).
      this.entries = new Map()
    }
    return this.entries
  }

  private async writeUnlocked(entries: Map<string, number>): Promise<void> {
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, `.nonces-${process.pid}-${randomUUID()}.tmp`)
    const payload: NonceFile = { version: 1, entries: [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) }
    try {
      await writeFile(temporary, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.file)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }
}
