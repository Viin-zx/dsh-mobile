/**
 * Durable bindings from an already accepted phone identity to the gateway
 * device it currently holds.
 *
 * Plan §7.1 gives a returning phone a credential without a second operator
 * decision. A binding only counts while its gateway device still exists, so
 * removing the device restores the approval requirement; the store itself
 * never decides that.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

/** One phone identity a desktop has already accepted. */
export interface KnownPhone {
  /** Stable id the phone asserts in its signed redeem request. */
  readonly phoneDeviceId: string
  /** base64url SPKI P-256 key the phone proved possession of. */
  readonly phonePublicKey: string
  /** Gateway device issued by the most recent grant for this identity. */
  readonly gatewayDeviceId: string
  /** Wall-clock time of the most recent grant. */
  readonly approvedAt: number
}

interface KnownPhoneFile {
  readonly version: 1
  readonly phones: readonly KnownPhone[]
}

const MAX_KNOWN_PHONES = 256
const MAX_ID_LENGTH = 128
const MAX_KEY_LENGTH = 1_024
const GATEWAY_DEVICE_ID = /^[a-f\d]{32}$/u
const BASE64URL = /^[A-Za-z\d_-]+$/u

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
}

function validPublicKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_LENGTH && BASE64URL.test(value)
}

function parseEntry(value: unknown): KnownPhone | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const { phoneDeviceId, phonePublicKey, gatewayDeviceId, approvedAt } = record
  if (!validId(phoneDeviceId) || !validPublicKey(phonePublicKey)) return undefined
  if (typeof gatewayDeviceId !== 'string' || !GATEWAY_DEVICE_ID.test(gatewayDeviceId)) return undefined
  if (!Number.isSafeInteger(approvedAt) || Number(approvedAt) < 0) return undefined
  return Object.freeze({
    phoneDeviceId,
    phonePublicKey,
    gatewayDeviceId,
    approvedAt: Number(approvedAt),
  })
}

function parseKnownPhoneFile(value: unknown): KnownPhone[] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== 1 || !Array.isArray(record.phones)) return undefined
  const entries: KnownPhone[] = []
  for (const candidate of record.phones) {
    const entry = parseEntry(candidate)
    if (entry === undefined) return undefined
    entries.push(entry)
  }
  return entries
}

function matches(entry: KnownPhone, phoneDeviceId: string, phonePublicKey: string): boolean {
  return entry.phoneDeviceId === phoneDeviceId && entry.phonePublicKey === phonePublicKey
}

/**
 * Atomic JSON store of approved phone identities.
 *
 * A missing or corrupt file loads as empty: the only consequence is that a
 * returning phone needs one more approval, never that an unknown phone is
 * accepted.
 */
export class KnownPhoneStore {
  private readonly file: string
  private entries: KnownPhone[] | undefined
  private queue: Promise<unknown> = Promise.resolve()

  /** @param file - Absolute JSON path, e.g. `$DSH_HOME/mobile-access/directory-phones.json`. */
  constructor(file: string) {
    this.file = resolve(file)
  }

  /**
   * Look up one accepted identity.
   *
   * @param phoneDeviceId - id asserted by the signed redeem request.
   * @param phonePublicKey - key the request proved possession of.
   * @returns the stored binding, or `undefined` when this desktop never accepted the identity.
   */
  find(phoneDeviceId: string, phonePublicKey: string): Promise<KnownPhone | undefined> {
    return this.exclusive(async () => {
      const entries = await this.loadUnlocked()
      return entries.find(entry => matches(entry, phoneDeviceId, phonePublicKey))
    })
  }

  /**
   * Record or refresh an accepted identity.
   *
   * @param entry - identity plus the gateway device the newest grant issued.
   */
  remember(entry: KnownPhone): Promise<void> {
    const parsed = parseEntry(entry)
    if (parsed === undefined) return Promise.reject(new TypeError('known phone binding is invalid'))
    return this.exclusive(async () => {
      const entries = await this.loadUnlocked()
      const next = entries.filter(candidate => !matches(candidate, parsed.phoneDeviceId, parsed.phonePublicKey))
      next.push(parsed)
      // Keep the newest identities; dropping the oldest only re-arms approval.
      next.sort((left, right) => left.approvedAt - right.approvedAt)
      await this.writeUnlocked(next.slice(-MAX_KNOWN_PHONES))
    })
  }

  /**
   * Drop one identity, e.g. after its gateway device was removed.
   *
   * @param phoneDeviceId - id to forget.
   * @param phonePublicKey - key to forget.
   */
  forget(phoneDeviceId: string, phonePublicKey: string): Promise<void> {
    return this.exclusive(async () => {
      const entries = await this.loadUnlocked()
      const next = entries.filter(entry => !matches(entry, phoneDeviceId, phonePublicKey))
      if (next.length !== entries.length) await this.writeUnlocked(next)
    })
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private async loadUnlocked(): Promise<KnownPhone[]> {
    if (this.entries !== undefined) return this.entries
    try {
      const parsed = parseKnownPhoneFile(JSON.parse(await readFile(this.file, 'utf8')) as unknown)
      this.entries = parsed ?? []
    } catch {
      // Missing or corrupt: an empty set can only demand an approval that the
      // ordinary pairing flow performs anyway.
      this.entries = []
    }
    return this.entries
  }

  private async writeUnlocked(entries: readonly KnownPhone[]): Promise<void> {
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, `.phones-${process.pid}-${randomUUID()}.tmp`)
    const payload: KnownPhoneFile = { version: 1, phones: entries }
    try {
      await writeFile(temporary, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.file)
      this.entries = [...entries]
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }
}
