/**
 * Public keys the backend signs pairing tickets with.
 *
 * Keys are fetched from `GET /mobile/pair-key`, cached for a day, and refreshed
 * on an unknown `kid` so a backend key rotation never needs a restart. A
 * malformed entry is skipped rather than failing every ticket.
 */
import { createPublicKey, type KeyObject } from 'node:crypto'
import { z } from 'zod'

const keySchema = z.object({
  kid: z.string().min(1).max(64),
  alg: z.string().optional(),
  publicKey: z.string().min(1).max(2048),
})

const responseSchema = z.object({
  code: z.number(),
  data: z.object({ keys: z.array(keySchema) }),
})

/** Failure raised while fetching or validating the signing keys. */
export class PairKeyError extends Error {
  /**
   * @param code - transport or protocol category; never contains key material.
   * @param message - human-readable failure.
   * @param options - HTTP status and the underlying error, when any.
   */
  constructor(
    readonly code: string,
    message: string,
    readonly options: { readonly httpStatus?: number; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PairKeyError'
  }
}

/** Resolver seam so tests and the redeemer can share one key lookup. */
export interface PairPublicKeys {
  publicKey(kid: string): Promise<KeyObject | undefined>
}

/** Options for {@link PairKeyCache}. */
export interface PairKeyCacheOptions {
  /** Origin plus optional path prefix, from `MioAccount.getBusinessBaseUrl()`. */
  readonly baseUrl: string
  /** Request deadline; defaults to 10 seconds. */
  readonly timeoutMs?: number
  /** How long a fetched key set stays authoritative; defaults to 24 hours. */
  readonly maxAgeMs?: number
  /** Clock, injectable for tests. */
  readonly now?: () => number
  /** Fetch implementation, injectable for tests. */
  readonly fetch?: typeof fetch
}

const API_PREFIX = '/mio/client/v1'

/** TTL'd cache of backend ticket-signing keys. */
export class PairKeyCache implements PairPublicKeys {
  private readonly url: string
  private readonly timeoutMs: number
  private readonly maxAgeMs: number
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private keys = new Map<string, KeyObject>()
  private fetchedAt = 0
  private inFlight: Promise<void> | undefined

  /** @param options - backend address, TTL, and transport overrides. */
  constructor(options: PairKeyCacheOptions) {
    this.url = `${options.baseUrl.replace(/\/$/u, '')}${API_PREFIX}/mobile/pair-key`
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.maxAgeMs = options.maxAgeMs ?? 86_400_000
    this.now = options.now ?? Date.now
    this.fetchImpl = options.fetch ?? fetch
  }

  /**
   * Look one key up, refreshing the cache when it is missing or stale.
   *
   * @param kid - key id from the ticket header.
   * @returns the Ed25519 public key, or `undefined` when the backend does not publish it.
   * @throws PairKeyError when the key set cannot be fetched or is invalid.
   */
  async publicKey(kid: string): Promise<KeyObject | undefined> {
    if (!this.keys.has(kid) || this.now() - this.fetchedAt > this.maxAgeMs) await this.refresh()
    return this.keys.get(kid)
  }

  private refresh(): Promise<void> {
    this.inFlight ??= this.fetchKeys().finally(() => { this.inFlight = undefined })
    return this.inFlight
  }

  private async fetchKeys(): Promise<void> {
    let response: Response
    try {
      response = await this.fetchImpl(this.url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new PairKeyError('NETWORK', 'pairing key request failed before a response arrived', { cause: error })
    }
    if (!response.ok) {
      throw new PairKeyError(`HTTP_${response.status}`, `pairing key request failed (HTTP ${response.status})`, {
        httpStatus: response.status,
      })
    }
    let parsed: unknown
    try {
      parsed = await response.json() as unknown
    } catch (error) {
      throw new PairKeyError('PROTOCOL', 'pairing key response is not JSON', {
        httpStatus: response.status,
        cause: error,
      })
    }
    const envelope = responseSchema.safeParse(parsed)
    if (!envelope.success || envelope.data.code !== 200) {
      throw new PairKeyError('PROTOCOL', 'pairing key response is invalid', {
        httpStatus: response.status,
        ...envelope.success ? {} : { cause: envelope.error },
      })
    }
    const keys = new Map<string, KeyObject>()
    for (const key of envelope.data.data.keys) {
      if (key.alg !== undefined && key.alg !== 'EdDSA') continue
      try {
        const parsedKey = createPublicKey({ key: Buffer.from(key.publicKey, 'base64url'), format: 'der', type: 'spki' })
        if (parsedKey.asymmetricKeyType !== 'ed25519') continue
        keys.set(key.kid, parsedKey)
      } catch {
        // One malformed published key must not disable the others.
        continue
      }
    }
    this.keys = keys
    this.fetchedAt = this.now()
  }
}
