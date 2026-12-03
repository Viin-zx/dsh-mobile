import type { Context } from '@deepseek-ai/cordis'
import { assertManagedParents } from './managed-files.js'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin:dsh-mobile': {
      kind: 'plugin:dsh-mobile'
      form: 'notice'
      summary: string
    }
  }
}
// Side-effect type import: activates dsh-commands' Context augmentation so
// `ctx.commands` and its handler types resolve without a runtime dependency.
import type {} from '@deepseek-ai/dsh-commands'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { X509Certificate } from 'node:crypto'
import { copyFile, lstat, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseControlFile, parseGatewayConfig, type PluginConfig, type ResolvedGatewayConfig } from './config.js'
import { relayOrigin } from './directory/origins.js'
import { startDirectoryRuntime, type DirectoryRuntime } from './directory/runtime.js'
import { resolveFrpcBinary, verifyFrpcBinary } from './relay/frpc-binary.js'
import { DSH_MOBILE_VERSION } from './version.js'
import { collectConnectionDiagnostics, hasCompetingRemoteChannelBoot, type ConnectionDiagnostics } from './diagnostics.js'
import { buildMobileGuide, type MobileGuideState } from './mobile-guide.js'
import { TaskEventHub, watchTaskCompletions } from './task-events.js'
import {
  FollowingMobileAccessRuntime,
  JsonMobileAccessControlStore,
  MobileAccessGatewayController,
  MobileAccessReconfigurationError,
  type MobileAccessRuntime,
} from './control.js'
import { rebindManagedLan, ManagedLanConfigurationError } from './lan-rebind.js'
import { MobileAccessGateway, ClientModuleConflictError, type DirectoryPairingHandlers } from './gateway.js'
import { ClientModulePreferenceStore } from './client-module-preferences.js'
import { createMobileAccessService, type MobileAccessService } from './extensions.js'
import { listComputerImages, readComputerImage } from './computer-images.js'
import {
  HttpError,
  LOCAL_ADMIN_PREFIX,
  assertLocalAdminTrust,
  parseRequestTarget,
  readJsonObject,
  sendFailure,
  sendJson,
  type RequestTarget,
} from './http-security.js'
import { JsonDeviceStore } from './storage.js'
import { BlockedUpgradePathLog, WebSocketPathStore } from './websocket-paths.js'
import { PluginReleaseManager, releaseProfileDirectory } from './release-update.js'
import { installMobileFileLogger } from './file-logger.js'
import { createPushHost } from './mobile-push/host.js'
import { JsonPushStore } from './mobile-push/store.js'
import { PushRegistry } from './mobile-push/registry.js'
import { PushDelivery } from './mobile-push/delivery.js'
import { createVapidKeys, PushSender } from './mobile-push/sender.js'
import { PushGatewayCoordinator, type PushGatewayOriginBinding, type PushGatewayService } from './mobile-push/gateway.js'
import { MobilePushService } from './mobile-push/service.js'
import type { ContextLike, PushConfig } from './mobile-push/contracts.js'
import { loadOrCreateInstallationId } from './installation-id.js'
import { withInstallationIdentity } from './gateway-identity.js'
import { isLoopbackAddress, parseCidr } from './network.js'
import {
  availableLanNetworks,
  isNetworkSelectionError,
  materializeManagedSetup,
  refreshManagedUpstreamOrigin,
  parseAdditionalTrustedNetworks,
  parseLoopbackTunnel,
  parseLoopbackTunnelPort,
  parseManagedSetup,
  readManagedSetupForStart,
  saveManagedLoopbackTunnel,
  saveManagedTrustedNetworks,
  preferredLanInterfaceNames,
  selectLanNetwork,
  type ManagedSetup,
} from './managed-setup.js'
import { prepareManagedLanSetup, type ManagedLanSetupResult } from './lan-setup.js'

/** Stable Cordis plugin name. */
export const name = 'dsh-mobile'

/** The stock WebServer serves the control card; Connection authenticates the loopback DSH origin. */
export const inject = ['webServer', 'commands', 'connection']

const pushHostServices = ['userQuestions', 'approval', 'sessionProjections', 'sessionQuery', 'agents'] as const
const unavailablePushPreferences = Object.freeze({ question: true, plan: true, approval: true, response: true, goal: true, failure: true })

function unavailablePushConfig(installationId: string): PushConfig {
  return {
    available: false,
    installationId,
    ownerGeneration: 0,
    registrationGeneration: 0,
    status: 'disabled',
    preferences: unavailablePushPreferences,
  }
}

/** Run cleanup steps in ownership order and report every failure after all steps settle. */
export async function settleCleanupSteps(steps: readonly (() => void | Promise<void>)[]): Promise<void> {
  const errors: unknown[] = []
  for (const step of steps) {
    try { await step() } catch (error) { errors.push(error) }
  }
  if (errors.length === 1 && errors[0] instanceof Error) throw errors[0]
  if (errors.length > 0) throw new AggregateError(errors, 'DSH Mobile cleanup failed')
}

interface BrowserAuthenticatedConnection {
  authenticatedUrl?: (baseUrl: string) => string
  requestRejection?: (request: IncomingMessage) => 401 | 403 | undefined
  /** Newer DSH index injections require the authenticated request's opaque Peer. */
  admit?: (request: IncomingMessage) => { readonly peer: object } | { readonly rejection: 401 | 403 }
}

/** The public Peer fields management needs from newer WebServer route admission. */
interface AdminPeer {
  readonly principal: { readonly kind: string }
  readonly signal: AbortSignal
}

/** Older collectors ignore the optional Peer; newer collectors receive the public admission result. */
interface DiagnosticIndexCollector {
  collectIndexInjections?: (peer?: object) => readonly { readonly kind: string; readonly text?: string }[]
}

/**
 * Resolve the DSH launch-token URL the gateway exchanges for its upstream cookie.
 *
 * Hosts that expose `connection.authenticatedUrl` keep their contract. A layer that
 * disables DSH browser authentication — dsh-lan-access with `noAuth: true` replaces
 * `authenticatedUrl` with one returning the bare origin — produces a URL with no
 * query string, so it cannot carry a launch token. That is a legitimate "this
 * upstream needs no browser auth" signal: report no URL and the gateway proxies
 * without a cookie instead of failing every route with `upstream_unavailable`. A
 * token-bearing URL keeps the existing exchange, a connection service that is
 * absent or returns a malformed URL keeps failing closed, and only parsing is
 * guarded, so a connection service that throws still fails plugin activation
 * loudly rather than silently proxying without authentication.
 *
 * Hosts without that method publish the URL through the public
 * `webserver/entry-url` event. There no URL is not a no-auth signal: the gateway
 * resolves this function only when it needs a new cookie and otherwise answers the
 * sanitized `upstream_unavailable` without contacting the upstream.
 */
