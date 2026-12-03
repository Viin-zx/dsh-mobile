import { Context, type Message } from '@deepseek-ai/cordis'
import type { WebRoute, WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { X509Certificate } from 'node:crypto'
import { createTestTlsChain } from './tls-fixtures.js'
import { createServer, request as requestHttp, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { request as requestHttps } from 'node:https'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect, type AddressInfo } from 'node:net'
import { checkServerIdentity, connect as connectTls } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generate } from 'selfsigned'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, type PluginConfig } from '../src/config.js'
import { JsonMobileAccessControlStore } from '../src/control.js'
import * as network from '../src/network.js'
import * as managedSetup from '../src/managed-setup.js'
import * as lanRebind from '../src/lan-rebind.js'
import { MobileAccessReconfigurationError } from '../src/control.js'
import { apply, inject, settleCleanupSteps, upstreamAuthenticatedUrl } from '../src/plugin.js'
import { DSH_MOBILE_VERSION, MINIMUM_ANDROID_APP_VERSION } from '../src/version.js'
import { DESKTOP_ADMIN_HEADER, DESKTOP_ADMIN_MARKER, WEB_ADMIN_HEADER, WEB_ADMIN_MARKER } from '../src/local-admin-host.js'
import { AccessController } from '../src/access.js'
import { SESSION_COOKIE } from '../src/http-security.js'
import { PushGatewayCoordinator, type PushGatewayOriginBinding } from '../src/mobile-push/gateway.js'
import { PushDelivery } from '../src/mobile-push/delivery.js'
import { PushRegistry, vapidFingerprint } from '../src/mobile-push/registry.js'
import { JsonPushStore } from '../src/mobile-push/store.js'
import { createVapidKeys } from '../src/mobile-push/sender.js'

const contexts: Context[] = []
const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all(contexts.splice(0).map(context => context.fiber.dispose()))
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function invoke(
  route: WebRoute,
  method: 'GET' | 'POST' | 'OPTIONS',
  path: string,
  body = '',
  hostHostname = '127.0.0.1',
  requestHeaders?: Record<string, string>,
  directPeer?: string,
  admittedPeer?: object,
): Promise<{ status: number; body: string }> {
  const server = createServer((request, response) => {
    // Controlled admission fixture; the transport itself remains on loopback.
    if (directPeer !== undefined) Object.defineProperty(request.socket, 'remoteAddress', { value: directPeer })
    void Reflect.apply(route.handler, route, [request, response, admittedPeer])
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as AddressInfo).port
  const authority = `${hostHostname}:${String(port)}`
  try {
    return await new Promise((resolve, reject) => {
      const request = requestHttp({
        host: '127.0.0.1',
        port,
        method,
        path,
        // Keep-alive sockets parked in the global agent hold loopback ports from
        // the same ephemeral range this fixture probes for the origin listener.
        agent: false,
        headers: {
          host: authority,
          ...(method === 'POST' ? {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          } : {}),
          ...(requestHeaders ?? (method === 'POST' ? {
            origin: `http://${authority}`,
            'sec-fetch-site': 'same-origin',
          } : {})),
        },
      }, (response) => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(Buffer.from(chunk)))
        response.on('end', () => resolve({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        }))
      })
      request.once('error', reject)
      if (body !== '') request.write(body)
      request.end()
    })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
}

async function mount(
  initiallyEnabled = false,
  webServerPort = 3080,
  config: Partial<PluginConfig> = {},
  requestRejection: ((request: IncomingMessage) => 401 | 403 | undefined) | 'admitted-peer' = () => 401,
  indexInjections: readonly { kind: string; text?: string }[] = [],
  pushHostAvailable = false,
  blockPushStoreDirectory = false,
  scopedPushHostServices = false,
  loaderMobileInjection = false,
  waitForPushRuntime = true,
  authenticationUrl?: (base: string) => string,
  directoryAccount?: unknown,
): Promise<{
  context: Context; route: WebRoute; command: CommandDefinition; upstreamBase: string | undefined; directory: string;
  pushProjectionDisposer: (() => void) | undefined; pushProjectionRegistered: Promise<void>;
  installPushHostServices: () => Promise<{ dispose: () => Promise<void>; projectionDisposer: () => void; registered: Promise<void> }>
}> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-plugin-'))
  temporaryDirectories.push(directory)
  if (blockPushStoreDirectory) await writeFile(join(directory, 'mobile-push'), 'not-a-directory')
  let route: WebRoute | undefined
  let command: CommandDefinition | undefined
  let upstreamBase: string | undefined
  let pushProjectionDisposer: (() => void) | undefined
  const context = new Context()
  contexts.push(context)
  context.provide('webServer', {
    port: webServerPort,
    collectIndexInjections: () => indexInjections,
    register(candidate: WebRoute) {
      route = candidate
      return () => { if (route === candidate) route = undefined }
    },
  } as WebServer)
  context.provide('commands', {
    register(definition: CommandDefinition) {
      command = definition
      return () => { if (command === definition) command = undefined }
    },
  } as never)
  if (directoryAccount !== undefined) context.provide('mioAccount', directoryAccount)
  context.provide('connection', (requestRejection === 'admitted-peer' ? {} : {
    authenticatedUrl(baseUrl: string) {
      upstreamBase = baseUrl
      return authenticationUrl === undefined ? `${baseUrl}/?token=test-launch-token` : authenticationUrl(baseUrl)
    },
    requestRejection,
  }) as never)
  let resolvePushProjectionRegistered!: () => void
  const pushProjectionRegistered = new Promise<void>(resolve => { resolvePushProjectionRegistered = resolve })
  let pushHostProviderSequence = 0
  const providePushHostServices = (hostContext: Context, projectionDisposer: () => void, onRegistered: () => void): void => {
    hostContext.provide('userQuestions', { pending: () => [] } as never)
    hostContext.provide('approval', {} as never)
    hostContext.provide('sessionProjections', {
      stateOf: () => undefined,
      snapshot: () => ({ asOfSeq: 0, values: {} }),
      register: () => {
        resolvePushProjectionRegistered()
        onRegistered()
        return projectionDisposer
      },
    } as never)
    hostContext.provide('sessionQuery', {
      observeSession: async () => ({ source: 'prepared', [Symbol.dispose]: () => undefined }),
    } as never)
    hostContext.provide('agents', { get: () => undefined, list: () => [], roots: () => [], isOwnedBy: () => false } as never)
  }
  const installPushHostServices = async (): Promise<{ dispose: () => Promise<void>; projectionDisposer: () => void; registered: Promise<void> }> => {
    let resolveRegistered!: () => void
    const registered = new Promise<void>(resolve => { resolveRegistered = resolve })
    const projectionDisposer = vi.fn()
    const providerFiber = context.plugin({
      name: `test-push-host-services-${++pushHostProviderSequence}`,
      apply: hostContext => providePushHostServices(hostContext, projectionDisposer, resolveRegistered),
    })
    await providerFiber
    pushProjectionDisposer = projectionDisposer
    return { dispose: () => providerFiber.dispose(), projectionDisposer, registered }
  }
  if (pushHostAvailable) {
    if (scopedPushHostServices) await installPushHostServices()
    else {
      const projectionDisposer = vi.fn()
      pushProjectionDisposer = projectionDisposer
      providePushHostServices(context, projectionDisposer, () => undefined)
    }
  }
  await context.plugin({ Config, inject: loaderMobileInjection ? ['webServer', 'connection'] : inject, apply }, {
    listenPort: 0,
    stateFile: join(directory, 'devices.json'),
    controlFile: join(directory, 'control.json'),
    customCssFile: join(directory, 'mobile.css'),
    customScriptFile: join(directory, 'mobile.js'),
    initiallyEnabled,
    tls: { mode: 'disabled' },
    ...config,
  })
  if (pushHostAvailable && !blockPushStoreDirectory && waitForPushRuntime) {
    const pushStatePath = join(directory, 'mobile-push', 'push-state.json')
    await vi.waitFor(async () => {
      const pushState = JSON.parse(await readFile(pushStatePath, 'utf8')) as { keys?: { fingerprint: string } }
      expect(pushState.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    })
  }
  if (route === undefined) throw new Error('plugin did not register its control route')
  if (command === undefined) throw new Error('plugin did not register its /mobile command')
  return {
    context, route, command, upstreamBase, directory, pushProjectionRegistered, installPushHostServices,
    get pushProjectionDisposer() { return pushProjectionDisposer },
  }
}

interface GatewayTestTrust { readonly ca: string; readonly hostname: string }

async function rejectGatewayPrompt(port: number, origin: string, trust?: GatewayTestTrust): Promise<number> {
  return new Promise((resolve, reject) => {
    const options = {
      host: '127.0.0.1', port, path: '/api/session/prompt', method: 'POST', agent: false as const,
      headers: { host: new URL(origin).host, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'content-length': '2' },
      ...(trust === undefined ? {} : {
        ca: trust.ca,
        checkServerIdentity: (_hostname: string, certificate: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(trust.hostname, certificate),
      }),
    }
    const request = (trust === undefined ? requestHttp : requestHttps)(options, response => {
      response.resume()
      response.once('error', reject)
      response.once('end', () => resolve(response.statusCode ?? 0))
    })
    request.once('error', reject)
    request.setTimeout(5_000, () => request.destroy(new Error('Owned rejection request timed out')))
    request.end('{}')
  })
}

async function overflowGatewayHeaders(port: number, origin: string, trust?: GatewayTestTrust): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = trust === undefined
      ? connect(port, '127.0.0.1')
      : connectTls({
          host: '127.0.0.1', port, ca: trust.ca,
          checkServerIdentity: (_hostname, certificate) => checkServerIdentity(trust.hostname, certificate),
        })
    const chunks: Buffer[] = []
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Owned parser rejection timed out')) }, 5_000)
    socket.on('data', chunk => { chunks.push(Buffer.from(chunk)) })
    socket.once('error', reject)
    socket.once('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')) })
    socket.once(trust === undefined ? 'connect' : 'secureConnect', () => {
      socket.write([
        'POST /api/session/prompt HTTP/1.1', `Host: ${new URL(origin).host}`,
        `X-Private: ${'prompt-private-header-secret-234'.repeat(1_000)}`,
        'Content-Length: 2', 'Connection: close', '', '{}',
      ].join('\r\n'))
    })
  })
}

