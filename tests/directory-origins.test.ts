import { X509Certificate } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir, type NetworkInterfaceInfo } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createAddressReporter, lanOrigins, readTlsFingerprint, relayOrigin,
} from '../src/directory/origins.js'
import { createTestTlsChain } from './tls-fixtures.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function iface(address: string, options: { internal?: boolean, family?: 'IPv4' | 'IPv6' } = {}): NetworkInterfaceInfo {
  if (options.family === 'IPv6') {
    return {
      address,
      netmask: 'ffff:ffff:ffff:ffff::',
      family: 'IPv6',
      mac: '00:00:00:00:00:00',
      internal: options.internal ?? false,
      cidr: null,
      scopeid: 0,
    }
  }
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: options.internal ?? false,
    cidr: `${address}/24`,
  }
}

describe('LAN origins', () => {
  it('reports unicast IPv4 addresses with RFC 1918 first and drops unusable entries', () => {
    const origins = lanOrigins(3443, {
      lo: [iface('127.0.0.1', { internal: true })],
      eth0: [iface('192.168.1.20'), iface('169.254.10.2'), iface('fe80::1', { family: 'IPv6' })],
      wlan0: [iface('10.0.0.7'), iface('203.0.113.9')],
      eth1: [iface('192.168.1.20')],
    })

    expect(origins).toEqual([
      { url: 'https://192.168.1.20:3443', kind: 'lan', stable: false },
      { url: 'https://10.0.0.7:3443', kind: 'lan', stable: false },
      { url: 'https://203.0.113.9:3443', kind: 'lan', stable: false },
    ])
  })

  it('caps the report at five addresses and ignores an unusable port', () => {
    const table = {
      eth0: [
        iface('10.0.0.1'), iface('10.0.0.2'), iface('10.0.0.3'), iface('10.0.0.4'),
        iface('10.0.0.5'), iface('10.0.0.6'), iface('10.0.0.7'),
      ],
    }
    expect(lanOrigins(3443, table)).toHaveLength(5)
    expect(lanOrigins(0, table)).toEqual([])
    expect(lanOrigins(70_000, table)).toEqual([])
    expect(lanOrigins(1.5, table)).toEqual([])
  })
})

describe('relay origin', () => {
  it('accepts the backend HTTPS origin and normalizes a trailing slash', () => {
    expect(relayOrigin('https://dev-a1b2c3d4.relay.mauwork.test')).toEqual({
      url: 'https://dev-a1b2c3d4.relay.mauwork.test',
      kind: 'public',
      stable: true,
    })
    expect(relayOrigin('https://dev-a1b2c3d4.relay.mauwork.test/')).toEqual({
      url: 'https://dev-a1b2c3d4.relay.mauwork.test',
      kind: 'public',
      stable: true,
    })
  })

  it('drops non-HTTPS, credentialed, and decorated values', () => {
    expect(relayOrigin(undefined)).toBeUndefined()
    expect(relayOrigin('')).toBeUndefined()
    expect(relayOrigin('http://dev.relay.test')).toBeUndefined()
    expect(relayOrigin('https://user:pass@dev.relay.test')).toBeUndefined()
    expect(relayOrigin('https://dev.relay.test/?q=1')).toBeUndefined()
    expect(relayOrigin('not a url')).toBeUndefined()
  })
})

describe('TLS fingerprint', () => {
  it('reports the lowercase colon-free SHA-256 of the served leaf', async () => {
    const chain = createTestTlsChain()
    const directory = await mkdtemp(join(tmpdir(), 'mauwork-origins-'))
    roots.push(directory)
    const certFile = join(directory, 'server.pem')
    await writeFile(certFile, chain.leafCert)

    const expected = new X509Certificate(chain.leafCert).fingerprint256.replaceAll(':', '').toLowerCase()
    expect(await readTlsFingerprint(certFile)).toBe(expected)
    expect(await readTlsFingerprint(join(directory, 'missing.pem'))).toBe('')
    expect(await readTlsFingerprint(undefined)).toBe('')
  })
})

describe('address reporter', () => {
  it('combines the live listener, relay origin, and fingerprint', async () => {
    const chain = createTestTlsChain()
    const directory = await mkdtemp(join(tmpdir(), 'mauwork-origins-'))
    roots.push(directory)
    const certFile = join(directory, 'server.pem')
    await writeFile(certFile, chain.leafCert)

    const report = createAddressReporter({
      lanPort: () => 3443,
      certFile: () => certFile,
      relayPublicUrl: () => 'https://dev-a1b2c3d4.relay.mauwork.test',
    }, () => ({ eth0: [iface('192.168.1.20')] }))()

    expect(await report).toEqual({
      origins: [
        { url: 'https://192.168.1.20:3443', kind: 'lan', stable: false },
        { url: 'https://dev-a1b2c3d4.relay.mauwork.test', kind: 'public', stable: true },
      ],
      tlsFingerprint: new X509Certificate(chain.leafCert).fingerprint256.replaceAll(':', '').toLowerCase(),
    })
  })

  it('still reports the relay origin before the LAN listener is up', async () => {
    const report = createAddressReporter({
      lanPort: () => undefined,
      certFile: () => undefined,
      relayPublicUrl: () => 'https://dev-a1b2c3d4.relay.mauwork.test',
    }, () => ({ eth0: [iface('192.168.1.20')] }))()

    expect(await report).toEqual({
      origins: [{ url: 'https://dev-a1b2c3d4.relay.mauwork.test', kind: 'public', stable: true }],
      tlsFingerprint: '',
    })
  })

  it('registers with no addresses at all', async () => {
    const report = createAddressReporter({
      lanPort: () => undefined,
      certFile: () => undefined,
      relayPublicUrl: () => undefined,
    }, () => ({}))()

    expect(await report).toEqual({ origins: [], tlsFingerprint: '' })
  })
})
