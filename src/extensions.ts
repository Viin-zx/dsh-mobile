import { createHash } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import { finished, type Readable } from 'node:stream'

/** Default budget for one extension action or route-handler execution. */
export const HOST_OPERATION_TIMEOUT_MS = 30_000

/** Upper bound for a per-operation `timeoutMs` override. */
export const HOST_OPERATION_TIMEOUT_MAX_MS = 300_000

/** A controlled business failure returned by an extension action or route. */
export class MobileExtensionError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message)
    this.name = 'MobileExtensionError'
  }
}

/** One host-side action exposed by an extension. */
type CallableActionInput = (value?: never, options?: never) => unknown

export interface MobileHostAction {
  /** A callable Schemastery schema or an adapter exposing parse(). */
  readonly input?: CallableActionInput | { parse(value: unknown): unknown }
  /** Optional per-action budget override; validated and snapshotted at registration. */
  readonly timeoutMs?: number
  readonly run: (context: MobileActionContext, input: unknown) => unknown | Promise<unknown>
}

/** Context supplied to a host action. */
export interface MobileActionContext {
  readonly signal: AbortSignal
  readonly deviceId: string
}

/** Safe request values supplied to a host route. */
export interface MobileRouteRequest {
  readonly method: string
  readonly pathname: string
  readonly query: Readonly<URLSearchParams>
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
  readonly signal: AbortSignal
  readonly deviceId: string
}

/** Values an extension route may return; status is a final HTTP code from 200 through 599. */
export interface MobileRouteResponse {
  readonly status?: number
  readonly contentType?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body: string | Uint8Array | Readable
}

/** One host-side route exposed by an extension. */
export interface MobileHostRoute {
  readonly method: string
  readonly path: string
  readonly kind?: 'exact' | 'prefix'
  /** Optional per-route handler budget override; validated and snapshotted at registration. */
  readonly timeoutMs?: number
  readonly handle: (request: MobileRouteRequest) => MobileRouteResponse | Promise<MobileRouteResponse>
}

/** Metadata of one extension registered from a Cordis plugin. */
export interface MobileExtensionManifest {
  readonly schemaVersion: 1
  readonly id: string
  readonly name: string
  readonly version: string
  readonly description?: string
}

/** Definition registered by a normal Cordis plugin. */
export interface MobileExtensionDefinition extends MobileExtensionManifest {
  readonly actions?: Readonly<Record<string, MobileHostAction>>
  readonly routes?: readonly MobileHostRoute[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mobileAccess: MobileAccessService
  }
}

interface RegisteredExtension {
  readonly definition: MobileExtensionDefinition
  readonly dispose: () => void
}

/** Validate user-facing extension text without allowing control characters. */
function text(value: unknown, field: string, maximum: number, required: boolean): string | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string' || (required && value.length === 0) || value.length > maximum
    || /[\u0000-\u001f\u007f]/u.test(value)) throw new MobileExtensionError('invalid_manifest', `${field} is invalid`)
  return value
}

/** Reject an id that could escape the extension namespace. */
function assertExtensionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(value)) {
    throw new MobileExtensionError('invalid_manifest', 'extension id is invalid')
  }
  return value
}

/** Snapshot one definition manifest, keeping only the supported fields. */
function validateManifest(value: MobileExtensionManifest): MobileExtensionManifest {
  if (typeof value !== 'object' || value === null) throw new MobileExtensionError('invalid_manifest', 'extension definition must be an object')
  if (value.schemaVersion !== 1) throw new MobileExtensionError('invalid_manifest', 'unsupported extension schema')
  const id = assertExtensionId(value.id)
  const name = text(value.name, 'name', 120, true) as string
  const version = text(value.version, 'version', 64, true) as string
  const description = text(value.description, 'description', 500, false)
  return Object.freeze({ schemaVersion: 1, id, name, version, ...(description === undefined ? {} : { description }) })
}

function routeKey(route: MobileHostRoute): string {
  const method = route.method.toUpperCase()
  const path = normalizeRoutePath(route.path)
  return `${method} ${route.kind ?? 'exact'} ${path}`
}

