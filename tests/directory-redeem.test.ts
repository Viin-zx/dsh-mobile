import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ApprovalQueue, type PhoneCredential } from '../src/directory/approvals.js'
import type { KnownPhone } from '../src/directory/known-phones.js'
import type { PairPublicKeys } from '../src/directory/pair-key.js'
import type { IssuedPhoneCredential, KnownPhoneRegistry, RedeemDecision } from '../src/directory/redeem.js'
import { parseRedeemRequest, Redeemer } from '../src/directory/redeem.js'

const NOW = 1_763_000_000_000
const NOW_SECONDS = Math.floor(NOW / 1_000)

const backend = generateKeyPairSync('ed25519')
const phone = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const otherPhone = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const edPhone = generateKeyPairSync('ed25519')

function spki(publicKey: typeof phone.publicKey): string {
  return (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url')
}

const PHONE_KEY = spki(phone.publicKey)
const ORIGIN = 'https://192.168.1.20:3443'
const DEVICE_ID = 'd'.repeat(32)
const CREDENTIAL: PhoneCredential = {
  token: 'device-token',
  origin: ORIGIN,
  host: '192.168.1.20:3443',
}
const ISSUED: IssuedPhoneCredential = { ...CREDENTIAL, deviceId: DEVICE_ID }

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function ticket(overrides: Record<string, unknown> = {}): string {
  const header = encode({ alg: 'EdDSA', kid: 'k1', typ: 'JWT' })
  const payload = encode({
    v: 1,
    tid: 'ticket-1',
    uid: 1001,
    hid: 'host-1',
    pid: 'phone-1',
    pk: PHONE_KEY,
    iat: NOW_SECONDS - 5,
    exp: NOW_SECONDS + 90,
    ...overrides,
  })
  const input = Buffer.from(`${header}.${payload}`, 'ascii')
  return `${header}.${payload}.${sign(null, input, backend.privateKey).toString('base64url')}`
}

function body(
  token: string,
  overrides: Record<string, unknown> = {},
  signingKey: typeof phone.privateKey = phone.privateKey,
): Record<string, unknown> {
  const request = {
    ticket: token,
    phoneDeviceId: 'phone-1',
    phoneName: 'Pixel 9',
    phonePublicKey: PHONE_KEY,
    timestamp: NOW,
    ...overrides,
  }
  const digest = createHash('sha256').update(token, 'utf8').digest('hex')
  const message = Buffer.from(`${digest}|${String(request.phoneDeviceId)}|${String(request.timestamp)}`, 'utf8')
  return { ...request, signature: sign('sha256', message, signingKey).toString('base64url') }
}

function memoryRegistry(): KnownPhoneRegistry & { entries: Map<string, KnownPhone> } {
  const entries = new Map<string, KnownPhone>()
  const key = (phoneDeviceId: string, phonePublicKey: string): string => `${phoneDeviceId}\u0000${phonePublicKey}`
  return {
    entries,
    find: async (phoneDeviceId, phonePublicKey) => entries.get(key(phoneDeviceId, phonePublicKey)),
    remember: async entry => { entries.set(key(entry.phoneDeviceId, entry.phonePublicKey), entry) },
    forget: async (phoneDeviceId, phonePublicKey) => { entries.delete(key(phoneDeviceId, phonePublicKey)) },
  }
}

interface SetupOptions {
  requireApproval?: boolean
  issue?: (phoneName: string) => Promise<IssuedPhoneCredential>
  deviceActive?: (gatewayDeviceId: string) => boolean
  rememberFails?: boolean
}

function setup(options: SetupOptions = {}) {
  let now = NOW
  let approvalsCreated = 0
  const consumed = new Set<string>()
  const issued: string[] = []
  const rejected: string[] = []
  const errors: string[] = []
  const known = memoryRegistry()
  const approvals = new ApprovalQueue({
    timeoutMs: 60_000,
    now: () => now,
    createId: () => `approval-${++approvalsCreated}`,
  })
  const keys: PairPublicKeys = {
    publicKey: async kid => (kid === 'k1' ? backend.publicKey : undefined),
  }
  const redeemer = new Redeemer({
    keys,
    nonces: {
      consume: async (ticketId) => {
        if (consumed.has(ticketId)) return false
        consumed.add(ticketId)
        return true
      },
    },
    approvals,
    knownPhones: options.rememberFails
      ? { ...known, remember: async () => { throw new Error('disk full') } }
      : known,
    deviceActive: options.deviceActive ?? (() => true),
    requireApproval: () => options.requireApproval ?? false,
    hostDeviceId: () => 'host-1',
    accountUserId: async () => '1001',
    issueDevice: async (phoneName, origin) => {
      issued.push(phoneName)
      return options.issue === undefined
        ? { ...ISSUED, origin, host: new URL(origin).host }
        : options.issue(phoneName)
    },
    now: () => now,
    onRejected: reason => { rejected.push(reason) },
    onError: (error, context) => { errors.push(`${context}: ${String(error)}`) },
  })
  return {
    redeemer,
    approvals,
    issued,
    rejected,
    errors,
    known,
    advance(ms: number): void { now += ms },
  }
}

function rejectedReason(decision: RedeemDecision): string {
  if (decision.kind !== 'rejected') throw new Error(`expected a rejection, received ${decision.kind}`)
  return decision.reason
}

interface RedeemerOverrides {
  readonly hostDeviceId?: () => string | undefined
  readonly accountUserId?: () => Promise<string | undefined>
  readonly nonceOutcome?: () => Promise<boolean>
  readonly issueDevice?: (phoneName: string, origin: string) => Promise<IssuedPhoneCredential>
}

function makeRedeemer(overrides: RedeemerOverrides = {}): Redeemer {
  return new Redeemer({
    keys: { publicKey: async kid => (kid === 'k1' ? backend.publicKey : undefined) },
    nonces: { consume: overrides.nonceOutcome ?? (async () => true) },
    approvals: new ApprovalQueue({ timeoutMs: 60_000, now: () => NOW }),
    requireApproval: () => false,
    hostDeviceId: overrides.hostDeviceId ?? (() => 'host-1'),
    accountUserId: overrides.accountUserId ?? (async () => '1001'),
    issueDevice: overrides.issueDevice ?? (async (_phoneName, origin) => ({ ...ISSUED, origin, host: new URL(origin).host })),
    now: () => NOW,
  })
}

describe('directory request validation', () => {
  it('accepts a complete body and rejects unusable fields', () => {
    expect(parseRedeemRequest(body(ticket()))).toBeDefined()
    expect(parseRedeemRequest(undefined)).toBeUndefined()
    expect(parseRedeemRequest({})).toBeUndefined()
    const valid = body(ticket())
    expect(parseRedeemRequest({ ...valid, phoneName: '' })).toBeUndefined()
    expect(parseRedeemRequest({ ...valid, phoneName: 'x'.repeat(65) })).toBeUndefined()
    expect(parseRedeemRequest({ ...valid, timestamp: 1.5 })).toBeUndefined()
    expect(parseRedeemRequest({ ...valid, phoneDeviceId: '' })).toBeUndefined()
    expect(parseRedeemRequest({ ...valid, signature: '' })).toBeUndefined()
    expect(parseRedeemRequest({ ...valid, ticket: 'x'.repeat(8_193) })).toBeUndefined()
  })
})

describe('ticket redemption', () => {
  it('issues a credential directly when approval is not required', async () => {
    const test = setup()
    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    expect(decision).toEqual({ kind: 'granted', credential: CREDENTIAL })
    expect(test.issued).toEqual(['Pixel 9'])
    expect(test.rejected).toEqual([])
  })

  it('rejects a replayed ticket after the first redemption', async () => {
    const test = setup()
    expect((await test.redeemer.redeem(body(ticket()), ORIGIN)).kind).toBe('granted')
    expect(rejectedReason(await test.redeemer.redeem(body(ticket()), ORIGIN))).toBe('replay')
    expect(test.rejected).toEqual(['replay'])
    expect(test.issued).toHaveLength(1)
  })

  it('queues the phone when approval is required and issues on allow', async () => {
    const test = setup({ requireApproval: true })
    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    if (decision.kind !== 'pending') throw new Error(`expected pending, received ${decision.kind}`)
    expect(test.issued).toEqual([])
    expect(test.redeemer.approvalStatus(decision.approvalId)).toEqual({ status: 'pending' })

    expect(await test.redeemer.decide(decision.approvalId, true)).toBe('approved')
    expect(test.issued).toEqual(['Pixel 9'])
    expect(test.redeemer.approvalStatus(decision.approvalId)).toEqual({ status: 'approved', credential: CREDENTIAL })
    expect(test.redeemer.approvalStatus(decision.approvalId)).toEqual({ status: 'approved' })
  })

  it('reports a denial and forgets the decision afterwards', async () => {
    const test = setup({ requireApproval: true })
    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    if (decision.kind !== 'pending') throw new Error(`expected pending, received ${decision.kind}`)

    expect(await test.redeemer.decide(decision.approvalId, false)).toBe('denied')
    expect(test.redeemer.approvalStatus(decision.approvalId)).toEqual({ status: 'denied' })
    expect(await test.redeemer.decide(decision.approvalId, true)).toBe('missing')
  })

  it('expires a pending approval without issuing anything', async () => {
    const test = setup({ requireApproval: true })
    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    if (decision.kind !== 'pending') throw new Error(`expected pending, received ${decision.kind}`)

    test.advance(60_000)
    expect(test.redeemer.approvalStatus(decision.approvalId)).toEqual({ status: 'expired' })
    expect(await test.redeemer.decide(decision.approvalId, true)).toBe('missing')
    expect(test.issued).toEqual([])
  })

  it('turns an issuance failure during approval into a denial', async () => {
    const test = setup({
      requireApproval: true,
      issue: async () => { throw new Error('gateway unavailable') },
    })
    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    if (decision.kind !== 'pending') throw new Error(`expected pending, received ${decision.kind}`)

    expect(await test.redeemer.decide(decision.approvalId, true)).toBe('failed')
    expect(test.redeemer.approvalStatus(decision.approvalId)).toEqual({ status: 'denied' })
  })

  it('rejects the seventeenth pending approval', async () => {
    const test = setup({ requireApproval: true })
    for (let index = 0; index < 16; index += 1) {
      const decision = await test.redeemer.redeem(body(ticket({ tid: `ticket-${index}` })), ORIGIN)
      expect(decision.kind).toBe('pending')
    }
    const overflow = await test.redeemer.redeem(body(ticket({ tid: 'ticket-16' })), ORIGIN)
    expect(rejectedReason(overflow)).toBe('approval-queue-full')
  })

  it('rejects a stale request timestamp even with a valid phone signature', async () => {
    const test = setup()
    const decision = await test.redeemer.redeem(body(ticket(), { timestamp: NOW - 120_001 }), ORIGIN)
    expect(rejectedReason(decision)).toBe('stale-request')
  })

  it('rejects a phone signature made by another key', async () => {
    const test = setup()
    const decision = await test.redeemer.redeem(body(ticket(), {}, otherPhone.privateKey), ORIGIN)
    expect(rejectedReason(decision)).toBe('bad-phone-signature')
  })

  it('rejects a phone key that is not P-256', async () => {
    const test = setup()
    const edKey = (edPhone.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url')
    const decision = await test.redeemer.redeem(body(ticket({ pk: edKey }), { phonePublicKey: edKey }), ORIGIN)
    expect(rejectedReason(decision)).toBe('bad-phone-signature')
  })

  it('rejects tickets bound to another host, account, or phone', async () => {
    const wrongHost = makeRedeemer({ hostDeviceId: () => 'host-2' })
    expect(rejectedReason(await wrongHost.redeem(body(ticket()), ORIGIN))).toBe('wrong-host')

    const wrongAccount = makeRedeemer({ accountUserId: async () => 'someone-else' })
    expect(rejectedReason(await wrongAccount.redeem(body(ticket()), ORIGIN))).toBe('wrong-account')

    const wrongPhone = makeRedeemer()
    expect(rejectedReason(await wrongPhone.redeem(body(ticket(), { phoneDeviceId: 'phone-2' }), ORIGIN))).toBe('phone-mismatch')
  })

  it('reports unavailable dependencies without leaking a wire-level distinction', async () => {
    const noDevice = makeRedeemer({ hostDeviceId: () => undefined })
    expect(rejectedReason(await noDevice.redeem(body(ticket()), ORIGIN))).toBe('no-device')

    const signedOut = makeRedeemer({ accountUserId: async () => undefined })
    expect(rejectedReason(await signedOut.redeem(body(ticket()), ORIGIN))).toBe('signed-out')

    const accountDown = makeRedeemer({ accountUserId: async () => { throw new Error('down') } })
    expect(rejectedReason(await accountDown.redeem(body(ticket()), ORIGIN))).toBe('account-unavailable')

    const nonceDown = makeRedeemer({ nonceOutcome: async () => { throw new Error('disk full') } })
    expect(rejectedReason(await nonceDown.redeem(body(ticket()), ORIGIN))).toBe('nonce-unavailable')

    const issueDown = makeRedeemer({ issueDevice: async () => { throw new Error('gateway down') } })
    expect(rejectedReason(await issueDown.redeem(body(ticket()), ORIGIN))).toBe('issue-failed')
  })

  it('treats an unusable request body as malformed', async () => {
    const test = setup()
    expect(rejectedReason(await test.redeemer.redeem({}, ORIGIN))).toBe('malformed-request')
    expect(rejectedReason(await test.redeemer.redeem(null, ORIGIN))).toBe('malformed-request')
  })

  it('ignores approval ids that cannot exist', () => {
    const test = setup()
    expect(test.redeemer.approvalStatus('missing')).toBeUndefined()
    expect(test.redeemer.approvalStatus('')).toBeUndefined()
    expect(test.redeemer.approvalStatus(42)).toBeUndefined()
    expect(test.redeemer.approvalStatus('x'.repeat(129))).toBeUndefined()
  })
})

describe('accepted phone reuse', () => {
  const OLD_DEVICE_ID = 'c'.repeat(32)

  it('reissues a credential for an accepted phone without another approval', async () => {
    const test = setup({ requireApproval: true })
    await test.known.remember({
      phoneDeviceId: 'phone-1', phonePublicKey: PHONE_KEY, gatewayDeviceId: OLD_DEVICE_ID, approvedAt: NOW - 1_000,
    })

    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    expect(decision).toEqual({ kind: 'granted', credential: CREDENTIAL })
    expect(test.redeemer.approvalStatus('approval-1')).toBeUndefined()
    expect(await test.known.find('phone-1', PHONE_KEY)).toMatchObject({ gatewayDeviceId: DEVICE_ID })
  })

  it('requires approval again once the bound gateway device is gone', async () => {
    const test = setup({ requireApproval: true, deviceActive: () => false })
    await test.known.remember({
      phoneDeviceId: 'phone-1', phonePublicKey: PHONE_KEY, gatewayDeviceId: OLD_DEVICE_ID, approvedAt: NOW - 1_000,
    })

    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    expect(decision.kind).toBe('pending')
    expect(await test.known.find('phone-1', PHONE_KEY)).toBeUndefined()
  })

  it('records an operator-approved phone for later reuse', async () => {
    const test = setup({ requireApproval: true })
    const first = await test.redeemer.redeem(body(ticket()), ORIGIN)
    if (first.kind !== 'pending') throw new Error(`expected pending, received ${first.kind}`)
    expect(await test.redeemer.decide(first.approvalId, true)).toBe('approved')

    const second = await test.redeemer.redeem(body(ticket({ tid: 'ticket-2' })), ORIGIN)
    expect(second).toEqual({ kind: 'granted', credential: CREDENTIAL })
    expect(test.issued).toEqual(['Pixel 9', 'Pixel 9'])
  })

  it('grants even when the binding cannot be persisted', async () => {
    const test = setup({ rememberFails: true })
    const decision = await test.redeemer.redeem(body(ticket()), ORIGIN)
    expect(decision).toEqual({ kind: 'granted', credential: CREDENTIAL })
    expect(test.errors.join('\n')).toContain('known-phone-remember')
  })
})
