import { spawn, type ChildProcess } from 'node:child_process'
import { generateKeyPairSync, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { request as httpsRequest } from 'node:https'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import type { TLSSocket } from 'node:tls'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { DirectoryRelay } from '../src/directory/directory-client.js'
import { FrpcSupervisor } from '../src/relay/frpc-supervisor.js'
import { createTestTlsChain } from './tls-fixtures.js'

const RELAY_DOMAIN = 'relay.mauwork.test'
const AUTH_TOKEN = 'relay-live-token'
const DEVICE_ID = 'relay-live-device'

interface FakeBackend {
  start(): Promise<number>
  close(): Promise<void>
}

interface FakeBackendModule {
  createFakeBackend(options: {
    port?: number
    stateFile?: string
    relayDomain?: string
    relayEndpoint?: string
  }): FakeBackend
}

interface RelayFacts {
  subdomain: string
  publicUrl: string
  endpoint: string
  lease: string
  leaseExpiresAt: number
}

interface LoginPayload {
  data: { accessToken: string }
}

interface RegisterPayload {
  data: { deviceId: string, relay: RelayFacts }
}

interface HeartbeatPayload {
  data: { known: boolean, relay: RelayFacts }
}

interface SidecarEntry {
  op: string
  verdict: 'accept' | 'reject' | 'error'
  reason: string | null
  user: string | null
  sub: string | null
}

// The relay chain needs real frps/frpc binaries and the server-side lease
// sidecar; a standalone checkout of this package skips the case instead of
// failing on missing infrastructure.
const fakeBackendFile = fileURLToPath(new URL('../../fake-backend/server.mjs', import.meta.url))
const sidecarFile = process.env.DSH_MOBILE_RELAY_SIDECAR
  ?? fileURLToPath(new URL('../../relay-poc/lease-sidecar.mjs', import.meta.url))
const frpsBinary = process.env.DSH_MOBILE_RELAY_FRPS ?? ''
const frpcBinary = process.env.DSH_MOBILE_RELAY_FRPC ?? ''
const fakeBackend: FakeBackendModule | undefined = existsSync(fakeBackendFile)
  ? await import(pathToFileURL(fakeBackendFile).href) as FakeBackendModule
  : undefined
const live = fakeBackend !== undefined && frpsBinary !== '' && frpcBinary !== ''
  && existsSync(frpsBinary) && existsSync(frpcBinary) && existsSync(sidecarFile)

const roots: string[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  await Promise.all(children.splice(0).map(async child => { await stopChild(child) }))
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mauwork-relay-live-'))
  roots.push(directory)
  return directory
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('no port assigned'))
        return
      }
      server.close(() => { resolvePort(address.port) })
    })
  })
}

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const connected = await new Promise<boolean>(resolveConnect => {
      const socket = connect(port, '127.0.0.1')
      socket.once('connect', () => { socket.destroy(); resolveConnect(true) })
      socket.once('error', () => { socket.destroy(); resolveConnect(false) })
    })
    if (connected) return
    await new Promise(wait => setTimeout(wait, 100))
  }
  throw new Error(`port ${String(port)} did not accept connections`)
}

async function waitFor<T>(probe: () => Promise<T | undefined> | T | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await probe()
    if (value !== undefined) return value
    await new Promise(wait => setTimeout(wait, 100))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function start(command: string, args: readonly string[], options: { cwd?: string, env?: NodeJS.ProcessEnv } = {}): ChildProcess {
  const child = spawn(command, [...args], { stdio: 'ignore', windowsHide: true, ...options })
  children.push(child)
  return child
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>(resolveExit => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolveExit() }, 3_000)
    timer.unref()
    child.once('exit', () => { clearTimeout(timer); resolveExit() })
    child.kill()
  })
}

async function sidecarEntries(file: string): Promise<SidecarEntry[]> {
  const text = await readFile(file, 'utf8').catch(() => '')
  const entries: SidecarEntry[] = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      entries.push(JSON.parse(line) as SidecarEntry)
    } catch {
      // The sidecar appends while this reads; a torn last line is retried.
      break
    }
  }
  return entries
}

function acceptCount(entries: readonly SidecarEntry[]): number {
  return entries.filter(entry => entry.op === 'NewProxy' && entry.verdict === 'accept').length
}

async function login(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/mio/client/v1/auth/login/sms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mobile: '13800000003', smsCode: '123456' }),
  })
  const payload = await response.json() as LoginPayload
  return payload.data.accessToken
}

