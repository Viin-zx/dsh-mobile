import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { HostCredentialRecord, HostCredentials } from '../src/directory/host-seams.js'
import { parseRelayKeyPayload, RELAY_KEY_RECORD, resolveRelayKey } from '../src/directory/relay-key.js'

function memoryCredentials() {
  const records = new Map<string, HostCredentialRecord>()
  const credentials: HostCredentials = {
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
  }
  return { credentials, records }
}

function signSample(privateKey: string): { signature: Buffer, publicKey: ReturnType<typeof createPublicKey> } {
  const key = createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), format: 'der', type: 'pkcs8' })
  return { signature: sign(null, Buffer.from('challenge'), key), publicKey: createPublicKey(key) }
}

describe('relay key', () => {
  it('creates an Ed25519 key, stores it as a grant record, and reuses it', async () => {
    const { credentials, records } = memoryCredentials()
    const first = await resolveRelayKey(credentials)

    expect(first.persisted).toBe(true)
    const record = records.get(RELAY_KEY_RECORD)
    expect(record?.kind).toBe('grant')
    expect(parseRelayKeyPayload(record?.payload)).toEqual({
      version: 1,
      publicKey: first.publicKey,
      privateKey: first.privateKey,
    })
    const { signature, publicKey } = signSample(first.privateKey)
    expect(verify(null, Buffer.from('challenge'), publicKey, signature)).toBe(true)

    const second = await resolveRelayKey(credentials)
    expect(second).toEqual(first)
  })

  it('replaces a malformed record instead of trusting it', async () => {
    const { credentials, records } = memoryCredentials()
    records.set(RELAY_KEY_RECORD, { kind: 'grant', payload: { version: 1, publicKey: 'nope', privateKey: 'nope' } })
    const key = await resolveRelayKey(credentials)
    expect(key.persisted).toBe(true)
    expect(parseRelayKeyPayload(records.get(RELAY_KEY_RECORD)?.payload)).toEqual({
      version: 1,
      publicKey: key.publicKey,
      privateKey: key.privateKey,
    })
  })

  it('falls back to a process-local key without the credential seam', async () => {
    const first = await resolveRelayKey(undefined)
    const second = await resolveRelayKey(undefined)
    expect(first.persisted).toBe(false)
    expect(second.persisted).toBe(false)
    expect(first.publicKey).not.toBe(second.publicKey)
  })

  it('reports a storage failure and still resolves a key', async () => {
    const errors: unknown[] = []
    const credentials: HostCredentials = {
      modifyRecord: async () => { throw new Error('read-only credentials') },
    }
    const key = await resolveRelayKey(credentials, { onPersistenceError: error => errors.push(error) })
    expect(key.persisted).toBe(false)
    expect(errors).toHaveLength(1)
  })

  it('rejects a mismatched public half and unknown versions', () => {
    expect(parseRelayKeyPayload({ version: 1, publicKey: 'AAAA', privateKey: 'AAAA' })).toBeUndefined()
    expect(parseRelayKeyPayload({ version: 2, publicKey: 'a', privateKey: 'b' })).toBeUndefined()
    expect(parseRelayKeyPayload(undefined)).toBeUndefined()
  })
})
