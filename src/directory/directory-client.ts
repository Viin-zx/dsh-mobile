/**
 * HTTP client for the account directory routes under `/mio/client/v1/mobile`.
 *
 * The caller supplies the bearer token from the Host account seam; this module
 * never persists or logs it. Every response is validated at the wire boundary.
 */
import { z } from 'zod'

/** Bearer credential handed to one request; never persisted by this module. */
export interface DirectorySession {
  readonly token: string
}

/** One origin advertised to phones. */
export interface DeviceOrigin {
  readonly url: string
  readonly kind: 'lan' | 'public'
  readonly stable: boolean
}

/** Relay facts issued by `register` and renewed by every heartbeat. */
export interface DirectoryRelay {
  readonly subdomain: string
  readonly publicUrl: string
  readonly endpoint: string
  readonly lease: string
  readonly leaseExpiresAt: number
  /** frps client token for relays that enable token authentication. */
  readonly authToken?: string | undefined
}

/** Body of `POST /mobile/devices/register`. */
export interface RegisterDeviceRequest {
  readonly deviceId: string
  readonly name: string
  readonly platform: string
  readonly clientVersion: string
  readonly origins: readonly DeviceOrigin[]
  readonly tlsFingerprint: string
  readonly relayPublicKey: string
}

/** Body of `POST /mobile/devices/heartbeat`. */
export interface HeartbeatRequest {
  readonly deviceId: string
  readonly origins: readonly DeviceOrigin[]
  readonly clientVersion: string
  readonly tlsFingerprint: string
}

/** Validated `register` response. */
export interface RegisterDeviceResult {
  readonly deviceId: string
  readonly serverTime: number
  readonly relay: DirectoryRelay
}

/** Validated `heartbeat` response. */
export interface HeartbeatResult {
  readonly known: boolean
  readonly serverTime: number
  readonly account?: string | undefined
  readonly relay?: DirectoryRelay | undefined
  readonly pendingActions: readonly unknown[]
}

/** Failure raised by the directory routes or by wire validation. */
export class DirectoryRequestError extends Error {
  /**
   * @param code - backend `errorCode`, a documented transport code, or `HTTP_<status>`.
   * @param message - human-readable failure; never contains the bearer token.
   * @param options - HTTP status and backend trace id when available.
   */
  constructor(
    readonly code: string,
    message: string,
    readonly options: { readonly httpStatus?: number; readonly traceId?: string; readonly cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DirectoryRequestError'
  }
}

const originSchema = z.object({
  url: z.string().min(1),
  kind: z.enum(['lan', 'public']),
  stable: z.boolean(),
})

const relaySchema = z.object({
  subdomain: z.string().min(1).max(256),
  publicUrl: z.string().min(1).max(2048),
  endpoint: z.string().min(1).max(2048),
  lease: z.string().min(1),
  leaseExpiresAt: z.number(),
  authToken: z.string().min(1).max(4096).nullish().transform(value => value ?? undefined),
})

const registerResponseSchema = z.object({
  deviceId: z.string().min(1),
  serverTime: z.number(),
  relay: relaySchema,
})

const heartbeatResponseSchema = z.object({
  known: z.boolean(),
  serverTime: z.number(),
  // The backend sends explicit nulls for absent facts on an unknown device.
  account: z.string().nullish().transform(value => value ?? undefined),
  relay: relaySchema.nullish().transform(value => value ?? undefined),
  pendingActions: z.array(z.unknown()).optional(),
})

const envelopeSchema = z.object({
  code: z.number(),
  msg: z.string().nullish(),
  data: z.unknown(),
  errorCode: z.string().nullish(),
  traceId: z.string().optional(),
})

const relayEndpointTokenSchema = z.object({
  token: z.string().min(1).max(4096),
})

/** Options for {@link DirectoryClient}. */
export interface DirectoryClientOptions {
  /** Origin plus optional path prefix, from `MioAccount.getBusinessBaseUrl()`. */
  readonly baseUrl: string
  /** Deadline of one request; defaults to 10 seconds. */
  readonly timeoutMs?: number
  /** Clock used only for transport bookkeeping. */
  readonly now?: () => number
}

/**
 * Normalize the business backend address the same way mio-account does.
 *
 * @param value - configured origin with optional path prefix.
 * @returns origin and path without a trailing slash.
 * @throws TypeError when the address is not an HTTP(S) URL without credentials, query, or fragment.
 */
export function normalizeDirectoryBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw new TypeError(`directory backend "${value}" is not a valid URL`, { cause: error })
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '') {
    throw new TypeError('directory backend must be an HTTP(S) URL without credentials, query, or fragment')
  }
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '')
  return url.origin + path
}