async function registerDevice(baseUrl: string, token: string): Promise<RelayFacts> {
  const keys = generateKeyPairSync('ed25519')
  const relayPublicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  const response = await fetch(`${baseUrl}/mio/client/v1/mobile/devices/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      deviceId: DEVICE_ID,
      name: '中继链路测试机',
      platform: 'win32',
      clientVersion: '0.0.0-live',
      origins: [{ url: 'https://192.168.1.23:3443', kind: 'lan', stable: false }],
      tlsFingerprint: 'sha256:live',
      relayPublicKey,
    }),
  })
  const payload = await response.json() as RegisterPayload
  return payload.data.relay
}

async function heartbeat(baseUrl: string, token: string): Promise<RelayFacts> {
  const response = await fetch(`${baseUrl}/mio/client/v1/mobile/devices/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ deviceId: DEVICE_ID }),
  })
  const payload = await response.json() as HeartbeatPayload
  if (!payload.data.known) throw new Error('fake backend forgot the device')
  return payload.data.relay
}

function relayOf(facts: RelayFacts): DirectoryRelay {
  return {
    subdomain: facts.subdomain,
    publicUrl: facts.publicUrl,
    endpoint: facts.endpoint,
    lease: facts.lease,
    leaseExpiresAt: facts.leaseExpiresAt,
  }
}

/**
 * Flip one real data bit of the JWS signature so verification fails.
 * @param token - compact JWS.
 * @returns tampered JWS.
 */
function tamperSignature(token: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const parts = token.split('.')
  const signature = parts[2]
  if (signature === undefined || signature.length <= 20) throw new Error('unexpected JWS signature')
  const index = 20
  const flipped = alphabet[alphabet.indexOf(signature[index]!) ^ 1] ?? 'A'
  parts[2] = signature.slice(0, index) + flipped + signature.slice(index + 1)
  return parts.join('.')
}

function probeRelay(port: number, servername: string): Promise<{ body: string, fingerprint: string }> {
  return new Promise((resolveProbe, rejectProbe) => {
    const request = httpsRequest({
      host: '127.0.0.1',
      port,
      servername,
      rejectUnauthorized: false,
      path: '/',
      timeout: 5_000,
    }, (response) => {
      let body = ''
      response.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
      response.on('end', () => {
        // frps forwards the origin's TLS bytes, so the peer certificate is the
        // origin leaf, not one minted by the relay.
        const certificate = (request.socket as TLSSocket | null)?.getPeerCertificate()
        resolveProbe({
          body,
          fingerprint: certificate?.raw === undefined ? '' : new X509Certificate(certificate.raw).fingerprint256,
        })
      })
    })
    request.on('timeout', () => { request.destroy(new Error('relay probe timed out')) })
    request.on('error', rejectProbe)
    request.end()
  })
}

async function probeRejects(port: number, servername: string): Promise<true | undefined> {
  return probeRelay(port, servername).then(() => undefined, () => true)
}