export function upstreamAuthenticatedUrl(ctx: Context, upstreamOrigin: URL): string | undefined {
  const connection = (ctx as Context & { readonly connection?: BrowserAuthenticatedConnection }).connection
  if (typeof connection?.authenticatedUrl === 'function') {
    const authenticatedUrl = connection.authenticatedUrl(upstreamOrigin.origin)
    try {
      return new URL(authenticatedUrl).search === '' ? undefined : authenticatedUrl
    } catch {
      return undefined
    }
  }

  // The Token provider contributes its current launch URL through this scoped
  // public event. Collect for the actual upstream origin, not WebApp's public URL.
  const entries: { readonly url?: unknown }[] = []
  const { webServer } = ctx
  if (webServer === undefined || typeof ctx.emit !== 'function') return undefined
  const emit = ctx.emit as unknown as (server: typeof webServer, event: string, baseUrl: string, contributions: typeof entries) => void
  emit.call(ctx, webServer, 'webserver/entry-url', upstreamOrigin.origin, entries)
  for (const entry of entries) {
    if (typeof entry?.url !== 'string') continue
    const url = URL.parse(entry.url)
    if (url !== null && url.origin === upstreamOrigin.origin && url.pathname === '/'
      && url.username === '' && url.password === '' && url.hash === ''
      && (url.searchParams.get('token')?.length ?? 0) > 0) return entry.url
  }
  return undefined
}

