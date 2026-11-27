import { describe, expect, it } from 'vitest'
import type { PhoneCredential } from '../src/directory/approvals.js'
import { ApprovalQueue } from '../src/directory/approvals.js'

const CREDENTIAL: PhoneCredential = {
  token: 'device-token',
  origin: 'https://127.0.0.1:3443',
  host: '127.0.0.1:3443',
}

function queue() {
  let now = 1_763_000_000_000
  let sequence = 0
  const approvals = new ApprovalQueue({
    timeoutMs: 60_000,
    now: () => now,
    createId: () => `approval-${++sequence}`,
  })
  return {
    approvals,
    advance(ms: number): void { now += ms },
    input(overrides: Partial<Parameters<ApprovalQueue['request']>[0]> = {}) {
      return {
        phoneDeviceId: 'phone-1',
        phoneName: 'Pixel 9',
        phonePublicKey: 'phone-key',
        ticketId: 'ticket',
        origin: 'https://192.168.1.20:3443',
        ...overrides,
      }
    },
  }
}

describe('approval queue', () => {
  it('queues requests oldest first and reports them pending', () => {
    const test = queue()
    const first = test.approvals.request(test.input())
    test.advance(1_000)
    const second = test.approvals.request(test.input({ phoneName: 'Tablet' }))

    expect(first?.id).toBe('approval-1')
    expect(second?.id).toBe('approval-2')
    expect(test.approvals.pending().map(request => request.phoneName)).toEqual(['Pixel 9', 'Tablet'])
    expect(test.approvals.outcome('approval-1')).toEqual({ status: 'pending' })
    expect(test.approvals.pendingRequest('approval-2')?.phoneName).toBe('Tablet')
  })

  it('delivers an approved credential exactly once', () => {
    const test = queue()
    const request = test.approvals.request(test.input())
    if (request === undefined) throw new Error('request was not queued')

    expect(test.approvals.approve(request.id, CREDENTIAL)).toBe(true)
    expect(test.approvals.approve(request.id, CREDENTIAL)).toBe(false)
    expect(test.approvals.outcome(request.id)).toEqual({ status: 'approved', credential: CREDENTIAL })
    expect(test.approvals.outcome(request.id)).toEqual({ status: 'approved' })
  })

  it('reports denied requests and refuses a second decision', () => {
    const test = queue()
    const request = test.approvals.request(test.input())
    if (request === undefined) throw new Error('request was not queued')

    expect(test.approvals.deny(request.id)).toBe(true)
    expect(test.approvals.deny(request.id)).toBe(false)
    expect(test.approvals.approve(request.id, CREDENTIAL)).toBe(false)
    expect(test.approvals.outcome(request.id)).toEqual({ status: 'denied' })
    expect(test.approvals.pending()).toHaveLength(0)
  })

  it('expires a pending request after the timeout', () => {
    const test = queue()
    const request = test.approvals.request(test.input())
    if (request === undefined) throw new Error('request was not queued')

    test.advance(60_000)
    expect(test.approvals.pendingRequest(request.id)).toBeUndefined()
    expect(test.approvals.approve(request.id, CREDENTIAL)).toBe(false)
    expect(test.approvals.outcome(request.id)).toEqual({ status: 'expired' })
  })

  it('drops settled entries after the retention window', () => {
    const test = queue()
    const request = test.approvals.request(test.input())
    if (request === undefined) throw new Error('request was not queued')
    test.approvals.deny(request.id)
    expect(test.approvals.outcome(request.id)).toEqual({ status: 'denied' })

    test.advance(10 * 60_000)
    expect(test.approvals.outcome(request.id)).toBeUndefined()
  })

  it('caps simultaneous pending requests at sixteen', () => {
    const test = queue()
    for (let index = 0; index < 16; index += 1) {
      expect(test.approvals.request(test.input())).toBeDefined()
    }
    expect(test.approvals.request(test.input())).toBeUndefined()
  })

  it('rejects a non-positive timeout', () => {
    expect(() => new ApprovalQueue({ timeoutMs: 0 })).toThrow(TypeError)
    expect(() => new ApprovalQueue({ timeoutMs: 1.5 })).toThrow(TypeError)
  })
})