const API_PREFIX = '/mio/client/v1'

/** The three directory calls the state machine needs; lets tests substitute a stub. */
export interface DirectoryApi {
  register(session: DirectorySession, request: RegisterDeviceRequest, signal?: AbortSignal): Promise<RegisterDeviceResult>
  heartbeat(session: DirectorySession, request: HeartbeatRequest, signal?: AbortSignal): Promise<HeartbeatResult>
  remove(session: DirectorySession, deviceId: string, signal?: AbortSignal): Promise<void>
}

/** Validated request client for the directory routes. */
export class DirectoryClient implements DirectoryApi {
  private readonly baseUrl: string
  private readonly timeoutMs: number

  /** @param options - backend address and request deadline. */
  constructor(options: DirectoryClientOptions) {
    this.baseUrl = normalizeDirectoryBaseUrl(options.baseUrl)
    this.timeoutMs = options.timeoutMs ?? 10_000
  }

  /**
   * Upsert this computer and read its relay facts.
   *
   * @param session - bearer credential from the Host account seam.
   * @param request - device identity, addresses, and relay public key.
   * @param signal - caller cancellation.
   * @returns the assigned relay subdomain and a fresh lease.
   */
  register(session: DirectorySession, request: RegisterDeviceRequest, signal?: AbortSignal): Promise<RegisterDeviceResult> {
    return this.request('/mobile/devices/register', registerResponseSchema, {
      method: 'POST',
      session,
      body: {
        deviceId: request.deviceId,
        name: request.name,
        platform: request.platform,
        clientVersion: request.clientVersion,
        origins: request.origins,
        tlsFingerprint: request.tlsFingerprint,
        relayPublicKey: request.relayPublicKey,
      },
      deviceId: request.deviceId,
      ...signal === undefined ? {} : { signal },
    })
  }

  /**
   * Report liveness and renew the relay lease.
   *
   * @param session - bearer credential from the Host account seam.
   * @param request - addresses, version, and certificate fingerprint.
   * @param signal - caller cancellation.
   * @returns whether the device is still known, its account state, and the renewed relay facts.
   */
  async heartbeat(session: DirectorySession, request: HeartbeatRequest, signal?: AbortSignal): Promise<HeartbeatResult> {
    const result = await this.request('/mobile/devices/heartbeat', heartbeatResponseSchema, {
      method: 'POST',
      session,
      body: {
        deviceId: request.deviceId,
        origins: request.origins,
        clientVersion: request.clientVersion,
        tlsFingerprint: request.tlsFingerprint,
      },
      deviceId: request.deviceId,
      ...signal === undefined ? {} : { signal },
    })
    return { ...result, pendingActions: result.pendingActions ?? [] }
  }

  /**
   * Read the frps client token this account's relay connections authenticate with.
   *
   * @param session - bearer credential from the Host account seam.
   * @param signal - caller cancellation.
   * @returns the token; callers must keep it out of logs and user-visible text.
   */
  async relayEndpointToken(session: DirectorySession, signal?: AbortSignal): Promise<string> {
    const result = await this.request('/mobile/relay-endpoint-token', relayEndpointTokenSchema, {
      method: 'GET',
      session,
      ...signal === undefined ? {} : { signal },
    })
    return result.token
  }