function installedDshVersion(): string {
  try {
    const manifest = createRequire(import.meta.url)('@deepseek-ai/dsh-host-webserver/package.json') as unknown
    if (manifest === null || typeof manifest !== 'object') return 'unknown'
    const version = (manifest as { readonly version?: unknown }).version
    return typeof version === 'string' && version !== '' ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

function mapAdminError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EADDRNOTAVAIL') return new HttpError(409, 'network_address_changed')
  if (code === 'EADDRINUSE') return new HttpError(409, 'listen_port_in_use')
  if (error instanceof Error && error.message.startsWith('saved LAN interface ')) {
    return new HttpError(409, 'network_interface_unavailable')
  }
  if (error instanceof Error && error.message === 'plugin_update_failed') {
    return new HttpError(500, error.message)
  }
  if (error instanceof Error && error.message.startsWith('plugin_update_')) {
    return new HttpError(409, error.message)
  }
  if (error instanceof Error && error.message.startsWith('lan_setup_')) {
    return new HttpError(409, error.message)
  }
  return new HttpError(500, 'internal_error')
}

const SETUP_KEYS = new Set([
  'version', 'publicOrigin', 'listenHost', 'listenPort', 'upstreamOrigin',
  'publicAuthorities', 'allowedCidrs', 'instanceId', 'pairingCaFile', 'tls',
])

/** True when path names a regular file (not a directory or symlink). */
async function existsRegularFile(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

type LoadedSetup = {
  readonly kind: 'fixed'
  readonly config: PluginConfig
} | {
  readonly kind: 'unconfigured'
  readonly config: PluginConfig
  readonly setupFile: string
} | {
  readonly kind: 'managed'
  readonly config: PluginConfig
  readonly setup: ManagedSetup
  readonly setupFile: string
}

function withoutSetupKeys(config: PluginConfig): PluginConfig {
  const merged = { ...config } as Record<string, unknown>
  for (const key of SETUP_KEYS) if (key !== 'version') delete merged[key]
  return merged as unknown as PluginConfig
}

async function loadSetup(config: PluginConfig): Promise<LoadedSetup> {
  if (config.setupFile === undefined) return { kind: 'fixed', config }
  if (!isAbsolute(config.setupFile)) throw new Error('setupFile must be an absolute file path')
  let source: string
  try {
    source = await readFile(resolve(config.setupFile), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'unconfigured', config, setupFile: resolve(config.setupFile) }
    }
    throw error
  }
  let parsed: unknown
  try { parsed = JSON.parse(source) as unknown }
  catch (error) { throw new Error('mobile setup file is not valid JSON', { cause: error }) }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('mobile setup file must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version === 2) {
    return { kind: 'managed', config: withoutSetupKeys(config), setup: parseManagedSetup(record), setupFile: resolve(config.setupFile) }
  }
  if (record.version !== 1 || Reflect.ownKeys(record).some(key => typeof key !== 'string' || !SETUP_KEYS.has(key))) {
    throw new Error('mobile setup file has an unsupported format')
  }
  const { version: _version, ...setup } = record
  delete setup.upstreamOrigin
  return {
    kind: 'fixed',
    config: { ...withoutSetupKeys(config), ...setup } as unknown as PluginConfig,
  }
}

function loopbackTemplate(loaded: LoadedSetup, webServerPort: number): ResolvedGatewayConfig {
  const base = withoutSetupKeys(loaded.config)
  const activeUpstreamOrigin = `http://127.0.0.1:${String(webServerPort)}`
  return parseGatewayConfig({
    ...base,
    ...(loaded.kind === 'managed'
      ? { upstreamOrigin: activeUpstreamOrigin }
      : { upstreamOrigin: loaded.config.upstreamOrigin ?? activeUpstreamOrigin }),
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicAuthorities: ['127.0.0.1'],
    allowedCidrs: ['127.0.0.0/8'],
    tls: { mode: 'disabled' },
  })
}

async function stableInstanceId(loaded: LoadedSetup, template: ResolvedGatewayConfig): Promise<string> {
  if (loaded.kind !== 'managed') return loaded.config.instanceId ?? template.instanceId
  const certificate = new X509Certificate(await readFile(loaded.setup.tls.caCertFile))
  return certificate.fingerprint256.replaceAll(':', '').toLowerCase()
}

/** Mount the resident control route and its optional authenticated LAN gateway. */
export async function apply(ctx: Context, config: PluginConfig): Promise<void> {
  const dshVersion = installedDshVersion()
  const loaded = await loadSetup(config)
  /** Rebind overrides the managed setup at runtime; the file on disk is the source of truth on restart. */
  let managedSetupOverride: ManagedSetup | undefined
  let lanRebindRecoveryRequired = false
  const mobileAccess: MobileAccessService = createMobileAccessService(ctx)
  const baseTemplate = loopbackTemplate(loaded, ctx.webServer.port)
  const { connection } = ctx as unknown as { readonly connection?: BrowserAuthenticatedConnection }
  const resolveUpstreamLogin = (): string | undefined => upstreamAuthenticatedUrl(ctx, baseTemplate.upstreamOrigin)
  // The modern provider can mount after Mobile. Do not snapshot a missing URL
  // during activation; resolve it when this gateway actually needs a new cookie.
  const upstreamLoginUrl = typeof connection?.authenticatedUrl === 'function' ? resolveUpstreamLogin() : resolveUpstreamLogin
  const adminLogin = typeof upstreamLoginUrl === 'string' ? new URL(upstreamLoginUrl) : undefined
  const supportsRemoteAdminAuthentication = adminLogin !== undefined
    && adminLogin.origin === baseTemplate.upstreamOrigin.origin && adminLogin.pathname === '/'
    && adminLogin.username === '' && adminLogin.password === '' && adminLogin.hash === ''
    && (adminLogin.searchParams.get('token')?.length ?? 0) > 0
  const instanceId = await stableInstanceId(loaded, baseTemplate)
  const stateDirectory = dirname(baseTemplate.stateFile)
  const logFile = await installMobileFileLogger(ctx, stateDirectory)
  const logger = ctx.logger('dsh-mobile')
  logger.info('logging initialized file=%s', logFile)
  if (loaded.kind === 'managed' && typeof ctx.webServer.port === 'number') {
    // Keep the compatibility snapshot in step with the port the gateway actually
    // follows; the value itself never selects the upstream.
    try {
      if (await refreshManagedUpstreamOrigin(loaded.setupFile, loaded.setup, ctx.webServer.port)) {
        logger.info('dsh-mobile: refreshed the managed setup upstream snapshot to the active DSH port')
      }
    } catch (error) {
      logger.warn('dsh-mobile: could not refresh the managed setup upstream snapshot: %s', error instanceof Error ? error.message : String(error))
    }
  }
  // Completed root turns fan out to every live mobile gateway, whose phones
  // render the notification text locally. One subscription serves all paths.
  const taskEventHub = new TaskEventHub()
  const disposeTaskEvents = watchTaskCompletions(ctx, {
    onTaskCompleted: event => taskEventHub.broadcast(event),
    // The title projection is the same Session title the dedicated layout shows.
    // Read the service lazily: it is optional on older DSH hosts, and its absence
    // must simply omit the optional wire text.
    readSessionTitle: session => {
      const projections = (ctx as unknown as {
        get?: (name: string) => { stateOf?: (session: unknown, key: string) => unknown } | undefined
      }).get?.('sessionProjections')
      return projections?.stateOf?.(session, 'title')
    },
    log(event, fields) { logger.info('task event=%s fields=%o', event, fields) },
  })
  let pushHost: ReturnType<typeof createPushHost> | undefined
  let pushRegistry: PushRegistry | undefined
  let pushDelivery: PushDelivery | undefined
  let pushGatewayService: PushGatewayCoordinator | undefined
  let pushRuntimeReady: Promise<PushGatewayCoordinator | undefined> | undefined
  let resolvePushRuntimeReady: ((service: PushGatewayCoordinator | undefined) => void) | undefined
  interface PushRuntimeGeneration {
    active: boolean
    readonly ready: Promise<PushGatewayCoordinator | undefined>
    initialization: Promise<void>
    closePromise?: Promise<void>
  }
  let activePushRuntimeGeneration: PushRuntimeGeneration | undefined
  const pushOriginAttachments = new Map<symbol, { binding: PushGatewayOriginBinding; detach: (() => void) | undefined }>()
  const pendingDeviceInvalidations = new Map<string, Set<string>>()
  const beginPushRuntimeReadiness = (): Promise<PushGatewayCoordinator | undefined> => {
    if (pushGatewayService !== undefined) return Promise.resolve(pushGatewayService)
    pushRuntimeReady ??= new Promise(resolve => { resolvePushRuntimeReady = resolve })
    return pushRuntimeReady
  }
  const settlePushRuntimeReadiness = (service: PushGatewayCoordinator | undefined): void => {
    const resolve = resolvePushRuntimeReady
    resolvePushRuntimeReady = undefined
    pushRuntimeReady = undefined
    resolve?.(service)
  }
  const setPushGatewayService = (service: PushGatewayCoordinator | undefined): void => {
    for (const attachment of pushOriginAttachments.values()) {
      try { attachment.detach?.() } catch { logger.warn('declarative push origin detach failed') }
      attachment.detach = undefined
    }
    pushGatewayService = service
    if (service !== undefined) {
      for (const attachment of pushOriginAttachments.values()) {
        try { attachment.detach = service.attachOrigin(attachment.binding) } catch {
          logger.warn('declarative push origin attach failed; Mobile access remains active')
        }
      }
    }
    settlePushRuntimeReadiness(service)
  }
  const currentPushGatewayService = async (): Promise<PushGatewayCoordinator | undefined> => {
    if (pushGatewayService !== undefined) return pushGatewayService
    return pushRuntimeReady === undefined ? undefined : pushRuntimeReady
  }
  const requiredPushGatewayService = async (): Promise<PushGatewayCoordinator> => {
    const service = await currentPushGatewayService()
    if (service === undefined) throw new Error('push_unavailable')
    return service
  }
  new MobilePushService(ctx, async input => (await requiredPushGatewayService()).notifyCustom(input))
  const queueDeviceInvalidations = (scopeId: string, deviceIds: readonly string[]): void => {
    let queued = pendingDeviceInvalidations.get(scopeId)
    if (queued === undefined) pendingDeviceInvalidations.set(scopeId, queued = new Set())
    for (const deviceId of deviceIds) queued.add(deviceId)
  }
  const flushDeviceInvalidations = async (service: PushGatewayCoordinator): Promise<void> => {
    while (pendingDeviceInvalidations.size > 0) {
      const batch = [...pendingDeviceInvalidations]
      pendingDeviceInvalidations.clear()
      for (const [scopeId, deviceIds] of batch) await service.invalidateDevices(scopeId, [...deviceIds])
    }
  }
  const pushGatewayFacade: PushGatewayService = {
    attachOrigin(binding) {
      const id = Symbol('dsh-mobile push origin')
      const attachment: { binding: PushGatewayOriginBinding; detach: (() => void) | undefined } = { binding, detach: undefined }
      pushOriginAttachments.set(id, attachment)
      try {
        if (pushGatewayService !== undefined) attachment.detach = pushGatewayService.attachOrigin(binding)
      } catch (error) {
        pushOriginAttachments.delete(id)
        throw error
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        pushOriginAttachments.delete(id)
        try { attachment.detach?.() } finally { attachment.detach = undefined }
      }
    },
    async invalidateDevices(scopeId, deviceIds) {
      if (pushGatewayService !== undefined) {
        await pushGatewayService.invalidateDevices(scopeId, deviceIds)
        return
      }
      queueDeviceInvalidations(scopeId, deviceIds)
    },
    async reset() {
      const service = await requiredPushGatewayService()
      await service.reset()
    },
    async config(owner, installationId) {
      const service = await currentPushGatewayService()
      return service === undefined ? unavailablePushConfig(installationId) : service.config(owner, installationId)
    },
    async enroll(owner, input) { return (await requiredPushGatewayService()).enroll(owner, input) },
    async preferences(owner, installationId, value, guard) {
      return (await requiredPushGatewayService()).preferences(owner, installationId, value, guard)
    },
    async disable(owner, installationId, ifGeneration) {
      await (await requiredPushGatewayService()).disable(owner, installationId, ifGeneration)
    },
    async logout(owner) {
      const service = await currentPushGatewayService()
      if (service !== undefined) { await service.logout(owner); return }
      // A missing optional Host is not proof that persisted consent is disabled.
      // Do not open a competing writer while its runtime is starting or draining.
      if (activePushRuntimeGeneration !== undefined || pushRegistry !== undefined) throw new Error('push_unavailable')
      const saved = await new JsonPushStore(join(stateDirectory, 'mobile-push', 'push-state.json')).load()
      if (activePushRuntimeGeneration !== undefined || pushRegistry !== undefined || saved.registrations.some(row =>
        row.enabled && row.scopeId === owner.scopeId && row.deviceId === owner.deviceId && row.origin === owner.origin)) {
        throw new Error('push_unavailable')
      }
    },
    async test(owner, installationId) { await (await requiredPushGatewayService()).test(owner, installationId) },
    async notifyCustom(input) {
      const service = await requiredPushGatewayService()
      if (service.notifyCustom === undefined) throw new Error('push_unavailable')
      return await service.notifyCustom(input)
    },
    async resolve(owner, reference) { return (await requiredPushGatewayService()).resolve(owner, reference) },
  }
  const closePushRuntime = async (coordinatorOverride?: PushGatewayCoordinator): Promise<void> => {
    const coordinator = coordinatorOverride ?? pushGatewayService
    if (pushGatewayService === coordinator) setPushGatewayService(undefined)
    else if (coordinator === undefined) settlePushRuntimeReadiness(undefined)
    const delivery = pushDelivery; pushDelivery = undefined
    const registry = pushRegistry; pushRegistry = undefined
    const host = pushHost; pushHost = undefined
    await settleCleanupSteps([
      () => coordinator?.close(),
      () => delivery?.close(),
      () => registry?.close(),
      () => host?.close(),
    ])
  }
  const initializePushRuntime = async (pushContext: ContextLike, isActive: () => boolean): Promise<void> => {
    try {
      pushHost = createPushHost(pushContext)
      if (!pushHost.available) {
        logger.info('declarative push unavailable: this DSH Host lacks the required public notification services')
        return
      }
      pushRegistry = new PushRegistry(new JsonPushStore(join(stateDirectory, 'mobile-push', 'push-state.json')), createVapidKeys)
      await pushRegistry.initialize()
      if (!isActive()) return
      pushDelivery = new PushDelivery({ host: pushHost, registry: pushRegistry, sender: new PushSender() })
      await pushDelivery.start()
      if (!isActive()) return
      const coordinator = new PushGatewayCoordinator(pushHost, pushRegistry, pushDelivery)
      await flushDeviceInvalidations(coordinator)
      if (!isActive()) return
      setPushGatewayService(coordinator)
    } catch (error) {
      logger.warn('declarative push unavailable; Mobile access remains active (%s)', error instanceof Error ? error.name : 'initialization-failed')
      if (isActive()) {
        try { await closePushRuntime() } catch { logger.warn('declarative push cleanup failed; Mobile access remains active') }
      }
    }
  }
  const startPushRuntimeGeneration = (pushContext: ContextLike): PushRuntimeGeneration => {
    const generation: PushRuntimeGeneration = {
      active: true,
      ready: beginPushRuntimeReadiness(),
      initialization: Promise.resolve(),
    }
    activePushRuntimeGeneration = generation
    generation.initialization = (async () => {
      await initializePushRuntime(pushContext, () => generation.active)
      if (generation.active && pushGatewayService === undefined) settlePushRuntimeReadiness(undefined)
    })()
    return generation
  }
  const closePushRuntimeGeneration = (generation: PushRuntimeGeneration): Promise<void> => {
    if (generation.closePromise !== undefined) return generation.closePromise
    generation.active = false
    if (activePushRuntimeGeneration !== generation) {
      generation.closePromise = generation.initialization
      return generation.closePromise
    }
    const coordinator = pushGatewayService
    if (coordinator !== undefined) setPushGatewayService(undefined)
    else settlePushRuntimeReadiness(undefined)
    generation.closePromise = (async () => {
      await generation.initialization
      if (activePushRuntimeGeneration !== generation) return
      activePushRuntimeGeneration = undefined
      await closePushRuntime(coordinator)
    })()
    return generation.closePromise
  }
  const configuredDshHome = process.env.DSH_HOME?.trim()
  const dshHome = configuredDshHome === undefined || configuredDshHome === ''
    ? dirname(stateDirectory)
    : resolve(configuredDshHome)
  const releaseManager = new PluginReleaseManager({
    profileDirectory: releaseProfileDirectory(ctx, dshHome, process.argv.slice(2)),
  })
  // Registration and unpinned public pairing share the persisted installation
  // identity; CA-backed entries keep their certificate fingerprint.
  const installationIdentity = await loadOrCreateInstallationId(join(stateDirectory, 'installation-id'))
  // All entries share this authenticated grouping hint independently of their
  // existing CA/operator/credential instance identities.
  const template = Object.freeze({ ...baseTemplate, installationId: installationIdentity })
  const unregisterBuiltin = mobileAccess.registerExtension({
    schemaVersion: 1,
    id: 'computer-images',
    name: 'Computer images',
    version: '1.0.0',
    description: 'Authenticated computer-side image browser',
    routes: [
      {
        method: 'GET', path: 'list',
        async handle(request) {
          return { status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(await listComputerImages(request.query.get('path'))) }
        },
      },
      {
        method: 'GET', path: 'image',
        async handle(request) {
          const image = await readComputerImage(request.query.get('path'))
          return { status: 200, contentType: image.contentType, headers: { 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(image.name)}` }, body: image.body }
        },
      },
    ],
  })
  // One upgrade-path policy for the LAN gateway and the account directory relay:
  // admin approvals apply immediately, no restart required.
  const webSocketPaths = new WebSocketPathStore(join(stateDirectory, 'websocket-paths.json'))
  await webSocketPaths.load()
  const blockedUpgradePaths = new BlockedUpgradePathLog()
  const clientModulePreferences = new ClientModulePreferenceStore(join(stateDirectory, 'client-modules.json'), template.excludedClientModules)
  await clientModulePreferences.initialize()
  let lanGateway: MobileAccessGateway | undefined
  let directoryRuntime: DirectoryRuntime | undefined
  let preparedLanSetup: ManagedLanSetupResult | undefined
  let trustedNetworksRestartRequired = false
  let loopbackTunnelRestartRequired = false
  let lanConfigurationWork: Promise<void> = Promise.resolve()
  let adminClosing = false
  const mutateLan = <T>(operation: () => Promise<T>): Promise<T> => {
    if (adminClosing) return Promise.reject(new HttpError(503, 'unavailable'))
    const run = lanConfigurationWork.then(() => {
      if (adminClosing) throw new HttpError(503, 'unavailable')
      return operation()
    })
    lanConfigurationWork = run.then(() => {}, () => {})
    return run
  }
  const startGateway = async (candidateConfig: PluginConfig): Promise<MobileAccessRuntime> => {
    const resolved = withInstallationIdentity(parseGatewayConfig({
      ...candidateConfig,
      upstreamOrigin: template.upstreamOrigin.origin,
    }), installationIdentity, candidateConfig.instanceId !== undefined)
    const candidate = new MobileAccessGateway(
      resolved,
      new JsonDeviceStore(resolved.stateFile, resolved.maxDevices),
      mobileAccess,
      upstreamLoginUrl,
      webSocketPaths,
      blockedUpgradePaths,
      (source, code) => { logger.warn('%s discovery degraded while DSH remains available: %s', source, code) },
      clientModulePreferences,
      entry => { logger.warn('auth failure %s', JSON.stringify(entry)) },
      entry => { logger.warn('http failure %s', JSON.stringify(entry)) },
      entry => { logger.info('upstream auth %s', JSON.stringify(entry)) },
      entry => { logger.warn('slow api %s', JSON.stringify(entry)) },
      pushGatewayFacade,
      () => directoryRuntime?.pairing(),
    )
    await candidate.start()
    // The directory runtime outlives individual listeners; re-apply the last
    // accepted relay Origin so a network-driven restart keeps serving it.
    const storedRelay = relayOrigin(directoryRuntime?.status().publicUrl)
    if (storedRelay !== undefined) candidate.setRelayOrigin(storedRelay.url)
    lanGateway = candidate
    const removeTaskSink = taskEventHub.add(candidate)
    return {
      close: async () => {
        if (lanGateway === candidate) lanGateway = undefined
        removeTaskSink()
        await candidate.close()
      },
    }
  }
  const startRuntime = async (): Promise<MobileAccessRuntime> => {
    if (loaded.kind === 'unconfigured') throw new Error(preparedLanSetup === undefined ? 'lan_setup_required' : 'lan_setup_restart_required')
    if (loaded.kind === 'fixed') return startGateway(loaded.config)
    const following = new FollowingMobileAccessRuntime(async () => {
      const { setup, fresh } = await readManagedSetupForStart(loaded.setupFile, managedSetupOverride ?? loaded.setup)
      const network = selectLanNetwork(undefined, setup.networkInterface)
      return {
        key: `${network.name}\0${network.address}\0${network.cidr}`,
        start: async () => {
          const runtime = await startGateway({
            ...loaded.config,
            ...await materializeManagedSetup(setup),
          })
          // This start re-issued the certificate and rebuilt the accepted authorities from
          // the setup it just read, so no saved switch is still waiting to be applied.
          // Only a start that really read the saved file has applied the pending switch.
          // Falling back to an older snapshot must leave the prompt in place.
          if (fresh) {
            trustedNetworksRestartRequired = false
            loopbackTunnelRestartRequired = false
          }
          return runtime
        },
      }
    }, (error) => {
      process.emitWarning(`DSH Mobile could not follow the current LAN address: ${error instanceof Error ? error.message : String(error)}`, {
        code: 'DSH_MOBILE_NETWORK_REFRESH',
      })
    })
    try {
      await following.initialize(2_000)
    } catch (error) {
      // A missing saved interface (Wi-Fi/Ethernet switch, docked laptop…)
      // must not take down all of DSH: stay dormant with the poller armed so
      // a returning network recovers on its own. Anything else is a real
      // failure and still fails boot loudly.
      if (!isNetworkSelectionError(error)) throw error
      const detail = error instanceof Error ? error.message : String(error)
      process.emitWarning(
        `DSH Mobile: ${detail}; mobile access stays dormant until the network returns or setup is re-run — DSH itself keeps running.`,
        { code: 'DSH_MOBILE_NETWORK_UNAVAILABLE' },
      )
      following.beginPolling(2_000)
    }
    return following
  }
  const lanControlFile = parseControlFile(config.controlFile)
  const lanControlStore = new JsonMobileAccessControlStore(lanControlFile, config.initiallyEnabled)
  if (loaded.kind === 'unconfigured' && (await lanControlStore.load()).enabled) {
    await lanControlStore.save({ version: 1, enabled: false })
  }
  const lanController = new MobileAccessGatewayController(lanControlStore, startRuntime)
  const lanPayload = (): Record<string, unknown> => ({
    ...(loaded.kind === 'unconfigured' ? {
      configured: preparedLanSetup !== undefined,
      restartRequired: preparedLanSetup !== undefined,
    } : {}),
    running: lanController.isRunning(),
    rebindSupported: loaded.kind === 'managed',
    ...(lanRebindRecoveryRequired ? { recoveryRequired: true } : {}),
    origin: lanGateway?.address().origin,
    ...(preparedLanSetup === undefined ? {} : { pendingOrigin: preparedLanSetup.origin }),
  })
  const lanSetupPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'unconfigured' || preparedLanSetup !== undefined) return lanPayload()
    const networks = availableLanNetworks()
    const preferred = await preferredLanInterfaceNames()
    let recommendedAddress: string | undefined
    try { recommendedAddress = selectLanNetwork(undefined, undefined, undefined, preferred).address } catch { /* user chooses when selection is ambiguous */ }
    return {
      ...lanPayload(),
      networks: networks.map(network => ({
        name: network.name,
        address: network.address,
        cidr: network.cidr,
        recommended: network.address === recommendedAddress,
      })),
      listenPort: 3443,
      windowsFirewall: process.platform === 'win32',
    }
  }

  const trustedNetworksPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'managed') return { supported: false }
    const saved = parseManagedSetup(JSON.parse(await readFile(loaded.setupFile, 'utf8')))
    return {
      supported: true,
      extraAllowedCidrs: saved.extraAllowedCidrs ?? [],
      restartRequired: trustedNetworksRestartRequired,
      windowsFirewall: process.platform === 'win32',
    }
  }
  const loopbackTunnelPayload = async (): Promise<Record<string, unknown>> => {
    if (loaded.kind !== 'managed') return { supported: false }
    const saved = parseManagedSetup(JSON.parse(await readFile(loaded.setupFile, 'utf8')))
    return {
      supported: true,
      enabled: saved.loopbackTunnel === true,
      listenPort: saved.listenPort,
      // The port the visitor is bound to; equal to listenPort unless the administrator
      // deliberately pointed the tunnel somewhere else.
      tunnelPort: saved.loopbackTunnelPort ?? saved.listenPort,
      // The leaf SAN and the accepted authorities are fixed at listener start, so a
      // change needs the restart that re-issues the certificate.
      restartRequired: loopbackTunnelRestartRequired,
    }
  }
  const diagnosticsPayload = async (request: IncomingMessage): Promise<ConnectionDiagnostics> => {
    const connection = (ctx as Context & { readonly connection?: BrowserAuthenticatedConnection }).connection
    const admission = connection?.admit?.(request)
    if (admission !== undefined && 'rejection' in admission) throw new HttpError(admission.rejection, 'authentication_failed')
    const indexCollector: DiagnosticIndexCollector = ctx.webServer
    let indexInjections: readonly { readonly kind: string; readonly text?: string }[] = []
    let indexInspectionUnavailable = false
    if (typeof indexCollector.collectIndexInjections === 'function') {
      try { indexInjections = indexCollector.collectIndexInjections(admission?.peer) }
      catch (inspectionError) {
        // Optional script observation must not hide other checks or expose another plugin's exception.
        void inspectionError
        indexInspectionUnavailable = true
      }
    } else indexInspectionUnavailable = true
    let interfaceName: string | undefined
    let networkError: string | undefined
    if (loaded.kind === 'managed') {
      try { interfaceName = selectLanNetwork(undefined, loaded.setup.networkInterface).name }
      catch { networkError = 'network_interface_unavailable' }
    }
    return collectConnectionDiagnostics({
      dshVersion,
      competingRemoteChannelBoot: hasCompetingRemoteChannelBoot(indexInjections),
      indexInspectionUnavailable,
      lan: {
        configured: loaded.kind !== 'unconfigured' || preparedLanSetup !== undefined,
        running: lanController.isRunning(),
        ...(lanGateway === undefined ? {} : { origin: lanGateway.address().origin, port: lanGateway.address().port }),
        ...(loaded.kind === 'managed' ? { configuredInterface: loaded.setup.networkInterface, port: loaded.setup.listenPort } : {}),
        ...(interfaceName === undefined ? {} : { interfaceName }),
        ...(networkError === undefined ? {} : { networkError }),
      },
    })
  }

  const directoryAdminUnavailable = (): never => { throw new HttpError(409, 'directory_unavailable') }
  /**
   * Serve the 「手机连接」 management routes from the same loopback admin surface.
   *
   * @param request - already admitted as a desktop or authenticated admin request.
   * @param response - response owned by the admin route.
   * @param target - requested path, without query.
   */
  const handleDirectoryAdmin = async (
    request: IncomingMessage,
    response: ServerResponse,
    target: RequestTarget,
  ): Promise<void> => {
    const runtime = directoryRuntime ?? directoryAdminUnavailable()
    const suffix = target.decodedPathname.slice(`${LOCAL_ADMIN_PREFIX}/directory`.length)
    if (suffix === '/status') {
      if (request.method !== 'GET') throw new HttpError(405, 'method_not_allowed')
      sendJson(response, 200, {
        available: true,
        requireApproval: runtime.requireApproval,
        status: runtime.status(),
        approvals: runtime.approvals(),
      }, false)
      return
    }
    if (suffix === '/approvals') {
      if (request.method !== 'GET') throw new HttpError(405, 'method_not_allowed')
      sendJson(response, 200, { approvals: runtime.approvals() }, false)
      return
    }
    if (suffix.startsWith('/approvals/')) {
      if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
      const approvalId = suffix.slice('/approvals/'.length)
      if (approvalId === '' || approvalId.includes('/')) throw new HttpError(404, 'not_found')
      const body = await readJsonObject(request, 1024)
      if (Object.keys(body).length !== 1 || typeof body.allow !== 'boolean') throw new HttpError(400, 'bad_request')
      const result = await runtime.decide(approvalId, body.allow)
      if (result === 'missing') throw new HttpError(404, 'not_found')
      sendJson(response, 200, { result }, false)
      return
    }
    if (suffix === '/rename') {
      if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
      const body = await readJsonObject(request, 1024)
      if (Object.keys(body).length !== 1 || typeof body.name !== 'string') throw new HttpError(400, 'bad_request')
      try {
        await runtime.rename(body.name)
      } catch (error) {
        if (error instanceof TypeError) throw new HttpError(400, 'bad_request')
        throw error
      }
      sendJson(response, 200, { name: runtime.status().deviceName }, false)
      return
    }
    if (suffix === '/re-add') {
      if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
      const body = await readJsonObject(request, 1024)
      if (Object.keys(body).length !== 0) throw new HttpError(400, 'bad_request')
      await runtime.reAdd()
      sendJson(response, 200, { readded: true }, false)
      return
    }
    if (suffix === '/leave-account') {
      if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
      const body = await readJsonObject(request, 1024)
      if (Object.keys(body).length !== 1 || body.confirm !== true) throw new HttpError(400, 'bad_request')
      await runtime.leaveAccount()
      sendJson(response, 200, { left: true }, false)
      return
    }
    throw new HttpError(404, 'not_found')
  }

  const legacyAdminAdmission = typeof connection?.requestRejection === 'function'
  const adminRoute: WebRoute & { readonly auth: 'required' } = {
    kind: 'prefix',
    path: LOCAL_ADMIN_PREFIX,
    auth: 'required',
    handler: async (request, response, peer?: AdminPeer) => {
      const authenticateDesktopAdmin = (): boolean => legacyAdminAdmission
        ? typeof connection?.requestRejection === 'function' && connection.requestRejection(request) === undefined
        : peer?.principal.kind === 'owner' && peer.signal.aborted === false
      try {
        const target = parseRequestTarget(request.url)
        // The destructive notification-key reset keeps its original loopback-only
        // source boundary; explicitly admitted, Core-authenticated NAS
        // administration continues to cover every other management route.
        const pushReset = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/push/reset`
        assertLocalAdminTrust(request, request.method === 'POST', () => (
          (!legacyAdminAdmission || isLoopbackAddress(request.socket.remoteAddress ?? '') || supportsRemoteAdminAuthentication)
          && authenticateDesktopAdmin()
        ), pushReset ? [] : baseTemplate.adminAllowedCidrs)
        if (!legacyAdminAdmission && !authenticateDesktopAdmin()) throw new HttpError(401, 'admin_authentication_required')
        if (adminClosing) throw new HttpError(503, 'unavailable')
        if (target.search !== '') throw new HttpError(400, 'bad_request')
        if (pushReset) {
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          const body = await readJsonObject(request, 1024)
          if (Object.keys(body).length !== 1 || body.confirm !== 'reset-web-push') throw new HttpError(400, 'bad_request')
          if (pushGatewayService === undefined) throw new HttpError(503, 'push_unavailable')
          await pushGatewayService.reset()
          sendJson(response, 200, { reset: true }, false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/directory`
          || target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/directory/`)) {
          await handleDirectoryAdmin(request, response, target)
          return
        }
        const lanControl = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/control`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/control`
        if (request.method === 'GET' && lanControl) {
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/setup`) {
          sendJson(response, 200, await lanSetupPayload(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/client-modules`) {
          const gateway = lanGateway
          if (gateway === undefined) throw new HttpError(409, 'mobile_access_not_running')
          const operation = new AbortController()
          const abort = (): void => { operation.abort() }
          response.once('close', abort)
          try {
            if (request.method === 'GET') {
              sendJson(response, 200, await gateway.describeClientModules(undefined, operation.signal), false)
              return
            }
            if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
            const body = await readJsonObject(request, template.maxBodyBytes)
            const keys = Object.keys(body)
            const configure = keys.every(key => key === 'excludedClientModules' || key === 'revision')
              && Object.prototype.hasOwnProperty.call(body, 'excludedClientModules')
              && (body.revision === undefined || typeof body.revision === 'string')
            const single = keys.length === 1 && (body.reset === true || body.measure === true)
            if (!configure && !single) throw new HttpError(400, 'bad_request')
            const view = body.measure === true
              ? await gateway.measureClientModules(undefined, operation.signal)
              : body.reset === true
              ? await gateway.resetClientModules(undefined, operation.signal)
              : await gateway.configureClientModules(body.excludedClientModules, undefined, operation.signal, typeof body.revision === 'string' ? body.revision : undefined)
            sendJson(response, 200, view, false)
          } catch (error) {
            if (!(error instanceof ClientModuleConflictError)) throw error
            sendJson(response, 409, { error: error.code, detail: error.detail }, false)
          } finally {
            response.removeListener('close', abort)
            operation.abort()
          }
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/trusted-networks`) {
          if (request.method === 'GET') {
            sendJson(response, 200, await trustedNetworksPayload(), false)
            return
          }
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_trusted_networks_unavailable')
          const body = await readJsonObject(request, 4096)
          let values: readonly string[]
          try { values = parseAdditionalTrustedNetworks(body.extraAllowedCidrs) }
          catch { throw new HttpError(400, 'lan_trusted_networks_invalid') }
          await mutateLan(async () => {
            await saveManagedTrustedNetworks(loaded.setupFile, values)
            trustedNetworksRestartRequired = true
          })
          sendJson(response, 200, await trustedNetworksPayload(), false)
          return
        }
        if (target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/loopback-tunnel`) {
          if (request.method === 'GET') {
            sendJson(response, 200, await loopbackTunnelPayload(), false)
            return
          }
          if (request.method !== 'POST') throw new HttpError(405, 'method_not_allowed')
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_loopback_tunnel_unavailable')
          const body = await readJsonObject(request, 4096)
          let enabled: boolean
          let port: number | undefined
          try {
            enabled = parseLoopbackTunnel(body.enabled)
            // An omitted port keeps whatever the record already holds, so an older panel
            // that does not send the field cannot clear a saved tunnel port.
            port = body.port === undefined ? undefined : parseLoopbackTunnelPort(body.port)
          } catch { throw new HttpError(400, 'lan_loopback_tunnel_invalid') }
          await mutateLan(async () => {
            // The listener is only stale when what it accepts actually changes: re-saving the
            // same value must not tell the operator to restart for nothing.
            const before = parseManagedSetup(JSON.parse(await readFile(loaded.setupFile, 'utf8')))
            const beforePort = before.loopbackTunnelPort ?? before.listenPort
            const saved = await saveManagedLoopbackTunnel(loaded.setupFile, enabled, port)
            const savedPort = saved.loopbackTunnelPort ?? saved.listenPort
            if (saved.loopbackTunnel !== (before.loopbackTunnel === true) || savedPort !== beforePort) {
              loopbackTunnelRestartRequired = true
            }
          })
          sendJson(response, 200, await loopbackTunnelPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/diagnostics`) {
          sendJson(response, 200, await diagnosticsPayload(request), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release`) {
          sendJson(response, 200, await releaseManager.status(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/release/update`) {
          await readJsonObject(request, 4096)
          sendJson(response, 200, await releaseManager.update(), false)
          return
        }
        if (request.method === 'POST' && lanControl) {
          const body = await readJsonObject(request, 4096)
          const running = body.running
          if (typeof running !== 'boolean') throw new HttpError(400, 'bad_request')
          if (running && loaded.kind === 'unconfigured') {
            throw new HttpError(409, preparedLanSetup === undefined ? 'lan_setup_required' : 'lan_setup_restart_required')
          }
          await mutateLan(async () => {
            if (running && lanRebindRecoveryRequired) throw new HttpError(409, 'lan_rebind_recovery_required')
            await lanController.setRunning(running)
          })
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/setup`) {
          const body = await readJsonObject(request, 4096)
          if (loaded.kind !== 'unconfigured') throw new HttpError(409, 'lan_setup_already_configured')
          if (preparedLanSetup !== undefined) {
            sendJson(response, 200, await lanSetupPayload(), false)
            return
          }
          if (body.confirm !== true || typeof body.address !== 'string') throw new HttpError(400, 'bad_request')
          const network = availableLanNetworks().find(candidate => candidate.address === body.address)
          if (network === undefined) throw new HttpError(409, 'lan_setup_network_unavailable')
          try {
            preparedLanSetup = await prepareManagedLanSetup({
              setupFile: loaded.setupFile,
              controlFile: lanControlFile,
              network,
              listenPort: 3443,
              dshPort: ctx.webServer.port,
              configureFirewall: body.configureFirewall !== false,
            })
          } catch (error) {
            logger.error('managed LAN setup failed: %s', error instanceof Error ? error.stack ?? error.message : String(error))
            throw new HttpError(409, 'lan_setup_failed')
          }
          sendJson(response, 200, await lanSetupPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/networks`) {
          await lanConfigurationWork
          const networks = availableLanNetworks()
          const preferred = await preferredLanInterfaceNames()
          let recommendedAddress: string | undefined
          try { recommendedAddress = selectLanNetwork(undefined, undefined, undefined, preferred).address } catch { /* ambiguous; the user chooses */ }
          const currentInterface = loaded.kind === 'managed' ? (managedSetupOverride ?? loaded.setup).networkInterface : undefined
          sendJson(response, 200, {
            supported: loaded.kind === 'managed',
            currentInterface,
            listenPort: loaded.kind === 'managed' ? loaded.setup.listenPort : 3443,
            platform: process.platform,
            networks: networks.map(network => ({
              name: network.name,
              address: network.address,
              cidr: network.cidr,
              current: network.name === currentInterface,
              recommended: network.address === recommendedAddress,
            })),
          }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/rebind`) {
          if (loaded.kind !== 'managed') throw new HttpError(409, 'lan_rebind_unsupported')
          const body = await readJsonObject(request, 4096)
          const networkInterface = typeof body.networkInterface === 'string' ? body.networkInterface : ''
          if (networkInterface === '' || Object.keys(body).some(key => key !== 'networkInterface')) throw new HttpError(400, 'bad_request')
          const payload = await mutateLan(async () => {
            let network
            try { network = selectLanNetwork(undefined, networkInterface) }
            catch { throw new HttpError(409, 'lan_rebind_network_unavailable') }
            const current = managedSetupOverride ?? loaded.setup
            if (!lanRebindRecoveryRequired && current.networkInterface === networkInterface) throw new HttpError(409, 'lan_rebind_unchanged')
            const previousOrigin = lanGateway?.address().origin
            try {
              const result = await rebindManagedLan({
                setupFile: loaded.setupFile, controller: lanController, network,
                publish: setup => { managedSetupOverride = setup },
              })
              trustedNetworksRestartRequired = false
              loopbackTunnelRestartRequired = false
              lanRebindRecoveryRequired = false
              return { origin: lanGateway?.address().origin ?? `https://${network.address}:${String(result.setup.listenPort)}`,
                previousOrigin, restartRequired: false, disconnected: result.running, ready: lanGateway !== undefined }
            } catch (error) {
              if (error instanceof ManagedLanConfigurationError) throw new HttpError(409, 'lan_rebind_configuration_invalid')
              if (!(error instanceof MobileAccessReconfigurationError)) throw new HttpError(503, 'lan_rebind_unavailable')
              const recovered = error.recovered
              if (!recovered) lanRebindRecoveryRequired = true
              logger.error('managed LAN rebind failed; prior configuration restored: %s', String(recovered))
              throw new HttpError(500, recovered ? 'lan_rebind_failed' : 'lan_rebind_recovery_required')
            }
          })
          sendJson(response, 200, payload, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths`) {
          sendJson(response, 200, { paths: webSocketPaths.list() }, false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths/blocked`) {
          sendJson(response, 200, { blocked: blockedUpgradePaths.report() }, false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/websocket-paths`) {
          const body = await readJsonObject(request, 4096)
          if (!Array.isArray(body.paths)) throw new HttpError(400, 'bad_request')
          const paths = await webSocketPaths.replace(body.paths)
          logger.info('websocket upgrade paths updated count=%d paths=%o', paths.length, paths)
          sendJson(response, 200, { paths }, false)
          return
        }
        if (target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/lan/`)) {
          const active = lanGateway
          if (active === undefined) throw new HttpError(409, 'gateway_stopped')
          await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/lan`, authenticateDesktopAdmin).handler(request, response)
          return
        }
        const active = lanGateway
        if (active === undefined) throw new HttpError(409, 'gateway_stopped')
        await active.localAdminRoute(LOCAL_ADMIN_PREFIX, authenticateDesktopAdmin).handler(request, response)
      } catch (error) {
        const mapped = mapAdminError(error)
        if (response.headersSent) response.destroy()
        else sendFailure(response, mapped.status, mapped.code, false)
      }
    },
  }

  await ctx.effect(async () => {
    const unregister = ctx.webServer.register(adminRoute)
    const stopAdmin = (): void => { adminClosing = true; unregister() }
    const disposeMobileCommand = ctx.commands.register({
      name: 'mobile',
      description: '定制手机界面或添加电脑能力',
      input: { hint: '<要做什么>' },
      handler: async ({ agent, rawInput }) => {
        const task = rawInput.trim()
        if (task === '') return { kind: 'error', text: '请带上需求，例如：/mobile 把手机端改成深色主题' }
        // Collect the current customization state so the guide does not
        // overwrite earlier /mobile work blindly.
        const state: MobileGuideState = {
          directory: stateDirectory,
          hasCustomCss: await existsRegularFile(template.customCssFile),
          hasCustomJs: await existsRegularFile(template.customScriptFile),
        }
        const guide = buildMobileGuide(state)
        // A plugin-source message renders as a collapsed context-injection row
        // (label "dsh-mobile", one-line notice summary) instead of a user bubble,
        // while steering still wakes the agent with the full guide as input.
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: `${guide}\n\n用户需求：${task}` }],
          source: {
            kind: 'plugin:dsh-mobile',
            form: 'notice',
            summary: boundContextSummary(`/mobile ${task}`),
          },
        }))
        return { kind: 'success', text: '已把需求交给 DSH 处理，改动会在手机端几秒内生效。' }
      },
    })
    let disposePushRuntimeInjection: (() => void | Promise<void>) | undefined
    try {
      const pushHostPresent = pushHostServices.every(service => ctx.get(service) !== undefined)
      if (pushHostPresent) beginPushRuntimeReadiness()
      const pushRuntimeFiber = ctx.inject(pushHostServices, pushContext => {
        const generation = startPushRuntimeGeneration(pushContext as unknown as ContextLike)
        return () => closePushRuntimeGeneration(generation)
      })
      disposePushRuntimeInjection = () => pushRuntimeFiber.dispose()
      if (pushHostPresent) {
        await pushRuntimeFiber.await()
        const generation = activePushRuntimeGeneration
        if (generation !== undefined) await generation.ready
      }
      await lanController.initialize()
      // Broadcast discovery degrades silently when its UDP port cannot be bound, which
      // otherwise leaves "the phone cannot find this computer" with no visible cause.
      const lanDiscovery = lanGateway?.discoveryStatus()
      if (lanDiscovery !== undefined && !lanDiscovery.broadcast) {
        logger.warn(
          'broadcast discovery is unavailable (%s); mDNS is still published, so pair manually or free the UDP port',
          lanDiscovery.errorCode ?? 'unknown_cause',
        )
      }
      if (lanDiscovery?.mobileAssetsErrorCode !== undefined) {
        logger.warn(
          'a bundled mobile asset is missing (%s); the phone frontend will serve without it',
          lanDiscovery.mobileAssetsErrorCode,
        )
      }
    } catch (error) {
      try {
        await settleCleanupSteps([
          stopAdmin,
          () => releaseManager.dispose(),
          () => lanConfigurationWork,
          disposeMobileCommand,
          disposeTaskEvents,
          () => lanController.close(),
          () => disposePushRuntimeInjection?.(),
          closePushRuntime,
          unregisterBuiltin,
        ])
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'DSH Mobile initialization and cleanup failed')
      }
      throw error
    }
    return async () => {
      await settleCleanupSteps([
        stopAdmin,
        () => releaseManager.dispose(),
        () => lanConfigurationWork,
        disposeMobileCommand,
        disposeTaskEvents,
        () => lanController.close(),
        () => disposePushRuntimeInjection?.(),
        closePushRuntime,
        unregisterBuiltin,
      ])
    }
  }, 'dsh-mobile: LAN gateway, account directory relay and /mobile command')

  const directoryConfig = template.directory
  if (directoryConfig !== undefined) {
    const frpcCandidate = resolveFrpcBinary()
    const frpcBinary = frpcCandidate !== undefined && verifyFrpcBinary(frpcCandidate)
      ? frpcCandidate
      : undefined
    if (frpcCandidate === undefined) {
      logger.info('dsh-mobile: no bundled frpc; the account directory will report no relay connection')
    } else if (frpcBinary === undefined) {
      logger.warn('dsh-mobile: bundled frpc failed the pinned SHA-256 check; the account directory will report no relay connection')
    }
    const relay = frpcBinary === undefined ? undefined : {
      frpcBinary,
      localTarget: () => {
        const active = lanGateway
        if (active === undefined) return undefined
        try {
          const address = active.address()
          const loopback = address.host === '0.0.0.0' || address.host === '::'
          return { host: loopback ? '127.0.0.1' : address.host, port: address.port }
        } catch {
          // The gateway may be stopped between control changes; the next
          // heartbeat-driven update retries once it listens again.
          return undefined
        }
      },
    }
    await ctx.effect(async () => {
      const directory = await startDirectoryRuntime(ctx, {
        stateFile: template.stateFile,
        config: directoryConfig,
        clientVersion: DSH_MOBILE_VERSION,
        platform: process.platform,
        logger: {
          info: message => { logger.info('%s', message) },
          warn: message => { logger.warn('%s', message) },
        },
        gateway: {
          ready: () => {
            const active = lanGateway
            // A TLS-disabled listener cannot present the certificate phones pin.
            return active !== undefined && active.config.tls.mode === 'provided'
          },
          lanPort: () => {
            try {
              return lanGateway?.address().port
            } catch {
              // The LAN listener restarts after network changes; the next tick
              // reports the port once it binds again.
              return undefined
            }
          },
          certFile: () => {
            const active = lanGateway
            if (active === undefined) return undefined
            return active.config.tls.mode === 'provided' ? active.config.tls.certFile : undefined
          },
          issueDevice: async phoneName => {
            const active = lanGateway
            if (active === undefined) throw new Error('lan_gateway_unavailable')
            return active.issueDevice(phoneName)
          },
          deviceActive: deviceId => lanGateway?.deviceActive(deviceId) ?? false,
          acceptRelayOrigin: origin => { lanGateway?.setRelayOrigin(origin) },
        },
        ...relay === undefined ? {} : { relay },
      })
      directoryRuntime = directory
      return async () => {
        if (directoryRuntime === directory) directoryRuntime = undefined
        await directory?.stop()
      }
    }, 'dsh-mobile: account directory registration and heartbeats')
  }
}