describe.skipIf(!live)('relay supervisor against real frps/frpc', () => {
  it('connects with a signed lease, renews it, and recovers from a rejected lease', async () => {
    if (fakeBackend === undefined) throw new Error('fake backend unavailable')
    const home = await root()
    const controlPort = await freePort()
    const backend = fakeBackend.createFakeBackend({
      port: 0,
      stateFile: join(home, 'backend-state.json'),
      relayDomain: RELAY_DOMAIN,
      relayEndpoint: `127.0.0.1:${String(controlPort)}`,
    })
    const backendPort = await backend.start()
    const baseUrl = `http://127.0.0.1:${String(backendPort)}`
    const token = await login(baseUrl)
    const initial = await registerDevice(baseUrl, token)
    expect(initial.endpoint).toBe(`127.0.0.1:${String(controlPort)}`)

    const vhostPort = await freePort()
    const sidecarPort = await freePort()
    const originPort = await freePort()
    const sidecarLog = join(home, 'sidecar.jsonl')

    const chain = createTestTlsChain({ dnsNames: [`${initial.subdomain}.${RELAY_DOMAIN}`] })
    const originFingerprint = new X509Certificate(chain.leafCert).fingerprint256
    const origin = createHttpsServer({ cert: chain.leafCert, key: chain.leafKey }, (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('origin-ok')
    })
    await new Promise<void>(resolveListen => { origin.listen(originPort, '127.0.0.1', resolveListen) })

    const frpsConfig = join(home, 'frps.toml')
    await writeFile(frpsConfig, [
      'bindAddr = "127.0.0.1"',
      `bindPort = ${String(controlPort)}`,
      `vhostHTTPSPort = ${String(vhostPort)}`,
      '',
      `log.to = ${JSON.stringify(join(home, 'frps.log'))}`,
      'log.level = "info"',
      'log.maxDays = 1',
      '',
      'auth.method = "token"',
      `auth.token = ${JSON.stringify(AUTH_TOKEN)}`,
      '',
      '[[httpPlugins]]',
      'name = "lease-sidecar"',
      `addr = "127.0.0.1:${String(sidecarPort)}"`,
      'path = "/handler"',
      'ops = ["Login", "NewProxy", "NewUserConn"]',
      '',
    ].join('\n'), 'utf8')

    start(frpsBinary, ['-c', frpsConfig], { cwd: home })
    start(process.execPath, [sidecarFile], {
      cwd: home,
      env: {
        ...process.env,
        SIDECAR_PORT: String(sidecarPort),
        LEASE_KEYS_URL: `${baseUrl}/mio/client/v1/mobile/relay-key`,
        RELAY_DOMAIN,
        LOG_FILE: sidecarLog,
      },
    })
    await waitForPort(controlPort, 10_000)
    await waitForPort(sidecarPort, 10_000)

    const transitions: boolean[] = []
    const errors: string[] = []
    const supervisor = new FrpcSupervisor({
      command: [frpcBinary],
      configPath: join(home, 'relay', 'frpc.toml'),
      logFile: join(home, 'relay', 'frpc.log'),
      localTarget: () => ({ host: '127.0.0.1', port: originPort }),
      authToken: AUTH_TOKEN,
      pollIntervalMs: 300,
      restartBaseMs: 300,
      restartMaxMs: 2_000,
      stallMs: 30_000,
      onConnected: (connected) => { transitions.push(connected) },
      onError: (error, context) => { errors.push(`${context}: ${String(error)}`) },
    })

    const servername = `${initial.subdomain}.${RELAY_DOMAIN}`
    try {
      await supervisor.update(relayOf(initial), DEVICE_ID)
      await waitFor(() => transitions.includes(true) ? true : undefined, 30_000, 'relay connection')
      const firstAccept = await waitFor(
        async () => (await sidecarEntries(sidecarLog)).find(entry => entry.op === 'NewProxy' && entry.verdict === 'accept'),
        20_000, 'accepted NewProxy')
      expect(firstAccept).toMatchObject({ user: DEVICE_ID, sub: initial.subdomain })

      const firstProbe = await probeRelay(vhostPort, servername)
      expect(firstProbe.body).toBe('origin-ok')
      expect(firstProbe.fingerprint).toBe(originFingerprint)
      const acceptsBeforeRenewal = acceptCount(await sidecarEntries(sidecarLog))

      // The fake backend stamps the lease with a second-resolution `iat`, so
      // wait out the current second before asking for a distinguishable lease.
      await new Promise(wait => setTimeout(wait, 1_100))
      const renewed = await heartbeat(baseUrl, token)
      expect(renewed.lease).not.toBe(initial.lease)
      await supervisor.update(relayOf(renewed), DEVICE_ID)
      await waitFor(
        async () => acceptCount(await sidecarEntries(sidecarLog)) > acceptsBeforeRenewal ? true : undefined,
        20_000, 'the renewed lease reaching the relay')
      const renewedProbe = await probeRelay(vhostPort, servername)
      expect(renewedProbe.body).toBe('origin-ok')

      await supervisor.update({ ...relayOf(renewed), lease: tamperSignature(renewed.lease) }, DEVICE_ID)
      const rejected = await waitFor(
        async () => (await sidecarEntries(sidecarLog)).find(entry => entry.verdict === 'reject'),
        20_000, 'rejected NewProxy')
      expect(rejected).toMatchObject({ op: 'NewProxy', reason: 'bad-signature', user: DEVICE_ID })
      await waitFor(() => errors.some(entry => entry.startsWith('status:')) ? true : undefined,
        20_000, 'the supervisor replacing the rejected proxy')
      await waitFor(() => probeRejects(vhostPort, servername), 20_000, 'the rejected domain going dark')

      await new Promise(wait => setTimeout(wait, 1_100))
      const recovered = await heartbeat(baseUrl, token)
      const acceptsBeforeRecovery = acceptCount(await sidecarEntries(sidecarLog))
      await supervisor.update(relayOf(recovered), DEVICE_ID)
      await waitFor(
        async () => acceptCount(await sidecarEntries(sidecarLog)) > acceptsBeforeRecovery ? true : undefined,
        30_000, 'the recovered lease reaching the relay')
      await waitFor(async () => (await probeRelay(vhostPort, servername)).body === 'origin-ok' ? true : undefined,
        20_000, 'the relay serving the origin again')
      expect(transitions.filter(connected => !connected).length).toBeGreaterThan(0)
      await waitFor(() => transitions.at(-1) === true ? true : undefined,
        20_000, 'the supervisor reporting the restored connection')
    } finally {
      await supervisor.stop()
      await new Promise<void>(resolveClose => { origin.close(() => { resolveClose() }) })
      await backend.close()
    }
  }, 120_000)
})