function normalizeRoutePath(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256
    || value.includes('?') || value.includes('#') || value.includes('\\') || value.includes('\0')
    || /[\u0000-\u001f\u007f]/u.test(value)) throw new MobileExtensionError('invalid_route', 'extension route path is invalid')
  const normalizedInput = value.startsWith('/') ? value : `/${value}`
  const parts = normalizedInput.split('/')
  if (parts.some(part => part === '..' || part === '.')) throw new MobileExtensionError('invalid_route', 'extension route path is invalid')
  return normalizedInput === '/' ? '/' : normalizedInput.replace(/\/+$/u, '')
}

/** Validate and snapshot an optional per-operation timeout override. */
function operationTimeout(value: unknown, code: 'invalid_action' | 'invalid_route'): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > HOST_OPERATION_TIMEOUT_MAX_MS) {
    throw new MobileExtensionError(code, 'operation timeoutMs is invalid')
  }
  return value
}

function validateDefinition(definition: MobileExtensionDefinition): MobileExtensionDefinition {
  const manifest = validateManifest(definition)
  const actionNames = new Set<string>()
  const actions: Record<string, MobileHostAction> = {}
  for (const [name, action] of Object.entries(definition.actions ?? {})) {
    if (!/^[a-z][a-z0-9-]{0,63}$/u.test(name) || action === null || typeof action !== 'object' || typeof action.run !== 'function' || actionNames.has(name)) {
      throw new MobileExtensionError('invalid_action', `invalid action ${name}`)
    }
    actionNames.add(name)
    const actionTimeout = operationTimeout(action.timeoutMs, 'invalid_action')
    const actionInput = action.input
    actions[name] = Object.freeze({
      ...(actionInput === undefined ? {} : { input: actionInput }),
      run: action.run.bind(action),
      ...(actionTimeout === undefined ? {} : { timeoutMs: actionTimeout }),
    })
  }
  const routeNames = new Set<string>()
  const routes = (definition.routes ?? []).map(route => {
    if (route === null || typeof route !== 'object' || typeof route.handle !== 'function') throw new MobileExtensionError('invalid_route', 'invalid extension route')
    const method = route.method.toUpperCase()
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new MobileExtensionError('invalid_route', 'unsupported extension route method')
    const routeTimeout = operationTimeout(route.timeoutMs, 'invalid_route')
    const normalized: MobileHostRoute = Object.freeze({
      method, path: normalizeRoutePath(route.path), ...(route.kind === undefined ? {} : { kind: route.kind }),
      handle: route.handle.bind(route),
      ...(routeTimeout === undefined ? {} : { timeoutMs: routeTimeout }),
    })
    const key = routeKey(normalized)
    if (routeNames.has(key)) throw new MobileExtensionError('duplicate_route', `duplicate route ${key}`)
    routeNames.add(key)
    return normalized
  })
  return Object.freeze({ ...manifest, ...(definition.actions === undefined ? {} : { actions: Object.freeze(actions) }), ...(routes.length === 0 ? {} : { routes: Object.freeze(routes) }) })
}

interface CombinedSignalLifetime {
  readonly signal: AbortSignal
  readonly cleanup: () => void
}

function combineSignalLifetime(first: AbortSignal, second: AbortSignal): CombinedSignalLifetime {
  if (first.aborted || second.aborted) {
    const aborted = new AbortController()
    aborted.abort(first.aborted ? first.reason : second.reason)
    return { signal: aborted.signal, cleanup: () => undefined }
  }
  const controller = new AbortController()
  const cleanup = (): void => {
    first.removeEventListener('abort', abortFirst)
    second.removeEventListener('abort', abortSecond)
  }
  const abortFirst = (): void => { cleanup(); controller.abort(first.reason) }
  const abortSecond = (): void => { cleanup(); controller.abort(second.reason) }
  first.addEventListener('abort', abortFirst, { once: true })
  second.addEventListener('abort', abortSecond, { once: true })
  return { signal: controller.signal, cleanup }
}

