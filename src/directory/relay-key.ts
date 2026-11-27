/**
 * Ed25519 key pair identifying this computer to the self-hosted relay.
 *
 * The private key lives only in the Host credential-record seam, never in
 * `directory.json`; the public half is reported to the backend on registration
 * and listed in `directory.json` so a replaced record forces a re-registration.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import type { HostCredentialRecord, HostCredentials } from './host-seams.js'

/** Record address inside the credentials seam; the scope is this plugin's registered name. */
export const RELAY_KEY_RECORD = 'dsh-mobile/relay-key'

/** Relay key material plus whether the private half survived to the credentials seam. */
export interface RelayKey {
  /** base64url SPKI DER advertised as `relayPublicKey`. */
  readonly publicKey: string
  /** base64url PKCS#8 DER used for challenge signatures; never log or persist elsewhere. */
  readonly privateKey: string
  /** False when the key is process-local and will change on restart. */
  readonly persisted: boolean
}

/** Options for {@link resolveRelayKey}. */
export interface ResolveRelayKeyOptions {
  /** Credential record address; defaults to {@link RELAY_KEY_RECORD}. */
  readonly recordKey?: string
  /** Receives storage failures so the caller can log them; the key still resolves. */
  readonly onPersistenceError?: (error: unknown) => void
}

interface RelayKeyPayload {
  readonly version: 1
  readonly publicKey: string
  readonly privateKey: string
}

function encode(key: KeyObject, type: 'pkcs8' | 'spki'): string {
  return key.export({ format: 'der', type }).toString('base64url')
}

function createKeyPair(): RelayKeyPayload {
  const pair = generateKeyPairSync('ed25519')
  return { version: 1, publicKey: encode(pair.publicKey, 'spki'), privateKey: encode(pair.privateKey, 'pkcs8') }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Validate a stored payload and prove the halves belong together.
 *
 * @param value - decoded record payload.
 * @returns the payload, or `undefined` when any part is malformed or mismatched.
 */
export function parseRelayKeyPayload(value: unknown): RelayKeyPayload | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined
  const { publicKey, privateKey } = value
  if (typeof publicKey !== 'string' || publicKey.length === 0 || publicKey.length > 512) return undefined
  if (typeof privateKey !== 'string' || privateKey.length === 0 || privateKey.length > 2048) return undefined
  let privateObject: KeyObject
  try {
    privateObject = createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), format: 'der', type: 'pkcs8' })
  } catch {
    // Unparseable key material is treated as a missing record and replaced.
    return undefined
  }
  if (privateObject.asymmetricKeyType !== 'ed25519') return undefined
  if (encode(createPublicKey(privateObject), 'spki') !== publicKey) return undefined
  return { version: 1, publicKey, privateKey }
}

function payloadOf(record: HostCredentialRecord | undefined): RelayKeyPayload | undefined {
  if (record === undefined || record.kind !== 'grant') return undefined
  return parseRelayKeyPayload(record.payload)
}

/**
 * Read the stored relay key or create and store a fresh one.
 *
 * Storage failures never prevent registration: the returned key is then
 * process-local and the caller should report that it will rotate on restart.
 *
 * @param credentials - Host credential-record seam, or `undefined` when absent.
 * @param options - record address and persistence diagnostics.
 * @returns the key material to advertise and to sign challenges with.
 */
export async function resolveRelayKey(
  credentials: HostCredentials | undefined,
  options: ResolveRelayKeyOptions = {},
): Promise<RelayKey> {
  const recordKey = options.recordKey ?? RELAY_KEY_RECORD
  if (credentials !== undefined) {
    try {
      const record = await credentials.modifyRecord(recordKey, async current => {
        if (payloadOf(current) !== undefined) return undefined
        return { kind: 'grant', payload: createKeyPair() }
      })
      const payload = payloadOf(record)
      if (payload !== undefined) {
        return { publicKey: payload.publicKey, privateKey: payload.privateKey, persisted: true }
      }
    } catch (error) {
      options.onPersistenceError?.(error)
    }
  }
  const ephemeral = createKeyPair()
  return { publicKey: ephemeral.publicKey, privateKey: ephemeral.privateKey, persisted: false }
}
