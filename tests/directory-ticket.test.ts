import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PairTicketExpectations } from '../src/directory/ticket.js'
import { verifyPairTicket } from '../src/directory/ticket.js'

const NOW = 1_763_000_000_000
const NOW_SECONDS = Math.floor(NOW / 1_000)

const backendKeys = generateKeyPairSync('ed25519')
const otherKeys = generateKeyPairSync('ed25519')

interface TicketOptions {
  readonly header?: Record<string, unknown>
  readonly claims?: Record<string, unknown>
  readonly key?: KeyObject
  readonly signature?: Buffer
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    tid: 'ticket-1',
    uid: 1001,
    hid: 'host-1',
    pid: 'phone-1',
    pk: 'phone-public-key',
    iat: NOW_SECONDS - 5,
    exp: NOW_SECONDS + 90,
    ...overrides,
  }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function ticket(options: TicketOptions = {}): string {
  const header = { alg: 'EdDSA', kid: 'k1', typ: 'JWT', ...options.header }
  const encodedHeader = encode(header)
  const encodedPayload = encode(options.claims ?? claims())
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii')
  const signature = options.signature ?? sign(null, signingInput, options.key ?? backendKeys.privateKey)
  return `${encodedHeader}.${encodedPayload}.${signature.toString('base64url')}`
}

function expectations(overrides: Partial<PairTicketExpectations> = {}): PairTicketExpectations {
  return {
    hostDeviceId: 'host-1',
    accountUserId: '1001',
    phoneDeviceId: 'phone-1',
    phonePublicKey: 'phone-public-key',
    now: NOW,
    keys: { publicKey: async kid => (kid === 'k1' ? backendKeys.publicKey : undefined) },
    ...overrides,
  }
}

async function verdict(token: string, overrides: Partial<PairTicketExpectations> = {}) {
  return verifyPairTicket(token, expectations(overrides))
}

function reasonOf(result: Awaited<ReturnType<typeof verdict>>): string {
  return result.ok ? 'accepted' : result.reason
}

describe('pairing ticket verification', () => {
  it('accepts a valid ticket and normalizes the numeric account id', async () => {
    const result = await verdict(ticket())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.claims).toEqual({
      v: 1,
      tid: 'ticket-1',
      uid: '1001',
      hid: 'host-1',
      pid: 'phone-1',
      pk: 'phone-public-key',
      iat: NOW_SECONDS - 5,
      exp: NOW_SECONDS + 90,
    })
  })

  it('accepts a string account id, including one matching a numeric ticket claim', async () => {
    const fromString = await verdict(ticket({ claims: claims({ uid: 'account-7' }) }), { accountUserId: 'account-7' })
    expect(fromString.ok).toBe(true)
    const numeric = await verdict(ticket({ claims: claims({ uid: 42 }) }), { accountUserId: '42' })
    expect(numeric.ok).toBe(true)
  })

  it('rejects an expired ticket', async () => {
    const result = await verdict(ticket({ claims: claims({ exp: NOW_SECONDS }) }))
    expect(reasonOf(result)).toBe('expired')
  })

  it('rejects a ticket issued too far in the future', async () => {
    const result = await verdict(ticket({ claims: claims({ iat: NOW_SECONDS + 121 }) }))
    expect(reasonOf(result)).toBe('issued-in-future')
  })

  it('honors a custom clock skew allowance', async () => {
    const result = await verdict(ticket({ claims: claims({ iat: NOW_SECONDS + 90 }) }), { maxSkewSeconds: 30 })
    expect(reasonOf(result)).toBe('issued-in-future')
    const allowed = await verdict(ticket({ claims: claims({ iat: NOW_SECONDS + 90 }) }), { maxSkewSeconds: 120 })
    expect(allowed.ok).toBe(true)
  })

  it('rejects an unknown key id', async () => {
    const result = await verdict(ticket({ header: { kid: 'k9' } }))
    expect(reasonOf(result)).toBe('unknown-kid')
  })

  it('treats a key fetch failure as an unknown key', async () => {
    const result = await verdict(ticket(), {
      keys: { publicKey: async () => { throw new Error('network down') } },
    })
    expect(reasonOf(result)).toBe('unknown-kid')
  })

  it('rejects a wrong algorithm, type, or missing key id', async () => {
    expect(reasonOf(await verdict(ticket({ header: { alg: 'HS256' } })))).toBe('bad-header')
    expect(reasonOf(await verdict(ticket({ header: { typ: 'JWS' } })))).toBe('bad-header')
    expect(reasonOf(await verdict(ticket({ header: { kid: '' } })))).toBe('bad-header')
  })

  it('rejects an unsupported ticket version', async () => {
    const result = await verdict(ticket({ claims: claims({ v: 2 }) }))
    expect(reasonOf(result)).toBe('bad-version')
  })

  it('rejects a ticket signed by another key', async () => {
    const result = await verdict(ticket({ key: otherKeys.privateKey }))
    expect(reasonOf(result)).toBe('bad-signature')
  })

  it('rejects a payload altered after signing', async () => {
    const [header, , signature] = ticket().split('.')
    if (header === undefined || signature === undefined) throw new Error('test ticket is malformed')
    const forged = Buffer.from(JSON.stringify(claims({ hid: 'other-host' })), 'utf8').toString('base64url')
    const result = await verdict(`${header}.${forged}.${signature}`)
    expect(reasonOf(result)).toBe('bad-signature')
  })

  it('rejects a ticket bound to another host, account, or phone', async () => {
    expect(reasonOf(await verdict(ticket(), { hostDeviceId: 'host-2' }))).toBe('wrong-host')
    expect(reasonOf(await verdict(ticket(), { accountUserId: '1002' }))).toBe('wrong-account')
    expect(reasonOf(await verdict(ticket(), { phoneDeviceId: 'phone-2' }))).toBe('phone-mismatch')
    expect(reasonOf(await verdict(ticket(), { phonePublicKey: 'other-key' }))).toBe('phone-mismatch')
  })

  it('rejects structurally unusable tokens', async () => {
    expect(reasonOf(await verdict(''))).toBe('malformed')
    expect(reasonOf(await verdict('only.two'))).toBe('malformed')
    expect(reasonOf(await verdict('a.b.c.d'))).toBe('malformed')
    expect(reasonOf(await verdict(`${encode('not-an-object')}.${encode({})}.c2ln`))).toBe('malformed')
    expect(reasonOf(await verdict('a'.repeat(8_193)))).toBe('malformed')
  })

  it('rejects tickets whose claims are missing or malformed', async () => {
    expect(reasonOf(await verdict(ticket({ claims: claims({ tid: '' }) })))).toBe('malformed')
    expect(reasonOf(await verdict(ticket({ claims: claims({ hid: 7 }) })))).toBe('malformed')
    expect(reasonOf(await verdict(ticket({ claims: claims({ uid: 1.5 }) })))).toBe('malformed')
    expect(reasonOf(await verdict(ticket({ claims: claims({ iat: 'now' }) })))).toBe('malformed')
    expect(reasonOf(await verdict(ticket({ claims: claims({ pk: '' }) })))).toBe('malformed')
  })
})