function observePluginWarnings(context: Context): Message[] {
  const messages: Message[] = []
  context.logger.exporter({
    levels: { default: -1, 'dsh-mobile': 3 },
    export(message) { if (message.name === 'dsh-mobile' && message.type === 'warn') messages.push(message) },
  })
  return messages
}

async function assertGatewayDiagnosticComposition(
  messages: Message[], port: number, origin: string, trust?: GatewayTestTrust,
): Promise<void> {
  const before = messages.length
  expect(await rejectGatewayPrompt(port, origin, trust)).toBe(401)
  const overflow = await overflowGatewayHeaders(port, origin, trust)
  expect(overflow).toContain('HTTP/1.1 431 Request Header Fields Too Large')
  expect(overflow).toContain('{"error":"headers_too_large"}\n')
  const actual = messages.slice(before)
  expect(actual.filter(message => message.args[0] === 'auth failure %s')).toEqual([
    expect.objectContaining({ args: ['auth failure %s', JSON.stringify({
      kind: 'authorize', status: 401, method: 'POST', path: '/api/session/prompt',
      sessionCookie: false, csrfHeader: false, csrfCookies: 0, origin, site: 'same-origin',
    })] }),
  ])
  expect(actual.filter(message => message.args[0] === 'http failure %s')).toEqual([
    expect.objectContaining({ args: ['http failure %s', JSON.stringify({ kind: 'parser', status: 431, code: 'HPE_HEADER_OVERFLOW' })] }),
  ])
  expect(JSON.stringify(actual)).not.toContain('prompt-private-header-secret-234')
}

/** Sends protocol requests only to the owned loopback listener behind the selected Origin. */
async function nativeGatewayRequest(
  port: number,
  origin: string,
  path: string,
  data?: Record<string, string>,
  ca?: string,
  capability = 'installation-id',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = data === undefined ? undefined : JSON.stringify(data)
  return new Promise((resolve, reject) => {
    const request = (ca === undefined ? requestHttp : requestHttps)({ host: '127.0.0.1', port, path,
      ...(ca === undefined ? {} : { ca }),
      method: body === undefined ? 'GET' : 'POST', agent: false,
      headers: { host: new URL(origin).host,
        ...(capability === '' ? {} : { 'X-DSH-Mobile-Capabilities': capability }),
        ...(body === undefined ? {} : { origin, 'sec-fetch-site': 'same-origin',
          'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.once('error', reject)
      response.once('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Native response must be an object')
          resolve({ status: response.statusCode ?? 0, body: parsed as Record<string, unknown> })
        } catch (error) { reject(error) }
      })
    })
    request.setTimeout(5000, () => { request.destroy(new Error('Owned native request timed out')) })
    request.once('error', reject)
    request.end(body)
  })
}

async function mobileGatewayRequest(
  port: number,
  origin: string,
  path: string,
  options: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; cookie?: string; csrf?: string } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Record<string, unknown> }> {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body)
  return new Promise((resolve, reject) => {
    const request = requestHttp({
      host: '127.0.0.1', port, path, method: options.method ?? 'GET', agent: false,
      headers: {
        host: new URL(origin).host,
        origin,
        'sec-fetch-site': 'same-origin',
        ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
        ...(options.csrf === undefined ? {} : { 'x-dsh-mobile-csrf': options.csrf }),
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.once('error', reject)
      response.once('end', () => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Mobile Gateway response must be an object')
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: parsed as Record<string, unknown> })
        } catch (error) { reject(error) }
      })
    })
    request.setTimeout(5000, () => { request.destroy(new Error('Owned Mobile Gateway request timed out')) })
    request.once('error', reject)
    request.end(body)
  })
}

function responseString(body: Record<string, unknown>, field: string): string {
  const value = body[field]
  if (typeof value !== 'string') throw new Error(`Expected response field ${field}`)
  return value
}

async function nativePairFromRoute(
  route: WebRoute,
  mode: 'lan' | 'remote',
  port: number,
  origin: string,
  instanceId: string,
  ca?: string,
): Promise<Record<string, unknown>> {
  const discovery = await nativeGatewayRequest(port, origin, '/mobile-access/discovery', undefined, ca)
  expect(discovery.status).toBe(200)
  expect(discovery.body.instanceId).toBe(instanceId)
  expect(discovery.body).not.toHaveProperty('installationId')
  const pairing = await invoke(route, 'POST', `/api/mobile-access/${mode}/pairing/open`, '{}')
  expect(pairing.status).toBe(201)
  const opened = JSON.parse(pairing.body) as Record<string, unknown>
  const token = responseString(opened, 'token')
  expect(opened.appKey).toBe(`dsh1.${instanceId}.${token}`)
  const paired = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-pair', { token, label: 'Owned composition phone' }, ca)
  expect(paired.status).toBe(201)
  expect(Object.keys(paired.body).sort()).toEqual(['csrfToken', 'deviceExpiresAt', 'deviceId', 'deviceToken', 'installationId', 'instanceId', 'sessionExpiresAt', 'sessionToken'])
  expect(paired.body.instanceId).toBe(instanceId)
  return paired.body
}

async function checkNativeCredential(port: number, origin: string, token: string, instanceId: string, deviceId: string, installationId: string, ca?: string): Promise<void> {
  const probe = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-probe', { deviceToken: token }, ca)
  expect(probe.status).toBe(200)
  expect(Object.keys(probe.body).sort()).toEqual(['deviceExpiresAt', 'deviceId', 'installationId', 'instanceId'])
  expect(probe.body).toMatchObject({ instanceId, deviceId, installationId })
  const renewed = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-renew', { deviceToken: token }, ca)
  expect(renewed.status).toBe(200)
  expect(Object.keys(renewed.body).sort()).toEqual(['csrfToken', 'deviceId', 'installationId', 'instanceId', 'sessionExpiresAt', 'sessionToken'])
  expect(renewed.body).toMatchObject({ instanceId, deviceId, installationId })
}

async function managedSetupFile(upstreamOrigin: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-managed-plugin-'))
  temporaryDirectories.push(directory)
  const generated = await generate([{ name: 'commonName', value: 'DSH Mobile test CA' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    extensions: [{ name: 'basicConstraints', cA: true, critical: true }],
  })
  const caCertFile = join(directory, 'ca.pem')
  await writeFile(caCertFile, generated.cert)
  await writeFile(join(directory, 'ca-key.pem'), generated.private)
  const setupFile = join(directory, 'setup.json')
  await writeFile(setupFile, JSON.stringify({
    version: 2,
    networkInterface: 'unused-while-disabled',
    listenPort: 3443,
    upstreamOrigin,
    tls: {
      mode: 'managed',
      caCertFile,
      caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'server.pem'),
      keyFile: join(directory, 'server-key.pem'),
    },
  }))
  return setupFile
}