/** Validate and normalize an action input through either supported schema form. */
function parseActionInput(schema: MobileHostAction['input'], input: unknown): unknown {
  if (schema === undefined) return input
  if (typeof schema === 'function') return (schema as (value: unknown) => unknown)(input)
  return schema.parse(input) ?? input
}

/** Combine two abort lifetimes without relying on AbortSignal.any in older WebViews. */
export function combineSignals(first: AbortSignal, second: AbortSignal): AbortSignal {
  return combineSignalLifetime(first, second).signal
}

/** Registry and service consumed by Cordis plugins that expose mobile capabilities. */
export class MobileAccessService extends Service {
  private readonly registered = new Map<string, RegisteredExtension>()
  /** Extensions with caller-detached, still-unresolved operations. */
  private readonly abandoned = new Map<string, number>()
  private contentHash = createHash('sha256').update('').digest('hex')

  constructor(ctx: Context) { super(ctx, 'mobileAccess') }

  /** Register a normal Cordis extension and return an idempotent disposer. */
  registerExtension(definition: MobileExtensionDefinition): () => void {
    const validated = validateDefinition(definition)
    if (this.registered.has(validated.id)) throw new Error(`mobile extension id already registered: ${validated.id}`)
    const dispose = (): void => {
      const current = this.registered.get(validated.id)
      if (current?.dispose === dispose) {
        this.registered.delete(validated.id)
        this.updateContentHash()
      }
    }
    this.registered.set(validated.id, { definition: validated, dispose })
    this.updateContentHash()
    return dispose
  }

  /** Aggregate digest covering every registered extension id. */
  contentDigest(): string {
    return this.contentHash
  }

  private updateContentHash(): void {
    this.contentHash = createHash('sha256').update([...this.registered.keys()].sort().join('|')).digest('hex')
  }