  /**
   * Delete this computer from the account directory.
   *
   * @param session - bearer credential from the Host account seam.
   * @param deviceId - device id to remove.
   * @param signal - caller cancellation.
   */
  async remove(session: DirectorySession, deviceId: string, signal?: AbortSignal): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)
    const lifetime = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
    try {
      const response = await fetch(`${this.baseUrl}${API_PREFIX}/mobile/devices/${encodeURIComponent(deviceId)}`, {
        method: 'DELETE',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${session.token}`,
          'x-client': 'mauwork-desktop',
          'x-device-id': deviceId,
        },
        signal: lifetime,
      })
      if (response.status === 204) return
      const body = await response.text()
      let parsed: unknown
      try {
        parsed = body.length === 0 ? {} : JSON.parse(body) as unknown
      } catch (error) {
        throw new DirectoryRequestError('PROTOCOL', `directory returned a non-JSON response (HTTP ${response.status})`, {
          httpStatus: response.status,
          cause: error,
        })
      }
      const envelope = envelopeSchema.safeParse(parsed)
      if (response.ok && envelope.success && envelope.data.code === 200) return
      throw this.envelopeFailure(parsed, response.status)
    } catch (error) {
      if (signal?.aborted === true) throw signal.reason
      if (controller.signal.aborted) {
        throw new DirectoryRequestError('TIMEOUT', `directory request timed out after ${this.timeoutMs}ms`, { cause: error })
      }
      throw this.transportFailure(error)
    } finally {
      clearTimeout(timer)
    }
  }

  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    request: {
      readonly method: 'GET' | 'POST'
      readonly session: DirectorySession
      readonly body?: unknown
      readonly deviceId?: string
      readonly signal?: AbortSignal
    },
  ): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)
    const signal = request.signal === undefined
      ? controller.signal
      : AbortSignal.any([request.signal, controller.signal])
    let response: Response
    try {
      response = await fetch(`${this.baseUrl}${API_PREFIX}${path}`, {
        method: request.method,
        headers: {
          accept: 'application/json',
          ...request.body === undefined ? {} : { 'content-type': 'application/json' },
          authorization: `Bearer ${request.session.token}`,
          'x-client': 'mauwork-desktop',
          ...request.deviceId === undefined ? {} : { 'x-device-id': request.deviceId },
        },
        ...request.body === undefined ? {} : { body: JSON.stringify(request.body) },
        signal,
      })
    } catch (error) {
      if (request.signal?.aborted === true) throw request.signal.reason
      if (controller.signal.aborted) {
        throw new DirectoryRequestError('TIMEOUT', `directory request timed out after ${this.timeoutMs}ms`, { cause: error })
      }
      throw this.transportFailure(error)
    } finally {
      clearTimeout(timer)
    }

    let parsed: unknown
    try {
      parsed = await response.json() as unknown
    } catch (error) {
      throw new DirectoryRequestError('PROTOCOL', `directory returned a non-JSON response (HTTP ${response.status})`, {
        httpStatus: response.status,
        cause: error,
      })
    }
    const envelope = envelopeSchema.safeParse(parsed)
    if (!envelope.success) {
      throw new DirectoryRequestError('PROTOCOL', `directory returned an invalid response envelope (HTTP ${response.status})`, {
        httpStatus: response.status,
        cause: envelope.error,
      })
    }
    if (envelope.data.code !== 200 || !response.ok) throw this.envelopeFailure(parsed, response.status)
    const data = schema.safeParse(envelope.data.data)
    if (!data.success) {
      const issues = data.error.issues
        .map(issue => `${issue.path.length === 0 ? '(root)' : issue.path.join('.')}: ${issue.code}`)
        .join(', ')
      throw new DirectoryRequestError('PROTOCOL', `directory response is invalid for ${path}: ${issues}`, {
        httpStatus: response.status,
        cause: data.error,
        ...envelope.data.traceId === undefined ? {} : { traceId: envelope.data.traceId },
      })
    }
    return data.data
  }

  private envelopeFailure(parsed: unknown, status: number): DirectoryRequestError {
    const envelope = envelopeSchema.safeParse(parsed)
    if (!envelope.success) {
      return new DirectoryRequestError(status === 401 ? 'TOKEN_INVALID' : `HTTP_${status}`,
        `directory request failed (HTTP ${status})`, { httpStatus: status })
    }
    const message = (envelope.data.msg ?? '') !== '' ? envelope.data.msg : `directory request failed (HTTP ${status})`
    return new DirectoryRequestError(
      envelope.data.errorCode
        ?? (status === 401 || envelope.data.code === 401 ? 'TOKEN_INVALID' : `HTTP_${status}`),
      message ?? `directory request failed (HTTP ${status})`,
      {
        httpStatus: status,
        ...envelope.data.traceId === undefined ? {} : { traceId: envelope.data.traceId },
      },
    )
  }

  private transportFailure(error: unknown): DirectoryRequestError {
    if (error instanceof DirectoryRequestError) return error
    return new DirectoryRequestError('NETWORK', 'directory request failed before a response arrived', { cause: error })
  }
}