describe('managed LAN rebind HTTP route', () => {
  it('blocks enabling an uncertain configuration until an explicit successful rebind', async () => {
    const networks = [
      { name: 'unused-while-disabled', address: '10.0.0.5', cidr: '10.0.0.0/24' },
      { name: 'Ethernet', address: '10.1.0.5', cidr: '10.1.0.0/24' },
    ]
    vi.spyOn(managedSetup, 'availableLanNetworks').mockReturnValue(networks)
    vi.spyOn(managedSetup, 'selectLanNetwork').mockImplementation((_address, name) => {
      const selected = networks.find(item => name === undefined || item.name === name)
      if (selected === undefined) throw new Error('Unavailable interface')
      return selected
    })
    const setupFile = await managedSetupFile('http://127.0.0.1:3080')
    const mounted = await mount(false, 3080, { setupFile })
    const original = lanRebind.rebindManagedLan
    const change = vi.spyOn(lanRebind, 'rebindManagedLan').mockRejectedValue(new MobileAccessReconfigurationError(false, new Error('Owned recovery failure')))
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/lan/rebind', '{"networkInterface":"Ethernet"}')).status).toBe(500)
    const uncertain = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(JSON.parse(uncertain.body)).toMatchObject({ running: false, recoveryRequired: true })
    const enable = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/control', '{"running":true}')
    expect(enable.status).toBe(409)
    expect(enable.body).toContain('lan_rebind_recovery_required')
    change.mockImplementation(original)
    // Reapplying the original selection is allowed as an explicit recovery action.
    expect((await invoke(mounted.route, 'POST', '/api/mobile-access/lan/rebind', '{"networkInterface":"unused-while-disabled"}')).status).toBe(200)
    const restored = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(JSON.parse(restored.body)).toMatchObject({ running: false })
    expect(JSON.parse(restored.body)).not.toHaveProperty('recoveryRequired')
  })

  it('preserves stopped state and trusted networks through repeated changes and returns the current interface', async () => {
    const networks = [
      { name: 'unused-while-disabled', address: '10.0.0.5', cidr: '10.0.0.0/24' },
      { name: 'Ethernet', address: '10.1.0.5', cidr: '10.1.0.0/24' },
    ]
    vi.spyOn(managedSetup, 'availableLanNetworks').mockReturnValue(networks)
    vi.spyOn(managedSetup, 'preferredLanInterfaceNames').mockResolvedValue([])
    vi.spyOn(managedSetup, 'selectLanNetwork').mockImplementation((_address, name) => {
      const selected = networks.find(item => name === undefined || item.name === name)
      if (selected === undefined) throw new Error('Unavailable interface')
      return selected
    })
    const setupFile = await managedSetupFile('http://127.0.0.1:3080')
    const current = managedSetup.parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))
    await writeFile(setupFile, JSON.stringify({ ...current, extraAllowedCidrs: ['10.80.0.0/16'] }))
    const mounted = await mount(false, 3080, { setupFile })
    const caBefore = await readFile(current.tls.caCertFile, 'utf8')
    const path = '/api/mobile-access/lan/rebind'
    for (const name of ['Ethernet', 'unused-while-disabled', 'Ethernet']) {
      expect((await invoke(mounted.route, 'POST', path, JSON.stringify({ networkInterface: name }))).status).toBe(200)
      const saved = managedSetup.parseManagedSetup(JSON.parse(await readFile(setupFile, 'utf8')))
      expect(saved.networkInterface).toBe(name)
      expect(saved.extraAllowedCidrs).toEqual(['10.80.0.0/16'])
      expect(saved.tls).toEqual(current.tls)
      expect(await readFile(current.tls.caCertFile, 'utf8')).toBe(caBefore)
      const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
      expect(JSON.parse(status.body)).toMatchObject({ running: false, rebindSupported: true })
      const listed = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/networks')
      expect(JSON.parse(listed.body).currentInterface).toBe(name)
      expect((await invoke(mounted.route, 'POST', path, JSON.stringify({ networkInterface: name }))).status).toBe(409)
    }
    const invalid = await invoke(mounted.route, 'POST', path, JSON.stringify({ networkInterface: 'Ethernet', ignored: true }))
    expect(invalid.status).toBe(400)
    const foreign = await invoke(mounted.route, 'POST', path, '{"networkInterface":"Ethernet"}', '127.0.0.1',
      { origin: 'https://foreign.invalid', 'sec-fetch-site': 'cross-site' })
    expect(foreign.status).toBe(403)
    await writeFile(setupFile, '{broken configuration')
    const corrupt = await invoke(mounted.route, 'POST', path, '{"networkInterface":"unused-while-disabled"}')
    expect(corrupt.status).toBe(409)
    expect(corrupt.body).toContain('lan_rebind_configuration_invalid')
    expect(await readFile(setupFile, 'utf8')).toBe('{broken configuration')
  })
})

describe('upstream browser authentication', () => {
  const upstreamOrigin = new URL('http://127.0.0.1:3080')
  const withConnection = (connection: unknown): Context => ({ connection } as unknown as Context)

  it('keeps the launch-token URL a stock DSH connection returns', () => {
    const authenticatedUrl = upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: (baseUrl: string) => `${baseUrl}/?token=launch-token`,
    }), upstreamOrigin)
    expect(authenticatedUrl).toBe('http://127.0.0.1:3080/?token=launch-token')
  })

  it('reports no upstream URL when browser authentication is disabled, so the gateway proxies without a cookie', () => {
    // dsh-lan-access `noAuth: true` replaces `authenticatedUrl` with one that
    // returns the bare origin. Handing that URL to the gateway made its cookie
    // exchange reject every proxied route with `upstream_unavailable`.
    const authenticatedUrl = upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: (baseUrl: string) => baseUrl,
    }), upstreamOrigin)
    expect(authenticatedUrl).toBeUndefined()
  })

  it('reports no upstream URL when the connection service exposes no browser authentication', () => {
    expect(upstreamAuthenticatedUrl(withConnection(undefined), upstreamOrigin)).toBeUndefined()
    expect(upstreamAuthenticatedUrl(withConnection({}), upstreamOrigin)).toBeUndefined()
    expect(upstreamAuthenticatedUrl(withConnection({ authenticatedUrl: 'not-a-function' }), upstreamOrigin)).toBeUndefined()
  })

  it('reports no upstream URL when the connection service returns a malformed URL', () => {
    expect(upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: () => 'not a url',
    }), upstreamOrigin)).toBeUndefined()
  })

  const withEntryUrls = (urls: (base: string) => string[], connection?: unknown): Context => {
    const webServer = {}
    return {
      connection, webServer,
      emit(thisArg: unknown, event: string, base: string, entries: { url: string }[]) {
        if (thisArg === webServer && event === 'webserver/entry-url') {
          entries.push(...urls(base).map(url => ({ url, label: 'test provider', open: true })))
        }
      },
    } as unknown as Context
  }

  it('uses the scoped entry URL event and ignores invalid candidates even before a valid one', () => {
    const ctx = withEntryUrls(base => [
      'not a url', 'http://127.0.0.1:9999/?token=launch-token',
      `${base}/?other=value`, `${base}/?token=`, `${base}/not-root?token=wrong`,
      `${base}/?token=wrong#fragment`, 'http://user:pass@127.0.0.1:3080/?token=wrong',
      `${base}/?token=launch-token`,
    ])
    expect(upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toBe('http://127.0.0.1:3080/?token=launch-token')
  })

  it('does not silently downgrade to unauthenticated access if a modern entry listener throws', () => {
    const ctx = withEntryUrls(() => { throw new Error('provider unavailable') })
    expect(() => upstreamAuthenticatedUrl(ctx, upstreamOrigin)).toThrow('provider unavailable')
  })

  it('preserves a legacy provider decision when the event is also available', () => {
    const event = () => { throw new Error('event must not be called') }
    const withLegacy = (authenticatedUrl: (base: string) => string) => withEntryUrls(event, { authenticatedUrl })
    expect(upstreamAuthenticatedUrl(withLegacy(base => `${base}/?legacy=value`), upstreamOrigin))
      .toBe('http://127.0.0.1:3080/?legacy=value')
    expect(upstreamAuthenticatedUrl(withLegacy(base => base), upstreamOrigin)).toBeUndefined()
    expect(upstreamAuthenticatedUrl(withLegacy(() => 'invalid URL'), upstreamOrigin)).toBeUndefined()
  })

  it('does not swallow a failing connection service', () => {
    // Only parsing the returned URL is guarded. A broken connection service must
    // keep failing plugin activation instead of silently proxying unauthenticated.
    expect(() => upstreamAuthenticatedUrl(withConnection({
      authenticatedUrl: () => { throw new Error('connection unavailable') },
    }), upstreamOrigin)).toThrow('connection unavailable')
  })
})

