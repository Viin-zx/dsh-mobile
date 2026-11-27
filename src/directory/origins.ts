/**
 * Addresses and TLS identity reported to the account directory (plan §11.5).
 *
 * Phones try LAN addresses before the relay and pin this computer by the leaf
 * fingerprint, so both must describe the same listener. Collection never fails
 * registration: an unreadable certificate becomes an empty fingerprint and a
 * listener that is not up yet contributes no LAN origins.
 */
import { X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import type { DeviceOrigin } from './directory-client.js'
import type { DirectoryAddressReport } from './registrar.js'

/** Plan §11.5 caps LAN candidates; more only lengthens failed phone attempts. */
const MAX_LAN_ORIGINS = 5

/** Live facts the reporter needs from the gateway and the registrar. */
export interface DirectoryGatewayFacts {
  /** HTTPS listener port, or `undefined` while it is not listening. */
  readonly lanPort: () => number | undefined
  /** PEM leaf path of the listener, or `undefined` when TLS is disabled. */
  readonly certFile: () => string | undefined
  /** Relay origin from the last registration, or `undefined` before the first. */
  readonly relayPublicUrl: () => string | undefined
}

/** Injectable interface table; matching `os.networkInterfaces()` keeps tests offline. */
export type InterfaceTable = Readonly<Record<string, readonly NetworkInterfaceInfo[] | undefined>>

/**
 * Rank one address for reporting.
 *
 * @param address - IPv4 dotted quad.
 * @returns `0` for RFC 1918, `1` for any other unicast address, `undefined` when unusable.
 */
function ipv4Rank(address: string): 0 | 1 | undefined {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || !parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255)) return undefined
  const [first, second] = parts as [number, number, number, number]
  if (first === 0 || first === 127 || (first === 169 && second === 254)) return undefined
  if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) return 0
  return 1
}

/**
 * Collect LAN origins for one listener port.
 *
 * @param port - HTTPS port the listener bound.
 * @param table - Interface table; defaults to the host's current table.
 * @returns up to five RFC 1918-first origins, in interface order within a rank.
 */
export function lanOrigins(port: number, table: InterfaceTable = networkInterfaces()): readonly DeviceOrigin[] {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return Object.freeze([])
  const candidates = new Map<string, { readonly address: string; readonly rank: 0 | 1 }>()
  for (const entries of Object.values(table)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      const rank = ipv4Rank(entry.address)
      if (rank === undefined || candidates.has(entry.address)) continue
      candidates.set(entry.address, { address: entry.address, rank })
    }
  }
  const ordered = [...candidates.values()].sort((left, right) => left.rank - right.rank)
  return Object.freeze(ordered.slice(0, MAX_LAN_ORIGINS).map(entry => Object.freeze({
    url: `https://${entry.address}:${String(port)}`,
    kind: 'lan' as const,
    stable: false,
  })))
}

/**
 * Validate the backend-issued relay origin.
 *
 * @param value - `relay.publicUrl` from the last registration.
 * @returns the public origin, or `undefined` when it is not a usable HTTPS address.
 */
export function relayOrigin(value: string | undefined): DeviceOrigin | undefined {
  if (value === undefined || value === '') return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    // A stored value can only be wrong after manual editing or a backend change;
    // advertising it would send phones to an address this computer never sees.
    return undefined
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '') {
    return undefined
  }
  const path = url.pathname.replace(/\/$/u, '')
  return Object.freeze({ url: `${url.origin}${path}`, kind: 'public', stable: true })
}

/**
 * Compute the SHA-256 fingerprint phones pin.
 *
 * @param certFile - PEM leaf path, or `undefined` when the listener has no TLS.
 * @returns lowercase colon-free fingerprint, or `''` when the file is unavailable.
 */
export async function readTlsFingerprint(certFile: string | undefined): Promise<string> {
  if (certFile === undefined) return ''
  try {
    const certificate = new X509Certificate(await readFile(certFile))
    return certificate.fingerprint256.replaceAll(':', '').toLowerCase()
  } catch {
    // Registration must still proceed without addresses; the next tick retries.
    return ''
  }
}

/**
 * Build the reporter handed to {@link DirectoryRegistrar}.
 *
 * @param facts - live gateway and relay getters.
 * @param table - interface table source, injectable for tests.
 * @returns a function producing every register/heartbeat address report.
 */
export function createAddressReporter(
  facts: DirectoryGatewayFacts,
  table: () => InterfaceTable = networkInterfaces,
): () => Promise<DirectoryAddressReport> {
  return async () => {
    const port = facts.lanPort()
    const origins = port === undefined ? [] : [...lanOrigins(port, table())]
    const relay = relayOrigin(facts.relayPublicUrl())
    if (relay !== undefined) origins.push(relay)
    return Object.freeze({
      origins: Object.freeze(origins),
      tlsFingerprint: await readTlsFingerprint(facts.certFile()),
    })
  }
}