  /** Return the current client-facing manifest, deterministically sorted by id. */
  manifest(): readonly MobileExtensionManifest[] {
    return [...this.registered.values()]
      .map(({ definition }) => Object.freeze({
        schemaVersion: 1 as const, id: definition.id, name: definition.name, version: definition.version,
        ...(definition.description === undefined ? {} : { description: definition.description }),
      }))
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  /** Reject new dispatches to an extension whose abandoned work is unresolved. */
  private requireAdmission(id: string): void {
    if ((this.abandoned.get(id) ?? 0) > 0) {
      throw new MobileExtensionError('extension_busy', `extension ${id} has unresolved abandoned work`, 503)
    }
  }

  /** Account for one operation until its underlying work actually settles. */
  private trackOperation<T>(id: string, operation: BoundedOperation<T>): void {
    operation.settled.then(() => {
      if (operation.detached()) {
        const remaining = (this.abandoned.get(id) ?? 1) - 1
        if (remaining <= 0) this.abandoned.delete(id)
        else this.abandoned.set(id, remaining)
      }
    }).catch(() => undefined)
  }

  /** Invoke one action after parsing its input and binding the request lifetime. */
  async invoke(id: string, actionName: string, input: unknown, context: MobileActionContext): Promise<unknown> {
    const definition = this.registered.get(id)?.definition
    if (definition === undefined) throw new MobileExtensionError('extension_not_found', 'extension not found', 404)
    const action = definition.actions?.[actionName]
    if (action === undefined) throw new MobileExtensionError('action_not_found', 'action not found', 404)
    context.signal.throwIfAborted()
    this.requireAdmission(id)
    let operation: BoundedOperation<unknown> | undefined
    try {
      operation = startBoundedOperation(
        signal => {
          let parsed: unknown
          try { parsed = parseActionInput(action.input, input) } catch { throw new MobileExtensionError('invalid_action_input', 'action input is invalid', 400) }
          // Schema callables and parse adapters may validate asynchronously; both stay inside the budget,
          // and a caller that detached mid-parse must not start a further execution stage.
          return Promise.resolve(parsed).then(
            value => {
              signal.throwIfAborted()
              return action.run({ ...context, signal }, value)
            },
            () => { throw new MobileExtensionError('invalid_action_input', 'action input is invalid', 400) },
          )
        },
        {
          external: context.signal,
          timeoutMs: action.timeoutMs ?? HOST_OPERATION_TIMEOUT_MS,
          timeoutError: () => new MobileExtensionError('extension_action_timeout', `extension ${id} action ${actionName} timed out`, 500),
          onDetach: () => { this.abandoned.set(id, (this.abandoned.get(id) ?? 0) + 1) },
        },
      )
      this.trackOperation(id, operation)
      // Action values are JSON-serialized downstream; late values are simply discarded.
      return await operation.caller
    } catch (error) {
      if (error instanceof OperationCancelled) throw error.reason
      if (error instanceof MobileExtensionError) throw error
      throw new MobileExtensionError('extension_failed', 'extension action failed', 500)
    } finally {
      operation?.release()
    }
  }

  /** Match one route and invoke it with the request abort signal. */
  async route(id: string, method: string, pathname: string, request: MobileRouteRequest): Promise<MobileRouteResponse> {
    const definition = this.registered.get(id)?.definition
    if (definition === undefined) throw new MobileExtensionError('extension_not_found', 'extension not found', 404)
    const route = definition.routes?.find((candidate: MobileHostRoute) => {
      if (candidate.method !== method) return false
      return (candidate.kind ?? 'exact') === 'exact'
        ? candidate.path === pathname
        : candidate.path === '/' || pathname === candidate.path || pathname.startsWith(`${candidate.path}/`)
    })
    if (route === undefined) throw new MobileExtensionError('route_not_found', 'route not found', 404)
    request.signal.throwIfAborted()
    this.requireAdmission(id)
    let operation: BoundedOperation<MobileRouteResponse> | undefined
    let holdForStream = false
    try {
      operation = startBoundedOperation(
        signal => route.handle({ ...request, signal }),
        {
          external: request.signal,
          timeoutMs: route.timeoutMs ?? HOST_OPERATION_TIMEOUT_MS,
          timeoutError: () => new MobileExtensionError('extension_route_timeout', `extension ${id} route ${method} ${pathname} timed out`, 500),
          onDetach: () => { this.abandoned.set(id, (this.abandoned.get(id) ?? 0) + 1) },
        },
      )
      this.trackOperation(id, operation)
      // A handler that resolves after its deadline may still open a stream nobody owns.
      operation.settled.then(() => {
        disposeLateExtensionResponse(operation?.lateValue())
      }).catch(() => undefined)
      const result = await operation.caller
      if (result === null || typeof result !== 'object' || typeof result.body !== 'string' && !(result.body instanceof Uint8Array) && !isReadable(result.body)) {
        throw new MobileExtensionError('invalid_route_response', 'extension returned an invalid response', 500)
      }
      if (isReadable(result.body)) {
        // The deadline ended at resolution; the request signal keeps flowing
        // until the returned stream itself settles.
        holdForStream = true
        releaseSignalLifetimeWhenStreamSettles(result.body, () => { operation?.release() })
      }
      return result
    } catch (error) {
      if (error instanceof OperationCancelled) throw error.reason
      if (error instanceof MobileExtensionError) throw error
      throw new MobileExtensionError('extension_failed', 'extension route failed', 500)
    } finally {
      if (!holdForStream) operation?.release()
    }
  }
}

function isReadable(value: unknown): value is Readable {
  return value !== null && typeof value === 'object' && typeof (value as { pipe?: unknown }).pipe === 'function'
}

/** Destroy a route response that arrived after its caller detached; must never throw or emit unhandled stream errors. */
export function disposeLateExtensionResponse(value: unknown): void {
  try {
    if (value === null || typeof value !== 'object') return
    const body = (value as { readonly body?: unknown }).body
    if (!isReadable(body) || typeof body.once !== 'function' || typeof body.destroy !== 'function') return
    body.once('error', () => undefined)
    body.destroy()
  } catch { /* Invalid late results and disposal failures must not escape. */ }
}

function releaseSignalLifetimeWhenStreamSettles(stream: Readable, cleanup: () => void): void {
  let stopObserving: (() => void) | undefined
  stopObserving = finished(stream, () => {
    stopObserving?.()
    cleanup()
  })
}

/** Sentinel distinguishing caller detachment (deadline or external cancel) from a host error. */
class OperationCancelled {
  constructor(readonly reason: unknown) {}
}

/**
 * Run one extension operation under a per-invocation deadline.
 *
 * Releasing the caller, stopping the wait, and stopping the work are separate
 * concerns: the caller settles at the deadline (or on external cancellation)
 * even when the host ignores its signal, while the underlying work is observed
 * to settlement so late results can be disposed and accounted for.
 */
interface BoundedOperation<T> {
  /** Settles exactly once with the caller-visible outcome. */
  readonly caller: Promise<T>
  /** Settles when the underlying work settles; never rejects. */
  readonly settled: Promise<void>
  /** Whether the caller detached before the work settled. */
  detached(): boolean
  /** The value when the work fulfilled after the caller detached. */
  lateValue(): T | undefined
  /** End the per-invocation cancellation lifetime exactly once. */
  release(): void
}

function startBoundedOperation<T>(
  start: (signal: AbortSignal) => T | Promise<T>,
  options: {
    readonly external: AbortSignal | undefined
    readonly timeoutMs: number
    readonly timeoutError: () => MobileExtensionError
    /** Invoked at most once when the caller detaches with work unresolved. */
    readonly onDetach?: () => void
  },
): BoundedOperation<T> {
  const deadline = new AbortController()
  const combined = options.external === undefined
    ? { signal: deadline.signal, cleanup: (): void => undefined }
    : combineSignalLifetime(options.external, deadline.signal)
  let detached = false
  let workState: 'fulfilled' | 'rejected' | undefined
  let lateFulfilled: T | undefined
  let notifySettled: (() => void) | undefined
  let callerTimer: NodeJS.Timeout | undefined
  let onExternal: (() => void) | undefined
  const settled = new Promise<void>(resolve => { notifySettled = resolve })
  const detach = (reject: (reason?: unknown) => void, reason: unknown): void => {
    // A queued timer must not detach work that already settled.
    if (detached || workState !== undefined) return
    detached = true
    // The caller is gone: stop its timer and observer, and record abandonment
    // before firing cancellation listeners so re-entrant dispatch is gated.
    if (callerTimer !== undefined) clearTimeout(callerTimer)
    if (onExternal !== undefined) options.external?.removeEventListener('abort', onExternal)
    options.onDetach?.()
    deadline.abort(reason)
    reject(new OperationCancelled(reason))
  }
  const caller = new Promise<T>((resolve, reject) => {
    callerTimer = setTimeout(() => detach(reject, options.timeoutError()), options.timeoutMs)
    onExternal = (): void => { detach(reject, combined.signal.reason) }
    options.external?.addEventListener('abort', onExternal, { once: true })
    void (async (): Promise<void> => {
      try {
        const value = await start(combined.signal)
        workState = 'fulfilled'
        if (callerTimer !== undefined) clearTimeout(callerTimer)
        if (onExternal !== undefined) options.external?.removeEventListener('abort', onExternal)
        // A detached caller owns nothing anymore; a live caller decides via release().
        if (detached) combined.cleanup()
        if (detached) lateFulfilled = value
        else resolve(value)
        notifySettled?.()
      } catch (error) {
        workState = 'rejected'
        if (callerTimer !== undefined) clearTimeout(callerTimer)
        if (onExternal !== undefined) options.external?.removeEventListener('abort', onExternal)
        if (detached) combined.cleanup()
        if (!detached) reject(error)
        notifySettled?.()
      }
    })()
  })
  let released = false
  return {
    caller,
    settled,
    detached: () => detached,
    lateValue: () => (detached && workState === 'fulfilled' ? lateFulfilled : undefined),
    release: () => { if (!released) { released = true; combined.cleanup() } },
  }
}

/** Construct the service in a Cordis plugin without importing DSH internals. */
export function createMobileAccessService(ctx: Context): MobileAccessService {
  return new MobileAccessService(ctx)
}