describe('stock DSH lifecycle', () => {
  it('records real auth and HTTP parser failures through the LAN Gateway factory', async () => {
    const mounted = await mount(true)
    const messages = observePluginWarnings(mounted.context)
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    await assertGatewayDiagnosticComposition(messages, port, origin)
    await mounted.context.fiber.dispose()
    const log = await readFile(join(mounted.directory, 'logs', 'dsh-mobile.log'), 'utf8')
    expect(log).toContain('auth failure')
    expect(log).toContain('http failure')
    expect(log).toContain('HPE_HEADER_OVERFLOW')
    expect(log).not.toContain('prompt-private-header-secret-234')
  })

  it('loads only the LAN control state without composing a remote provider', async () => {
    const load = vi.spyOn(JsonMobileAccessControlStore.prototype, 'load')
    const disable = vi.spyOn(JsonMobileAccessControlStore.prototype, 'disableIfPresent')
    await mount(false)
    expect(load).toHaveBeenCalled()
    expect(disable).not.toHaveBeenCalled()
  })

  it('requires the WebServer, commands, and Connection services', () => {
    expect(inject).toEqual(['webServer', 'commands', 'connection'])
  })

  it('rejects late admin reads and writes after the plugin generation closes', async () => {
    const mounted = await mount()
    await mounted.context.fiber.dispose()
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(status.status).toBe(503)
    const saved = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/trusted-networks', JSON.stringify({ extraAllowedCidrs: ['10.80.0.0/24'] }))
    expect(saved.status).toBe(503)
  })

  it('exposes the loopback tunnel as managed-only and refuses a non-boolean value', async () => {
    // Fixed mode has no durable setup record to hold the switch, so the route reports
    // unsupported and every write is refused rather than silently ignored.
    const fixed = await mount()
    const read = await invoke(fixed.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body).supported).toBe(false)
    const write = await invoke(fixed.route, 'POST', '/api/mobile-access/lan/loopback-tunnel', JSON.stringify({ enabled: true }))
    expect(write.status).toBe(409)
  })

  it('saves the loopback tunnel opt-in and reports the pending restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-loopback-route-'))
    temporaryDirectories.push(directory)
    const setupFile = join(directory, 'setup.json')
    await writeFile(setupFile, JSON.stringify({
      version: 2, networkInterface: 'en0', listenPort: 3443, upstreamOrigin: 'http://127.0.0.1:3080',
      tls: { mode: 'managed', caCertFile: join(directory, 'ca.pem'), caKeyFile: join(directory, 'ca-key.pem'),
        certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem') },
    }))
    await managedSetup.ensureManagedCa({
      mode: 'managed', caCertFile: join(directory, 'ca.pem'), caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem'),
    })
    const managed = await mount(false, 3080, { setupFile })
    const before = JSON.parse((await invoke(managed.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')).body)
    expect(before).toMatchObject({ supported: true, enabled: false, listenPort: 3443, restartRequired: false })
    // A stringified boolean must not be accepted; the persisted flag decides a security boundary.
    const invalid = await invoke(managed.route, 'POST', '/api/mobile-access/lan/loopback-tunnel', JSON.stringify({ enabled: 'true' }))
    expect(invalid.status).toBe(400)
    const saved = await invoke(managed.route, 'POST', '/api/mobile-access/lan/loopback-tunnel', JSON.stringify({ enabled: true }))
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.body)).toMatchObject({ supported: true, enabled: true, restartRequired: true })
    const after = JSON.parse((await invoke(managed.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')).body)
    expect(after).toMatchObject({ enabled: true, restartRequired: true })
  })

  it('stores, reports and rejects the loopback tunnel port through the route', async () => {
    // Regression for a defect that shipped green: the route parsed only `enabled`, so the
    // port never reached the record and the payload could not report it. Asserting both the
    // write and the read is what makes removing either half fail.
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-loopback-port-'))
    temporaryDirectories.push(directory)
    const setupFile = join(directory, 'setup.json')
    const tls = {
      mode: 'managed' as const, caCertFile: join(directory, 'ca.pem'), caKeyFile: join(directory, 'ca-key.pem'),
      certFile: join(directory, 'cert.pem'), keyFile: join(directory, 'key.pem'),
    }
    await writeFile(setupFile, JSON.stringify({
      version: 2, networkInterface: 'en0', listenPort: 3443, upstreamOrigin: 'http://127.0.0.1:3080', tls,
    }))
    await managedSetup.ensureManagedCa(tls)
    const managed = await mount(false, 3080, { setupFile })
    const route = '/api/mobile-access/lan/loopback-tunnel'

    const before = JSON.parse((await invoke(managed.route, 'GET', route)).body)
    // Absent customisation reports the listener port, so the panel has a value to show.
    expect(before).toMatchObject({ supported: true, tunnelPort: 3443 })

    const saved = await invoke(managed.route, 'POST', route, JSON.stringify({ enabled: true, port: 6000 }))
    expect(saved.status).toBe(200)
    expect(JSON.parse(saved.body)).toMatchObject({ enabled: true, tunnelPort: 6000 })
    // The record is the security boundary, so assert what was persisted, not only the reply.
    const persisted = JSON.parse(await readFile(setupFile, 'utf8'))
    expect(persisted).toMatchObject({ loopbackTunnel: true, loopbackTunnelPort: 6000 })

    // Toggling without a port keeps the saved one instead of dropping back to the listener.
    const toggled = await invoke(managed.route, 'POST', route, JSON.stringify({ enabled: true }))
    expect(JSON.parse(toggled.body)).toMatchObject({ enabled: true, tunnelPort: 6000 })


    // After the restart that applies those values, re-saving them must not claim the listener
    // is stale again: the prompt is only honest when what it accepts actually changed.
    const restarted = await mount(false, 3080, { setupFile })
    const repeat = await invoke(restarted.route, 'POST', route, JSON.stringify({ enabled: true, port: 6000 }))
    expect(JSON.parse(repeat.body)).toMatchObject({ enabled: true, tunnelPort: 6000, restartRequired: false })
    // Changing only the port is a real change even though the switch stays on.
    const moved = await invoke(restarted.route, 'POST', route, JSON.stringify({ enabled: true, port: 7000 }))
    expect(JSON.parse(moved.body)).toMatchObject({ enabled: true, tunnelPort: 7000, restartRequired: true })
    for (const port of [0, 65536, 1.5, '6000', null]) {
      const rejected = await invoke(managed.route, 'POST', route, JSON.stringify({ enabled: true, port }))
      expect(rejected.status).toBe(400)
    }
  })

  it('rejects the loopback tunnel route once the plugin generation closes', async () => {
    const mounted = await mount()
    await mounted.context.fiber.dispose()
    const read = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/loopback-tunnel')
    expect(read.status).toBe(503)
  })

  it('continues ordered teardown after failures and aggregates them', async () => {
    const completed: string[] = []
    let failure: unknown
    try {
      await settleCleanupSteps([
        () => { completed.push('route') },
        async () => { completed.push('remote'); throw new Error('remote close failed') },
        async () => { completed.push('lan') },
        async () => { completed.push('extensions'); throw new Error('extension close failed') },
        () => { completed.push('builtin') },
      ])
    } catch (error) { failure = error }
    expect(completed).toEqual(['route', 'remote', 'lan', 'extensions', 'builtin'])
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(2)
  })

  it('keeps a loopback control route available while the LAN listener is stopped', async () => {
    const mounted = await mount()
    expect(mounted.route).toMatchObject({ kind: 'prefix', path: '/api/mobile-access' })
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/control')
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body)).toEqual({ running: false, rebindSupported: false })
    const diagnostics = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(diagnostics.status).toBe(200)
    expect(JSON.parse(diagnostics.body)).toMatchObject({
      version: 1,
      overall: expect.stringMatching(/^(?:ok|attention|error)$/),
      versions: { plugin: DSH_MOBILE_VERSION, minimumAndroidApp: MINIMUM_ANDROID_APP_VERSION },
      checks: expect.any(Array),
      report: expect.stringContaining('DSH Mobile 诊断报告'),
    })
  })

  it('follows the active WebServer port when no setup upstream is configured', async () => {
    const mounted = await mount(false, 43120)
    expect(mounted.upstreamBase).toBe('http://127.0.0.1:43120')
  })

  it('reports a live third-party remote boot conflict through the desktop diagnostic route', async () => {
    const mounted = await mount(false, 3080, {}, undefined, [
      { kind: 'script', text: '(function(){w["__DSH_REMOTE_CHANNEL_BOOT__"]=seat})();' },
    ])
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toMatchObject({
      checks: expect.arrayContaining([expect.objectContaining({ reason: 'competing-remote-channel', status: 'warning' })]),
    })
  })

  it('passes the admitted request Peer to newer index collectors without creating another Peer', async () => {
    const mounted = await mount()
    const peer = Object.freeze({ fixture: 'opaque request peer' })
    const admit = vi.fn(() => ({ peer }))
    Object.assign(mounted.context.get('connection')!, { admit })
    const collect = vi.fn((received?: object) => {
      if (received !== peer) throw new Error('Missing admitted Peer')
      return [{ kind: 'script', text: 'window.__DSH_REMOTE_CHANNEL_BOOT__=true' }]
    })
    Object.assign(mounted.context.webServer, { collectIndexInjections: collect })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(200)
    expect(admit).toHaveBeenCalledTimes(1)
    expect(collect).toHaveBeenCalledExactlyOnceWith(peer)
    expect(JSON.parse(response.body).checks).toContainEqual(expect.objectContaining({ reason: 'competing-remote-channel' }))
  })

  it('preserves a newer admission rejection instead of inspecting injections under a fabricated Peer', async () => {
    const mounted = await mount()
    Object.assign(mounted.context.get('connection')!, { admit: () => ({ rejection: 403 }) })
    const collect = vi.fn(() => [])
    Object.assign(mounted.context.webServer, { collectIndexInjections: collect })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(403)
    expect(collect).not.toHaveBeenCalled()
  })

  it('contains a failed optional script inspection without reporting no conflict or leaking its error', async () => {
    const mounted = await mount()
    Object.assign(mounted.context.webServer, { collectIndexInjections: () => { throw new Error('private hook data and token') } })
    const response = await invoke(mounted.route, 'GET', '/api/mobile-access/diagnostics')
    expect(response.status).toBe(200)
    const report = JSON.parse(response.body)
    expect(report.checks).toContainEqual(expect.objectContaining({ reason: 'plugin-inspection-unavailable', status: 'warning' }))
    expect(report.checks).toContainEqual(expect.objectContaining({ reason: 'versions-current' }))
    expect(response.body).not.toContain('private hook data')
  })

  it('allows a private LAN Host on the loopback desktop admin route', async () => {
    const mounted = await mount()
    const allowed = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.23')
    expect(allowed.status).toBe(200)
    expect(JSON.parse(allowed.body)).toMatchObject({ running: false })
  })

  it('binds optional push Host services across the scoped Loader boundary', async () => {
    const mounted = await mount(false, 3080, {}, () => 401, [], true, false, true, true)
    const pushState = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
      keys?: { fingerprint: string }
    }
    expect(pushState.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    expect(mounted.pushProjectionDisposer).toBeDefined()
    await mounted.context.fiber.dispose()
    expect(mounted.pushProjectionDisposer).toHaveBeenCalledTimes(1)
  })

  it('keeps an already-running Gateway attached across late Host and Registry readiness', async () => {
    const requestRejection = vi.fn(() => undefined)
    const mounted = await mount(true, 3080, {}, requestRejection, [], false, false, false, true)
    let releaseRegistryInit!: () => void
    const registryInitGate = new Promise<void>(resolve => { releaseRegistryInit = resolve })
    let registryInitStarted!: () => void
    const registryInitStartedPromise = new Promise<void>(resolve => { registryInitStarted = resolve })
    const originalInitialize = PushRegistry.prototype.initialize
    const initialize = vi.spyOn(PushRegistry.prototype, 'initialize').mockImplementation(async function (this: PushRegistry) {
      registryInitStarted()
      await registryInitGate
      return originalInitialize.call(this)
    })
    try {
      const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
      const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
      const port = Number(new URL(origin).port)
      const installationId = '11111111-1111-4111-8111-111111111111'
      const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}')
      expect(opened.status).toBe(201)
      const token = responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token')
      const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', {
        method: 'POST', body: { token, label: 'Late push composition test' },
      })
      expect(paired.status).toBe(201)
      const sessionCookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0] ?? '')
        .find(value => value.startsWith(`${SESSION_COOKIE}=`))
      if (sessionCookie === undefined) throw new Error('Owned Gateway pairing did not issue a session cookie')

      const before = await mobileGatewayRequest(port, origin, `/mobile-access/push/config?installationId=${encodeURIComponent(installationId)}`, { cookie: sessionCookie })
      expect(before.status).toBe(200)
      expect(before.body).toMatchObject({ available: false, installationId, status: 'disabled' })

      await mounted.installPushHostServices()
      await mounted.pushProjectionRegistered
      await registryInitStartedPromise
      const configPendingOnReadiness = mobileGatewayRequest(port, origin, `/mobile-access/push/config?installationId=${encodeURIComponent(installationId)}`, { cookie: sessionCookie })
      releaseRegistryInit()
      const after = await configPendingOnReadiness
      expect(initialize).toHaveBeenCalledTimes(1)
      expect(after.status).toBe(200)
      expect(after.body).toMatchObject({ available: true, installationId, status: 'disabled' })
      expect(after.body.publicKey).toMatch(/^[A-Za-z0-9_-]+$/u)
      expect(after.body.keyFingerprint).toMatch(/^[0-9a-f]{64}$/u)
    } finally {
      releaseRegistryInit()
      await mounted.context.fiber.dispose()
    }
  })

  it('drains push initialization before parent disposal and cannot resurrect the runtime', async () => {
    const mounted = await mount()
    let releaseRegistryInit!: () => void
    const registryInitGate = new Promise<void>(resolve => { releaseRegistryInit = resolve })
    let registryInitStarted!: () => void
    const registryInitStartedPromise = new Promise<void>(resolve => { registryInitStarted = resolve })
    const originalInitialize = PushRegistry.prototype.initialize
    const initialize = vi.spyOn(PushRegistry.prototype, 'initialize').mockImplementation(async function (this: PushRegistry) {
      registryInitStarted()
      await registryInitGate
      return originalInitialize.call(this)
    })
    const closeCoordinator = vi.spyOn(PushGatewayCoordinator.prototype, 'close')
    const closeDelivery = vi.spyOn(PushDelivery.prototype, 'close')
    const closeRegistry = vi.spyOn(PushRegistry.prototype, 'close')
    let disposed = false
    try {
      await mounted.installPushHostServices()
      await mounted.pushProjectionRegistered
      await registryInitStartedPromise
      const disposal = mounted.context.fiber.dispose().then(() => { disposed = true })
      await Promise.resolve()
      expect(disposed).toBe(false)
      releaseRegistryInit()
      await disposal

      expect(initialize).toHaveBeenCalledTimes(1)
      expect(closeCoordinator).not.toHaveBeenCalled()
      expect(closeDelivery).not.toHaveBeenCalled()
      expect(closeRegistry).toHaveBeenCalledTimes(1)
      expect(mounted.pushProjectionDisposer).toHaveBeenCalledTimes(1)
    } finally {
      releaseRegistryInit()
      if (!disposed) await mounted.context.fiber.dispose()
    }
  })

  it('drains replaced Host generation A before publishing generation B', async () => {
    const mounted = await mount(true)
    let releaseGenerationA!: () => void
    const generationAGate = new Promise<void>(resolve => { releaseGenerationA = resolve })
    let generationAStarted!: () => void
    const generationAStartedPromise = new Promise<void>(resolve => { generationAStarted = resolve })
    let generationBStarted!: () => void
    const generationBStartedPromise = new Promise<void>(resolve => { generationBStarted = resolve })
    const originalInitialize = PushRegistry.prototype.initialize
    const originalClose = PushRegistry.prototype.close
    const activeRegistries = new Set<PushRegistry>()
    let maxConcurrentRegistries = 0
    let initializeCount = 0
    const initialize = vi.spyOn(PushRegistry.prototype, 'initialize').mockImplementation(async function (this: PushRegistry) {
      const attempt = ++initializeCount
      activeRegistries.add(this)
      maxConcurrentRegistries = Math.max(maxConcurrentRegistries, activeRegistries.size)
      if (attempt === 1) {
        generationAStarted()
        await generationAGate
      } else if (attempt === 2) {
        generationBStarted()
      }
      return originalInitialize.call(this)
    })
    vi.spyOn(PushRegistry.prototype, 'close').mockImplementation(async function (this: PushRegistry) {
      try { await originalClose.call(this) } finally { activeRegistries.delete(this) }
    })
    const closeCoordinator = vi.spyOn(PushGatewayCoordinator.prototype, 'close')
    let resolveOriginAttached!: () => void
    const originAttached = new Promise<void>(resolve => { resolveOriginAttached = resolve })
    const originalAttachOrigin = PushGatewayCoordinator.prototype.attachOrigin
    const attachOrigin = vi.spyOn(PushGatewayCoordinator.prototype, 'attachOrigin').mockImplementation(function (
      this: PushGatewayCoordinator,
      binding: PushGatewayOriginBinding,
    ) {
      const detach = originalAttachOrigin.call(this, binding)
      resolveOriginAttached()
      return detach
    })
    let providerA: Awaited<ReturnType<typeof mounted.installPushHostServices>> | undefined
    let providerB: Awaited<ReturnType<typeof mounted.installPushHostServices>> | undefined
    try {
      providerA = await mounted.installPushHostServices()
      await providerA.registered
      await generationAStartedPromise
      const losingA = providerA.dispose()
      providerB = await mounted.installPushHostServices()
      releaseGenerationA()
      await losingA
      await providerB.registered
      await generationBStartedPromise
      await originAttached

      expect(initialize).toHaveBeenCalledTimes(2)
      expect(maxConcurrentRegistries).toBe(1)
      expect(activeRegistries.size).toBe(1)
      expect(providerA.projectionDisposer).toHaveBeenCalledTimes(1)
      expect(providerB.projectionDisposer).not.toHaveBeenCalled()
      expect(attachOrigin).toHaveBeenCalledTimes(1)
      expect(closeCoordinator).not.toHaveBeenCalled()

      await mounted.context.fiber.dispose()
      expect(closeCoordinator).toHaveBeenCalledTimes(1)
      expect(providerB.projectionDisposer).toHaveBeenCalledTimes(1)
      expect(activeRegistries.size).toBe(0)
    } finally {
      releaseGenerationA()
      if (providerB !== undefined) await providerB.dispose()
      if (providerA !== undefined) await providerA.dispose()
      await mounted.context.fiber.dispose()
    }
  })

  it('keeps ordinary Mobile active when optional push Host services are absent', async () => {
    const mounted = await mount()
    expect(mounted.command.name).toBe('mobile')
    const localControl = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(localControl.status).toBe(200)
    expect(JSON.parse(localControl.body)).toMatchObject({ running: false })
    await expect(readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([false, true])('checks saved push consent before logout without optional Host services (enabled=%s)', async enabled => {
    const mounted = await mount(true)
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const origin = responseString(JSON.parse(control.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}')
    const token = responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token')
    const paired = await mobileGatewayRequest(port, origin, '/mobile-access/auth/pair', { method: 'POST', body: { token } })
    expect(paired.status).toBe(201)
    const cookie = paired.headers['set-cookie']?.map(value => value.split(';', 1)[0] ?? '').join('; ')
    if (cookie === undefined) throw new Error('Owned logout fixture did not receive pairing cookies')
    const csrf = responseString(paired.body, 'csrfToken')
    const keys = createVapidKeys()
    const fingerprint = vapidFingerprint(keys)
    const store = new JsonPushStore(join(mounted.directory, 'mobile-push', 'push-state.json'))
    await store.save({
      version: 1, keys: { ...keys, fingerprint }, ownerGenerations: [], pending: [], receipts: [], references: [],
      registrations: [{
        scopeId: join(mounted.directory, 'devices.json'), deviceId: responseString(paired.body, 'deviceId'), origin,
        installationId: '11111111-1111-4111-8111-111111111111',
        subscription: { endpoint: 'https://web.push.apple.com/owned-logout-test', keys: { p256dh: keys.publicKey, auth: Buffer.alloc(16).toString('base64url') } },
        locale: 'en', preferences: { question: true, plan: true, approval: true, response: true, goal: true, failure: true },
        generation: 1, keyFingerprint: fingerprint, enabled, health: 'ready',
      }],
    })
    const result = await mobileGatewayRequest(port, origin, '/mobile-access/auth/logout', { method: 'POST', body: {}, cookie, csrf })
    expect(result.status).toBe(enabled ? 503 : 200)
    if (enabled) {
      expect(result.body).toEqual({ error: 'push_unavailable' })
      expect(result.headers['set-cookie']).toBeUndefined()
      const stillAuthenticated = await mobileGatewayRequest(port, origin, '/mobile-access/push/config?installationId=11111111-1111-4111-8111-111111111111', { cookie })
      expect(stillAuthenticated.status).toBe(200)
    } else expect(result.body).toEqual({ loggedOut: true })
    expect((await store.load()).registrations[0]?.enabled).toBe(enabled)
  })

  it('closes the single push runtime on normal plugin unload', async () => {
    vi.useFakeTimers()
    const closeCoordinator = vi.spyOn(PushGatewayCoordinator.prototype, 'close')
    const closeDelivery = vi.spyOn(PushDelivery.prototype, 'close')
    const closeRegistry = vi.spyOn(PushRegistry.prototype, 'close')
    try {
      const mounted = await mount(false, 3080, {}, () => 401, [], true)
      const pushState = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
        keys?: { fingerprint: string }
      }
      expect(pushState.keys?.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
      expect(mounted.pushProjectionDisposer).toBeDefined()

      await mounted.context.fiber.dispose()
      expect(closeCoordinator).toHaveBeenCalledTimes(1)
      expect(closeDelivery).toHaveBeenCalledTimes(1)
      expect(closeRegistry).toHaveBeenCalledTimes(1)
      expect(mounted.pushProjectionDisposer).toHaveBeenCalledTimes(1)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  it('resets the shared push key registry through the trusted Desktop route', async () => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, {}, requestRejection, [], true)
    const before = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
      keys?: { fingerprint: string }; registrations: unknown[]; pending: unknown[]; references: unknown[]
    }
    const response = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '127.0.0.1', {
      [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER, cookie: 'dsh-session=valid',
    })
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toEqual({ reset: true })
    const after = JSON.parse(await readFile(join(mounted.directory, 'mobile-push', 'push-state.json'), 'utf8')) as {
      keys?: { fingerprint: string }; registrations: unknown[]; pending: unknown[]; references: unknown[]
    }
    expect(after.keys?.fingerprint).not.toBe(before.keys?.fingerprint)
    expect(after.registrations).toEqual([])
    expect(after.pending).toEqual([])
    expect(after.references).toEqual([])
  })

  it('keeps Mobile controls alive when only push state initialization fails', async () => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, {}, requestRejection, [], true, true)

    expect(mounted.command).toBeDefined()
    const control = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(control.status).toBe(200)
    const reset = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '127.0.0.1', {
      [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER, cookie: 'dsh-session=valid',
    })
    expect(reset.status).toBe(503)
    expect(JSON.parse(reset.body)).toEqual({ error: 'push_unavailable' })
  })

  it('protects the explicit local push key reset with Desktop trust, exact confirmation, and bounded JSON', async () => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, {}, requestRejection)
    const path = '/api/mobile-access/push/reset'
    const marker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const valid = JSON.stringify({ confirm: 'reset-web-push' })

    const unmarked = await invoke(mounted.route, 'POST', path, valid, '127.0.0.1', { 'content-type': 'application/json' })
    expect(unmarked.status).toBe(403)
    const unauthenticated = await invoke(mounted.route, 'POST', path, valid, '127.0.0.1', marker)
    expect(unauthenticated.status).toBe(403)
    const wrongConfirmation = await invoke(mounted.route, 'POST', path, JSON.stringify({ confirm: true }), '127.0.0.1', {
      ...marker, cookie: 'dsh-session=valid',
    })
    expect(wrongConfirmation.status).toBe(400)
    const extraFields = await invoke(mounted.route, 'POST', path, JSON.stringify({ confirm: 'reset-web-push', installationId: 'attacker' }), '127.0.0.1', {
      ...marker, cookie: 'dsh-session=valid',
    })
    expect(extraFields.status).toBe(400)
    const validButUnavailable = await invoke(mounted.route, 'POST', path, valid, '127.0.0.1', {
      ...marker, cookie: 'dsh-session=valid',
    })
    expect(validButUnavailable.status).toBe(503)
    expect(JSON.parse(validButUnavailable.body)).toEqual({ error: 'push_unavailable' })
    expect(requestRejection).toHaveBeenCalled()
  })

  it('wires explicit management networks to authenticated DSH requests without changing defaults', async () => {
    const authenticate = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, authenticate)
    const path = '/api/mobile-access/lan/control'
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', {}, '192.168.50.23')).status).toBe(401)
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(200)
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', { cookie: 'dsh-session=valid', 'x-forwarded-for': '192.168.50.23' }, '192.168.50.24')).status).toBe(403)
    const defaultMount = await mount(false, 3080, {}, authenticate)
    expect((await invoke(defaultMount.route, 'GET', path, '', '192.168.50.8', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(403)
  })

  it.each([
    (base: string) => base,
    (_base: string) => 'https://foreign.example/?token=not-ours',
    (base: string) => `${base}/?other=not-a-token`,
  ])('does not open network management when upstream authentication is disabled or unsupported', async authenticationUrl => {
    const mounted = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, () => undefined, [], false, false, false, false, true, authenticationUrl)
    const path = '/api/mobile-access/lan/control'
    expect((await invoke(mounted.route, 'GET', path, '', '192.168.50.8', {}, '192.168.50.23')).status).toBe(401)
    expect((await invoke(mounted.route, 'GET', path)).status).toBe(200)
  })

  it('keeps the destructive push key reset loopback-only while admitted NAS management stays available', async () => {
    const authenticate = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, authenticate, [], false, false, false, false, true,
      base => `${base}/?token=test-launch-token`)
    // The same explicitly admitted, Core-authenticated NAS peer keeps ordinary management…
    expect((await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.8', { cookie: 'dsh-session=valid' }, '192.168.50.23')).status).toBe(200)
    // …but must not reach the state-destroying notification-key reset.
    const reset = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '192.168.50.8', {
      cookie: 'dsh-session=valid', 'content-type': 'application/json', [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER,
    }, '192.168.50.23')
    expect(reset.status).toBe(403)
    // Loopback admission is unchanged; the unavailable-service response proves the guard admitted this caller.
    const loopback = await invoke(mounted.route, 'POST', '/api/mobile-access/push/reset', JSON.stringify({ confirm: 'reset-web-push' }), '127.0.0.1', {
      cookie: 'dsh-session=valid', 'content-type': 'application/json', [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER,
    })
    expect(loopback.status).toBe(503)
    expect(JSON.parse(loopback.body)).toEqual({ error: 'push_unavailable' })
  })

  it.each([
    '/api/mobile-access/lan/pairing/open',
    '/api/mobile-access/pairing/open',
  ])('keeps authenticated official Desktop writes trusted through %s', async path => {
    const requestRejection = vi.fn((request: IncomingMessage) => request.headers.cookie === 'dsh-session=valid' ? undefined : 401)
    const mounted = await mount(true, 3080, {}, requestRejection)
    const invalidBody = JSON.stringify({ ttlMs: 'not a duration' })
    const marker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }

    const unmarked = await invoke(mounted.route, 'POST', path, invalidBody, '127.0.0.1', { cookie: 'dsh-session=valid' })
    expect(unmarked.status).toBe(403)
    const unauthenticated = await invoke(mounted.route, 'POST', path, invalidBody, '127.0.0.1', { ...marker, cookie: 'dsh-session=invalid' })
    expect(unauthenticated.status).toBe(403)
    const allowed = await invoke(mounted.route, 'POST', path, invalidBody, '127.0.0.1', { ...marker, cookie: 'dsh-session=valid' })
    expect(allowed.status).toBe(400)
    expect(JSON.parse(allowed.body)).toEqual({ error: 'bad_request' })
  })

  it('accepts marked Origin-less Web JSON pairing without using Desktop authentication', async () => {
    const openPairing = vi.spyOn(AccessController.prototype, 'openPairing')
    const requestRejection = vi.fn(() => 401 as const)
    const mounted = await mount(true, 3080, {}, requestRejection)
    const path = '/api/mobile-access/lan/pairing/open'
    const marker = { [WEB_ADMIN_HEADER]: WEB_ADMIN_MARKER }
    for (const headers of [
      {},
      { ...marker, 'content-type': 'text/plain' },
      { ...marker, origin: 'http://evil.example' },
      { ...marker, 'sec-fetch-site': 'same-site' },
      { ...marker, [WEB_ADMIN_HEADER]: `${WEB_ADMIN_MARKER}, ${WEB_ADMIN_MARKER}` },
    ]) {
      const rejected = await invoke(mounted.route, 'POST', path, '{}', '192.168.50.23', headers)
      expect(rejected.status).toBe(403)
      expect(JSON.parse(rejected.body)).toEqual({ error: 'forbidden' })
    }
    const preflight = await invoke(mounted.route, 'OPTIONS', path, '', '192.168.50.23', {
      'access-control-request-method': 'POST', 'access-control-request-headers': WEB_ADMIN_HEADER,
    })
    expect(preflight.status).toBe(403)
    expect(openPairing).not.toHaveBeenCalled()
    for (const source of [{}, { 'sec-fetch-site': 'same-origin' }]) {
      const allowed = await invoke(mounted.route, 'POST', path, '{}', '192.168.50.23', { ...marker, ...source })
      expect(allowed.status).toBe(201)
      expect(JSON.parse(allowed.body)).toMatchObject({ token: expect.any(String) })
    }
    expect(openPairing).toHaveBeenCalledTimes(2)
    expect(requestRejection).not.toHaveBeenCalled()
  })

  it('uses a modern admitted owner Peer for delegated desktop pairing and explicit LAN management', async () => {
    const { route } = await mount(true, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const marker = { [DESKTOP_ADMIN_HEADER]: DESKTOP_ADMIN_MARKER }
    const paired = await invoke(route, 'POST', '/api/mobile-access/pairing/open', '{}', '127.0.0.1', marker, undefined, owner)
    expect(paired.status).toBe(201)
    const control = await invoke(route, 'GET', '/api/mobile-access/lan/control', '', '192.168.50.9', {}, '192.168.50.23', owner)
    expect(control.status).toBe(200)
  })

  it('rejects missing, non-owner and retired modern Peers even on loopback', async () => {
    const { route } = await mount(false, 3080, {}, 'admitted-peer')
    for (const peer of [undefined,
      { principal: { kind: 'device' }, signal: new AbortController().signal },
      { principal: { kind: 'owner' }, signal: AbortSignal.abort() },
    ]) {
      const result = await invoke(route, 'GET', '/api/mobile-access/lan/control', '', '127.0.0.1', {}, undefined, peer)
      expect(result.status).toBe(401)
    }
  })

  it('keeps the modern owner subject to the Host, Origin, CIDR and loopback reset fences', async () => {
    const { route } = await mount(false, 3080, { adminAllowedCidrs: ['192.168.50.23/32'] }, 'admitted-peer')
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const control = '/api/mobile-access/lan/control'
    expect((await invoke(route, 'GET', control, '', 'evil.example', {}, undefined, owner)).status).toBe(403)
    expect((await invoke(route, 'POST', control, '{}', '127.0.0.1', { origin: 'http://evil.example' }, undefined, owner)).status).toBe(403)
    expect((await invoke(route, 'GET', control, '', '192.168.50.9', {}, '192.168.50.24', owner)).status).toBe(403)
    expect((await invoke(route, 'POST', '/api/mobile-access/push/reset', '{"confirm":"reset-web-push"}', '192.168.50.9', undefined, '192.168.50.23', owner)).status).toBe(403)
  })

  it('rejects DNS-rebinding and public Host values on the desktop admin route', async () => {
    const mounted = await mount()
    const rebound = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', 'evil.example')
    expect(rebound.status).toBe(403)
    expect(JSON.parse(rebound.body)).toEqual({ error: 'forbidden' })
    const publicHost = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '8.8.8.8')
    expect(publicHost.status).toBe(403)
    const cgnat = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control', '', '100.64.1.8')
    expect(cgnat.status).toBe(403)
  })

  it('does not present the loopback fallback as LAN access when managed setup is missing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-unconfigured-plugin-'))
    temporaryDirectories.push(directory)
    const mounted = await mount(false, 3080, { setupFile: join(directory, 'missing-setup.json') })
    expect(await readFile(join(mounted.directory, 'installation-id'), 'utf8')).toMatch(/^[a-f0-9]{64}\n$/u)

    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body)).toMatchObject({ configured: false, restartRequired: false, running: false })
    expect(status.body).not.toContain('127.0.0.1:3443')

    const setup = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/setup')
    expect(setup.status).toBe(200)
    expect(JSON.parse(setup.body)).toMatchObject({ configured: false, listenPort: 3443, networks: expect.any(Array) })

    const started = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/control', JSON.stringify({ running: true }))
    expect(started.status).toBe(409)
    expect(JSON.parse(started.body)).toEqual({ error: 'lan_setup_required' })
  })

  it('follows the active WebServer port instead of a managed setup snapshot', async () => {
    const setupFile = await managedSetupFile('http://127.0.0.1:3080')
    const mounted = await mount(false, 43120, { setupFile })
    expect(mounted.upstreamBase).toBe('http://127.0.0.1:43120')
    expect(await readFile(join(mounted.directory, 'installation-id'), 'utf8')).toMatch(/^[a-f0-9]{64}\n$/u)
  })

  it('ignores a legacy setup upstream snapshot when DSH selects another port', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-legacy-plugin-'))
    temporaryDirectories.push(directory)
    const setupFile = join(directory, 'setup.json')
    await writeFile(setupFile, JSON.stringify({ version: 1, upstreamOrigin: 'http://127.0.0.1:3080' }))
    const mounted = await mount(false, 43120, { setupFile })
    expect(mounted.upstreamBase).toBe('http://127.0.0.1:43120')
  })

  it('starts and stops the gateway through the local control route', async () => {
    const mounted = await mount()
    const started = await invoke(mounted.route, 'POST', '/api/mobile-access/control', JSON.stringify({ running: true }))
    expect(started.status).toBe(200)
    expect(JSON.parse(started.body)).toMatchObject({ running: true })
    const stopped = await invoke(mounted.route, 'POST', '/api/mobile-access/control', JSON.stringify({ running: false }))
    expect(stopped.status).toBe(200)
    expect(JSON.parse(stopped.body)).toEqual({ running: false, rebindSupported: false })
  })

  it('advertises and binds the persisted installation identity through the default fixed gateway', async () => {
    const mounted = await mount(true)
    const instanceId = (await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()
    expect(instanceId).toMatch(/^[a-f0-9]{64}$/u)
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    expect(status.status).toBe(200)
    const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const paired = await nativePairFromRoute(mounted.route, 'lan', port, origin, instanceId)
    expect(paired.installationId).toBe(instanceId)
    await checkNativeCredential(port, origin, responseString(paired, 'deviceToken'), instanceId, responseString(paired, 'deviceId'), responseString(paired, 'installationId'))
    const state = JSON.parse(await readFile(join(mounted.directory, 'devices.json'), 'utf8')) as { version: number; devices: { nativeInstanceId?: string }[] }
    expect(state.version).toBe(2)
    expect(state.devices.map(device => device.nativeInstanceId)).toEqual([instanceId])
  })

  it('keeps exact legacy native wire keys on plugin gateways unless installation identity is explicitly negotiated', async () => {
    const mounted = await mount(true)
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
    const port = Number(new URL(origin).port)
    const installationId = (await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()
    for (const capability of ['', 'unknown-feature', 'installation-id']) {
      const opened = await invoke(mounted.route, 'POST', '/api/mobile-access/lan/pairing/open', '{}')
      expect(opened.status).toBe(201)
      const token = responseString(JSON.parse(opened.body) as Record<string, unknown>, 'token')
      const paired = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-pair', { token }, undefined, capability)
      expect(paired.status).toBe(201)
      const optionalKeys = capability === 'installation-id' ? ['installationId'] : []
      expect(Object.keys(paired.body).sort()).toEqual(['csrfToken', 'deviceExpiresAt', 'deviceId', 'deviceToken', 'instanceId', 'sessionExpiresAt', 'sessionToken', ...optionalKeys].sort())
      const deviceToken = responseString(paired.body, 'deviceToken')
      const probe = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-probe', { deviceToken }, undefined, capability)
      expect(probe.status).toBe(200)
      expect(Object.keys(probe.body).sort()).toEqual(['deviceExpiresAt', 'deviceId', 'instanceId', ...optionalKeys].sort())
      const renewed = await nativeGatewayRequest(port, origin, '/mobile-access/auth/native-renew', { deviceToken }, undefined, capability)
      expect(renewed.status).toBe(200)
      expect(Object.keys(renewed.body).sort()).toEqual(['csrfToken', 'deviceId', 'instanceId', 'sessionExpiresAt', 'sessionToken', ...optionalKeys].sort())
      if (capability === 'installation-id') {
        for (const body of [paired.body, probe.body, renewed.body]) expect(body.installationId).toBe(installationId)
      }
    }
    for (const action of ['native-pair', 'native-probe', 'native-renew']) {
      const denied = await nativeGatewayRequest(port, origin, `/mobile-access/auth/${action}`, { token: 'X'.repeat(43), deviceToken: 'X'.repeat(43) })
      expect(denied.status).toBe(401)
      expect(denied.body).toEqual({ error: 'authentication_failed' })
    }
  })

  it('shares the persisted installation identity across a CA-backed LAN restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-mobile-plugin-ca-grouping-'))
    temporaryDirectories.push(directory)
    const chain = createTestTlsChain()
    const caCertFile = join(directory, 'ca.pem')
    const certFile = join(directory, 'server.pem')
    const keyFile = join(directory, 'server-key.pem')
    await writeFile(caCertFile, chain.rootCert)
    await writeFile(certFile, chain.leafCert + chain.intermediateCert)
    await writeFile(keyFile, chain.leafKey)
    const caId = new X509Certificate(chain.rootCert).fingerprint256.replaceAll(':', '').toLowerCase()
    // Fixed CA-backed config exercises the real plugin LAN factory without
    // requiring a machine-specific interface or managed-certificate renewal.
    const config: Partial<PluginConfig> = {
      stateFile: join(directory, 'devices.json'), controlFile: join(directory, 'control.json'),
      instanceId: caId, pairingCaFile: caCertFile, tls: { mode: 'provided', certFile, keyFile },
    }
    const mounted = await mount(true, 3080, config)
    const installationId = (await readFile(join(directory, 'installation-id'), 'utf8')).trim()
    expect(installationId).not.toBe(caId)
    const lanStatus = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const lanOrigin = responseString(JSON.parse(lanStatus.body) as Record<string, unknown>, 'origin')
    const lanPort = Number(new URL(lanOrigin).port)
    const lanPair = await nativePairFromRoute(mounted.route, 'lan', lanPort, lanOrigin, caId, chain.rootCert)
    expect(lanPair.installationId).toBe(installationId)
    const lanToken = responseString(lanPair, 'deviceToken')
    const lanDevice = responseString(lanPair, 'deviceId')
    await checkNativeCredential(lanPort, lanOrigin, lanToken, caId, lanDevice, installationId, chain.rootCert)
    await mounted.context.fiber.dispose()
    contexts.splice(contexts.indexOf(mounted.context), 1)
    const restarted = await mount(true, 3080, config)
    expect((await readFile(join(directory, 'installation-id'), 'utf8')).trim()).toBe(installationId)
    const nextLanStatus = await invoke(restarted.route, 'GET', '/api/mobile-access/lan/control')
    const nextLanOrigin = responseString(JSON.parse(nextLanStatus.body) as Record<string, unknown>, 'origin')
    await checkNativeCredential(Number(new URL(nextLanOrigin).port), nextLanOrigin, lanToken, caId, lanDevice, installationId, chain.rootCert)
  })

  it('retains the explicit operator identity for fixed LAN native entries', async () => {
    const instanceId = 'a'.repeat(64)
    const mounted = await mount(true, 3080, { instanceId })
    expect((await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()).not.toBe(instanceId)
    const status = await invoke(mounted.route, 'GET', '/api/mobile-access/lan/control')
    const origin = responseString(JSON.parse(status.body) as Record<string, unknown>, 'origin')
    const paired = await nativePairFromRoute(mounted.route, 'lan', Number(new URL(origin).port), origin, instanceId)
    const installationId = (await readFile(join(mounted.directory, 'installation-id'), 'utf8')).trim()
    expect(paired.installationId).toBe(installationId)
    expect(installationId).not.toBe(instanceId)
    await checkNativeCredential(Number(new URL(origin).port), origin, responseString(paired, 'deviceToken'), instanceId, responseString(paired, 'deviceId'), installationId)
  })

  it('rewrites a stale managed upstream snapshot to the active DSH port', async () => {
    const setupFile = await managedSetupFile('http://127.0.0.1:11111')
    await mount(false, 57_725, { setupFile })
    const rewritten = JSON.parse(await readFile(setupFile, 'utf8')) as { upstreamOrigin: string; listenPort: number }
    expect(rewritten.upstreamOrigin).toBe('http://127.0.0.1:57725')
    expect(rewritten.listenPort).toBe(3443)
  })


  it('registers a /mobile command that steers the agent with the customization guide', async () => {
    const mounted = await mount()
    expect(mounted.command).toMatchObject({
      name: 'mobile',
      description: '定制手机界面或添加电脑能力',
      input: { hint: expect.any(String) },
    })
    const steered: { text: string; source: unknown }[] = []
    const agent = {
      steer: (message: { content: readonly { readonly text?: string }[]; source: unknown }) => {
        steered.push({ text: message.content[0]?.text ?? '', source: message.source })
      },
      whenIdle: async (): Promise<void> => undefined,
    }
    const invoke = (rawInput: string) => mounted.command.handler({
      agent,
      commandId: 'id' as never,
      signal: new AbortController().signal,
      rawInput,
    } as never)
    const empty = await invoke('  ')
    expect(empty).toMatchObject({ kind: 'error' })
    expect(steered).toEqual([])
    const result = await invoke(' 把手机端改成深色主题')
    expect(result).toMatchObject({ kind: 'success' })
    expect(steered.length).toBe(1)
    const [steeredMessage] = steered
    expect(steeredMessage).toBeDefined()
    expect(steeredMessage!.text).toContain('mobile-access')
    expect(steeredMessage!.text).toContain('把手机端改成深色主题')
    // The guide rides as a plugin-source context injection, not a user bubble.
    expect(steeredMessage!.source).toMatchObject({
      kind: 'plugin:dsh-mobile',
      form: 'notice',
      summary: '/mobile 把手机端改成深色主题',
    })
  })
})

