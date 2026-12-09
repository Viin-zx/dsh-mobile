import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Persisted connection facts the desktop keeps between restarts. */
export interface DirectoryState {
  readonly version: 2
  /** Stable identifier; a rebuilt file derives it from the machine so a reinstall keeps one record. */
  readonly deviceId: string
  readonly deviceName: string
  readonly relay: {
    readonly subdomain: string
    readonly publicUrl: string
    readonly endpoint: string
  }
  /**
   * Public half of the relay Ed25519 key last reported to the backend. Not a
   * secret; kept here so a replaced credential record forces a re-registration.
   */
  readonly relayPublicKey: string
  readonly lastRegisteredAt: number
  readonly removedFromAccount: boolean
}

/** Options for {@link DirectoryStore}. */
export interface DirectoryStoreOptions {
  /** Clock used for backup names and {@link DirectoryState.lastRegisteredAt}. */
  readonly now?: () => number
  /** Host name written into a freshly built state. */
  readonly deviceName?: () => string
  /** Identifier generator for a rebuilt file; may read the machine fingerprint. */
  readonly createDeviceId?: () => string | Promise<string>
}

/** Resolve the DSH home directory the same way the plugin's CLI does. */
export function resolveDshHome(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.DSH_HOME?.trim()
  return resolve(configured === undefined || configured === '' ? join(homedir(), '.dsh') : configured)
}

/** Path of the directory state file inside a DSH home. */
export function directoryStatePath(home: string): string {
  return join(resolve(home), 'mobile-access', 'directory.json')
}

function emptyState(deviceId: string, deviceName: string, now: number): DirectoryState {
  return Object.freeze({
    version: 2,
    deviceId,
    deviceName,
    relay: Object.freeze({ subdomain: '', publicUrl: '', endpoint: '' }),
    relayPublicKey: '',
    lastRegisteredAt: now,
    removedFromAccount: false,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(record)
  return own.length === keys.length && own.every(key => typeof key === 'string' && keys.includes(key))
}

/**
 * Validate a parsed value against the on-disk schema.
 *
 * Unknown or missing keys are rejected so a future schema change is treated as a
 * corrupt file instead of being silently half-read.
 */
export function parseDirectoryState(value: unknown): DirectoryState | undefined {
  if (!isRecord(value) || !exactKeys(value, ['version', 'deviceId', 'deviceName', 'relay', 'relayPublicKey', 'lastRegisteredAt', 'removedFromAccount'])) {
    return undefined
  }
  if (value.version !== 2) return undefined
  if (typeof value.deviceId !== 'string' || value.deviceId.length === 0 || value.deviceId.length > 128) return undefined
  if (typeof value.deviceName !== 'string' || value.deviceName.length > 256) return undefined
  if (typeof value.relayPublicKey !== 'string' || value.relayPublicKey.length > 512) return undefined
  if (!Number.isSafeInteger(value.lastRegisteredAt) || Number(value.lastRegisteredAt) < 0) return undefined
  if (typeof value.removedFromAccount !== 'boolean') return undefined
  const relay = value.relay
  if (!isRecord(relay) || !exactKeys(relay, ['subdomain', 'publicUrl', 'endpoint'])) return undefined
  if (typeof relay.subdomain !== 'string' || relay.subdomain.length > 256) return undefined
  if (typeof relay.publicUrl !== 'string' || relay.publicUrl.length > 2048) return undefined
  if (typeof relay.endpoint !== 'string' || relay.endpoint.length > 2048) return undefined
  return Object.freeze({
    version: 2,
    deviceId: value.deviceId,
    deviceName: value.deviceName,
    relay: Object.freeze({ subdomain: relay.subdomain, publicUrl: relay.publicUrl, endpoint: relay.endpoint }),
    relayPublicKey: value.relayPublicKey,
    lastRegisteredAt: Number(value.lastRegisteredAt),
    removedFromAccount: value.removedFromAccount,
  })
}

/**
 * Read and write `$DSH_HOME/mobile-access/directory.json`.
 *
 * Writes go through a sibling temp file and `rename`, so a crash never leaves a
 * half-written state. A missing or corrupt file is rebuilt instead of throwing:
 * the unreadable original is renamed to `directory.json.corrupt-<ts>` for
 * diagnosis, and this class always returns a usable state.
 */
export class DirectoryStore {
  private readonly file: string
  private readonly now: () => number
  private readonly deviceName: () => string
  private readonly createDeviceId: () => string | Promise<string>
  private queue: Promise<unknown> = Promise.resolve()

  /** @param file - Absolute state file path, normally {@link directoryStatePath}. */
  constructor(file: string, options: DirectoryStoreOptions = {}) {
    this.file = resolve(file)
    this.now = options.now ?? Date.now
    this.deviceName = options.deviceName ?? (() => hostname())
    this.createDeviceId = options.createDeviceId ?? randomUUID
  }

  /** Load the state, rebuilding a missing or corrupt file. Never throws on bad content. */
  async load(): Promise<DirectoryState> {
    return this.exclusive(async () => this.loadUnlocked())
  }

  /** Persist a fully validated state atomically. */
  async save(state: DirectoryState): Promise<void> {
    const validated = parseDirectoryState(state)
    if (validated === undefined) throw new Error('directory state is invalid')
    await this.exclusive(async () => this.writeUnlocked(validated))
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private async loadUnlocked(): Promise<DirectoryState> {
    let source: string
    try {
      source = await readFile(this.file, 'utf8')
    } catch {
      // Missing, or unreadable (permissions, I/O): keep working in memory rather
      // than failing the whole plugin; the next successful save repairs the file.
      return this.rebuild()
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(source) as unknown
    } catch {
      await this.backup()
      return this.rebuild()
    }
    const state = parseDirectoryState(parsed)
    if (state === undefined) {
      await this.backup()
      return this.rebuild()
    }
    return state
  }

  private async rebuild(): Promise<DirectoryState> {
    const state = emptyState(await this.createDeviceId(), this.deviceName(), this.now())
    try {
      await this.writeUnlocked(state)
    } catch {
      // A read-only home must not crash startup; the state stays in memory.
    }
    return state
  }

  private async backup(): Promise<void> {
    const target = `${this.file}.corrupt-${this.now()}`
    try {
      await mkdir(dirname(this.file), { recursive: true })
      await rename(this.file, target)
    } catch {
      // The original may be locked; rebuilding still overwrites it below.
    }
  }

  private async writeUnlocked(state: DirectoryState): Promise<void> {
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, `.directory-${process.pid}-${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.file)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }
}
