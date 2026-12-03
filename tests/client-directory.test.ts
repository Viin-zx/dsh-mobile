import { describe, expect, it } from 'vitest'
import { directoryPhaseMessageKey, parseDirectoryStatus } from '../src/client-directory.js'
import { MOBILE_CONTROL_MESSAGES, type MobileControlLocale } from '../src/client-messages.js'

const LOCALES: readonly MobileControlLocale[] = ['en', 'it', 'zh']

/** Every key the 「手机连接」 page paints. */
const PAGE_KEYS = [
  'phoneLinkEntry', 'openPhoneLink', 'phoneLinkTitle', 'directoryIntro', 'directoryRequireApproval',
  'directoryPhaseDisabled', 'directoryPhaseWaitingAccount', 'directoryPhaseWaitingGateway',
  'directoryPhaseRegistering', 'directoryPhaseRelayConnecting', 'directoryPhaseOnline', 'directoryPhaseBackoff',
  'directoryPhaseRemoved', 'directoryPhaseBlocked', 'directoryPhaseUnknown', 'directoryReason',
  'directoryDeviceName', 'directorySubdomain', 'directoryPublicUrl', 'directoryRelay',
  'directoryRelayConnected', 'directoryRelayDisconnected', 'directoryOrigins',
  'directoryFingerprint', 'directoryLastHeartbeat', 'directoryRefresh',
  'directoryRenameTitle', 'directoryRenamePlaceholder', 'directoryRenameAction',
  'directoryRenameDone', 'directoryRenameInvalid',
  'directoryApprovalsTitle', 'directoryApprovalsEmpty', 'directoryApprovalMeta',
  'directoryAllow', 'directoryDeny', 'directoryAllowed', 'directoryDenied',
  'directoryApprovalFailed', 'directoryApprovalGone',
  'directoryReAdd', 'directoryReAddConfirm', 'directoryReAdded',
  'directoryLeave', 'directoryLeaveConfirm', 'directoryLeft', 'directoryUnavailable',
] as const

/** Phases the registrar publishes; each needs its own sentence. */
const PHASES = ['disabled', 'waiting-account', 'waiting-gateway', 'registering', 'relay-connecting', 'online', 'backoff', 'removed', 'blocked'] as const

function messages(locale: MobileControlLocale): Readonly<Record<string, string>> {
  return MOBILE_CONTROL_MESSAGES[locale] as Readonly<Record<string, string>>
}