interface DirectoryWireRequest {
  readonly method: string
  readonly url: string
  readonly body: Record<string, unknown>
  readonly authorization: string | undefined
}

/** Minimal account-directory backend: register, heartbeat, and remove. */
async function directoryWireBackend() {
  const requests: DirectoryWireRequest[] = []
  const relay = {
    subdomain: 'dev-test1234',
    publicUrl: 'https://dev-test1234.relay.mauwork.test',
    endpoint: 'relay.mauwork.test:7000',
    lease: 'header.payload.signature',
    leaseExpiresAt: 1_763_000_600_000,
  }
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const parsed: Record<string, unknown> = body === '' ? {} : JSON.parse(body) as Record<string, unknown>
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        body: parsed,
        authorization: request.headers.authorization,
      })
      response.setHeader('content-type', 'application/json')
      if (request.url === '/mio/client/v1/mobile/devices/register') {
        response.end(JSON.stringify({
          code: 200, msg: '', data: { deviceId: parsed.deviceId, serverTime: 1_763_000_000_000, relay },
        }))
        return
      }
      if (request.url === '/mio/client/v1/mobile/devices/heartbeat') {
        response.end(JSON.stringify({
          code: 200, msg: '', data: { known: true, serverTime: 1_763_000_001_000, account: 'active', relay },
        }))
        return
      }
      if (request.method === 'DELETE' && request.url?.startsWith('/mio/client/v1/mobile/devices/') === true) {
        response.end(JSON.stringify({ code: 200, msg: '', data: null }))
        return
      }
      response.statusCode = 404
      response.end(JSON.stringify({ code: 404, msg: 'no route', data: null }))
    })
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>(resolve => { server.close(() => { resolve() }) }),
  }
}

function directoryAccountStub(baseUrl: string) {
  return {
    async getBusinessSession() { return { token: 'at-1' } },
    getBusinessBaseUrl() { return baseUrl },
    watch(signal: AbortSignal): AsyncIterable<never> {
      return {
        [Symbol.asyncIterator]: () => ({
          next(): Promise<IteratorResult<never>> {
            if (signal.aborted) return Promise.resolve({ done: true, value: undefined })
            return new Promise(resolve => {
              signal.addEventListener('abort', () => { resolve({ done: true, value: undefined }) }, { once: true })
            })
          },
          return(): Promise<IteratorResult<never>> {
            return Promise.resolve({ done: true, value: undefined })
          },
        }),
      }
    },
  }
}

describe('account directory admin routes', () => {
  it('answers 409 when the directory runtime is not configured', async () => {
    const mounted = await mount(false, 3080, {}, () => undefined)
    const calls = [
      ['GET', '/api/mobile-access/directory/status', ''],
      ['GET', '/api/mobile-access/directory/approvals', ''],
      ['POST', '/api/mobile-access/directory/rename', '{"name":"Lab"}'],
      ['POST', '/api/mobile-access/directory/re-add', '{}'],
      ['POST', '/api/mobile-access/directory/leave-account', '{"confirm":true}'],
    ] as const
    for (const [method, path, body] of calls) {
      const result = await invoke(mounted.route, method, path, body)
      expect(result.status, path).toBe(409)
      expect(JSON.parse(result.body), path).toEqual({ error: 'directory_unavailable' })
    }
  })

  it('serves status, rename, re-add, and leave-account against the backend', async () => {
    const backend = await directoryWireBackend()
    // The directory only reports while the pinned-TLS listener is up, so this
    // case needs a real provided-TLS gateway rather than the disabled fixture.
    const tlsDirectory = await mkdtemp(join(tmpdir(), 'dsh-mobile-directory-plugin-'))
    temporaryDirectories.push(tlsDirectory)
    const chain = createTestTlsChain()
    const certFile = join(tlsDirectory, 'server.pem')
    const keyFile = join(tlsDirectory, 'server-key.pem')
    await writeFile(certFile, chain.leafCert + chain.intermediateCert)
    await writeFile(keyFile, chain.leafKey)
    const mounted = await mount(
      true, 3080,
      {
        tls: { mode: 'provided', certFile, keyFile },
        directory: { deviceName: 'Studio', heartbeatIntervalMs: 60_000, requireApproval: true },
      },
      () => undefined, [], false, false, false, false, true, undefined,
      directoryAccountStub(backend.baseUrl),
    )
    interface StatusPayload {
      available: boolean
      requireApproval: boolean
      approvals: unknown[]
      status: {
        phase: string
        deviceId: string
        deviceName: string
        subdomain: string
        relayConnected: boolean
      }
    }
    const status = async (): Promise<StatusPayload> => {
      const result = await invoke(mounted.route, 'GET', '/api/mobile-access/directory/status')
      expect(result.status).toBe(200)
      return JSON.parse(result.body) as StatusPayload
    }
    try {
      // Without a bundled frpc the runtime registers but never reports the relay
      // up, so relay-connecting is the settled phase here.
      await vi.waitFor(async () => {
        expect((await status()).status.phase).toBe('relay-connecting')
      }, { timeout: 5_000 })
      const initial = await status()
      expect(initial.available).toBe(true)
      expect(initial.requireApproval).toBe(true)
      expect(initial.approvals).toEqual([])
      expect(initial.status.deviceName).toBe('Studio')
      expect(initial.status.subdomain).toBe('dev-test1234')
      expect(initial.status.deviceId).not.toBe('')
      expect(initial.status.relayConnected).toBe(false)
      expect(backend.requests[0]?.authorization).toBe('Bearer at-1')

      expect((await invoke(mounted.route, 'GET', '/api/mobile-access/directory/approvals')).status).toBe(200)

      const renamed = await invoke(mounted.route, 'POST', '/api/mobile-access/directory/rename', '{"name":"  Lab  "}')
      expect(renamed.status).toBe(200)
      expect(JSON.parse(renamed.body)).toEqual({ name: 'Lab' })
      await vi.waitFor(async () => {
        expect((await status()).status.deviceName).toBe('Lab')
      })
      const registeredNames = backend.requests
        .filter(entry => entry.url === '/mio/client/v1/mobile/devices/register')
        .map(entry => entry.body.name)
      expect(registeredNames).toContain('Studio')
      expect(registeredNames).toContain('Lab')

      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/directory/rename', '{"name":"   "}')).status).toBe(400)
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/directory/rename', '{"name":"Lab","extra":true}')).status).toBe(400)
      expect((await invoke(mounted.route, 'GET', '/api/mobile-access/directory/rename')).status).toBe(405)

      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/directory/approvals/missing', '{"allow":true}')).status).toBe(404)
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/directory/approvals/missing', '{"allow":"yes"}')).status).toBe(400)
      expect((await invoke(mounted.route, 'GET', '/api/mobile-access/directory/approvals/missing')).status).toBe(405)

      const readded = await invoke(mounted.route, 'POST', '/api/mobile-access/directory/re-add', '{}')
      expect(readded.status).toBe(200)
      expect(JSON.parse(readded.body)).toEqual({ readded: true })
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/directory/re-add', '{"confirm":true}')).status).toBe(400)

      const left = await invoke(mounted.route, 'POST', '/api/mobile-access/directory/leave-account', '{"confirm":true}')
      expect(left.status).toBe(200)
      expect(JSON.parse(left.body)).toEqual({ left: true })
      await vi.waitFor(async () => {
        expect((await status()).status.phase).toBe('removed')
      })
      expect(backend.requests.some(entry => entry.method === 'DELETE')).toBe(true)
      expect((await invoke(mounted.route, 'POST', '/api/mobile-access/directory/leave-account', '{"confirm":false}')).status).toBe(400)
      expect((await invoke(mounted.route, 'GET', '/api/mobile-access/directory/leave-account')).status).toBe(405)
      expect((await invoke(mounted.route, 'GET', '/api/mobile-access/directory/unknown')).status).toBe(404)
    } finally {
      await backend.close()
    }
  })
})