describe('phone-link page payloads', () => {
  it('reads a full status snapshot', () => {
    const page = parseDirectoryStatus({
      available: true,
      requireApproval: true,
      status: {
        phase: 'online',
        reason: null,
        deviceId: 'device-1',
        deviceName: 'Studio',
        subdomain: 'dev-abcd1234',
        publicUrl: 'https://dev-abcd1234.relay.example',
        relayConnected: true,
        origins: [
          { url: 'https://192.168.1.20:3443', kind: 'lan', stable: false },
          { url: 'https://dev-abcd1234.relay.example', kind: 'public', stable: true },
        ],
        tlsFingerprint: 'abc123',
        lastHeartbeatAt: 1_763_000_000_000,
        retryAt: null,
      },
      approvals: [
        { id: 'approval-1', phoneDeviceId: 'phone-1', phoneName: 'Pixel 9', createdAt: 1_763_000_000_000, expiresAt: 1_763_000_060_000 },
      ],
    })

    expect(page.available).toBe(true)
    expect(page.requireApproval).toBe(true)
    expect(page.phase).toBe('online')
    expect(page.reason).toBeNull()
    expect(page.deviceId).toBe('device-1')
    expect(page.deviceName).toBe('Studio')
    expect(page.subdomain).toBe('dev-abcd1234')
    expect(page.publicUrl).toBe('https://dev-abcd1234.relay.example')
    expect(page.relayConnected).toBe(true)
    expect(page.origins.map(origin => origin.url)).toEqual([
      'https://192.168.1.20:3443',
      'https://dev-abcd1234.relay.example',
    ])
    expect(page.tlsFingerprint).toBe('abc123')
    expect(page.lastHeartbeatAt).toBe(1_763_000_000_000)
    expect(page.retryAt).toBeNull()
    expect(page.approvals).toEqual([
      { id: 'approval-1', phoneDeviceId: 'phone-1', phoneName: 'Pixel 9', createdAt: 1_763_000_000_000, expiresAt: 1_763_000_060_000 },
    ])
  })

  it('never trusts an unexpected payload shape', () => {
    const page = parseDirectoryStatus({
      available: 'yes',
      requireApproval: 1,
      status: { phase: 7, reason: 9, relayConnected: 'true', origins: 'lan', lastHeartbeatAt: 'soon' },
      approvals: 'none',
    })

    expect(page).toMatchObject({
      available: false,
      requireApproval: false,
      phase: '',
      reason: null,
      deviceId: '',
      deviceName: '',
      subdomain: '',
      publicUrl: '',
      relayConnected: false,
      origins: [],
      tlsFingerprint: '',
      lastHeartbeatAt: null,
      retryAt: null,
      approvals: [],
    })
  })

  it('drops malformed approval and origin entries', () => {
    const page = parseDirectoryStatus({
      status: {
        origins: [
          { url: 'https://192.168.1.20:3443', kind: 'lan', stable: false },
          { url: '', kind: 'lan', stable: false },
          { kind: 'lan' },
          'https://ignored.example',
          null,
        ],
      },
      approvals: [
        { id: 'approval-1', phoneDeviceId: 'phone-1', phoneName: 'Pixel', createdAt: 1, expiresAt: 2 },
        { id: '', phoneDeviceId: 'phone-2', phoneName: 'Empty', createdAt: 1, expiresAt: 2 },
        { id: 'approval-3', phoneDeviceId: 'phone-3', phoneName: 'No times' },
        { id: 'approval-4', phoneDeviceId: 'phone-4', phoneName: 'NaN', createdAt: Number.NaN, expiresAt: 2 },
        null,
      ],
    })

    expect(page.origins.map(origin => origin.url)).toEqual(['https://192.168.1.20:3443'])
    expect(page.approvals.map(approval => approval.id)).toEqual(['approval-1'])
  })

  it('keeps the reason only when the backend reports one', () => {
    expect(parseDirectoryStatus({ status: { phase: 'backoff', reason: 'network-unreachable', retryAt: 5 } }).reason).toBe('network-unreachable')
    expect(parseDirectoryStatus({ status: { phase: 'online', reason: '' } }).reason).toBeNull()
  })
})

describe('phone-link copy', () => {
  it('maps every registrar phase to its own message key', () => {
    const keys = PHASES.map(phase => directoryPhaseMessageKey(phase))
    expect(keys).toEqual([
      'directoryPhaseDisabled',
      'directoryPhaseWaitingAccount',
      'directoryPhaseWaitingGateway',
      'directoryPhaseRegistering',
      'directoryPhaseRelayConnecting',
      'directoryPhaseOnline',
      'directoryPhaseBackoff',
      'directoryPhaseRemoved',
      'directoryPhaseBlocked',
    ])
    for (const locale of LOCALES) {
      for (const key of keys) expect(messages(locale)[key]).toMatch(/\S/u)
    }
  })

  it('falls back to the unknown-phase sentence', () => {
    expect(directoryPhaseMessageKey('future-phase')).toBe('directoryPhaseUnknown')
    expect(directoryPhaseMessageKey('')).toBe('directoryPhaseUnknown')
  })

  it('defines every page key in each locale', () => {
    for (const locale of LOCALES) {
      for (const key of PAGE_KEYS) expect(messages(locale)[key], `${locale}:${key}`).toMatch(/\S/u)
    }
  })
})
