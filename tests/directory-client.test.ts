import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DirectoryClient, DirectoryRequestError, normalizeDirectoryBaseUrl,
} from '../src/directory/directory-client.js'

interface Captured {
  readonly method: string
  readonly url: string
  readonly headers: IncomingMessage['headers']
  readonly body: unknown
}

const servers: Server[] = []

async function rejection<T>(promise: Promise<T>): Promise<DirectoryRequestError> {
  try {
    await promise
  } catch (error) {
    return error as DirectoryRequestError
  }
  throw new Error('expected the request to fail')
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })))
})

async function startBackend(
  handler: (request: Captured, response: ServerResponse) => void,
): Promise<{ baseUrl: string, requests: Captured[] }> {
  const requests: Captured[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => { chunks.push(chunk as Buffer) })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const captured = {
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: raw.length === 0 ? undefined : JSON.parse(raw) as unknown,
      }
      requests.push(captured)
      handler(captured, response)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests }
}

function envelope(data: unknown, code = 200): string {
  return JSON.stringify({ code, msg: '', data })
}

function silent(_request: Captured, _response: ServerResponse): void {
  // Intentionally never answers, so the client timeout path runs.
}

const RELAY = {
  subdomain: 'dev-a1b2c3d4',
  publicUrl: 'https://dev-a1b2c3d4.relay.mauwork.test',
  endpoint: 'relay.mauwork.test:7000',
  lease: 'header.payload.signature',
  leaseExpiresAt: 1_763_000_600_000,
}

const REGISTER_BODY = {
  deviceId: 'device-1',
  name: '书房电脑',
  platform: 'win32',
  clientVersion: '0.8.16',
  origins: [{ url: 'https://192.168.1.23:3443', kind: 'lan' as const, stable: false }],
  tlsFingerprint: 'sha256:ab',
  relayPublicKey: 'ed25519-spki',
}

describe('directory client', () => {
  it('normalizes the backend address and rejects credentials or queries', () => {
    expect(normalizeDirectoryBaseUrl('https://mio.test/prod-api/')).toBe('https://mio.test/prod-api')
    expect(normalizeDirectoryBaseUrl('http://localhost:8080')).toBe('http://localhost:8080')
    expect(() => normalizeDirectoryBaseUrl('ftp://mio.test')).toThrow(/HTTP\(S\)/)
    expect(() => normalizeDirectoryBaseUrl('https://user:pass@mio.test')).toThrow(/without credentials/)
    expect(() => normalizeDirectoryBaseUrl('https://mio.test?x=1')).toThrow(/without credentials/)
  })

  it('parses relay token when the backend issues one', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(envelope({
        deviceId: 'device-1',
        serverTime: 1_763_000_000_000,
        relay: { ...RELAY, authToken: 'shared-token' },
      }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const result = await client.register({ token: 'at-secret' }, REGISTER_BODY)
    expect(result.relay.authToken).toBe('shared-token')
  })

  it('treats an explicit null relay token as absent', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(envelope({
        deviceId: 'device-1',
        serverTime: 1_763_000_000_000,
        relay: { ...RELAY, authToken: null },
      }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const result = await client.register({ token: 'at-secret' }, REGISTER_BODY)
    expect(result.relay.authToken).toBeUndefined()
  })

  it('reads the relay endpoint token with a bearer-authorized GET', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(envelope({ token: 'endpoint-token' }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    await expect(client.relayEndpointToken({ token: 'at-secret' })).resolves.toBe('endpoint-token')

    expect(backend.requests).toHaveLength(1)
    expect(backend.requests[0]?.method).toBe('GET')
    expect(backend.requests[0]?.url).toBe('/mio/client/v1/mobile/relay-endpoint-token')
    expect(backend.requests[0]?.headers.authorization).toBe('Bearer at-secret')
    expect(backend.requests[0]?.headers['content-type']).toBeUndefined()
    expect(backend.requests[0]?.headers['x-device-id']).toBeUndefined()
  })

  it('rejects a relay endpoint token response without a token', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(envelope({}))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const failure = await rejection(client.relayEndpointToken({ token: 'at-secret' }))
    expect(failure.code).toBe('PROTOCOL')
  })

  it('registers with the bearer token and device headers and parses relay facts', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(envelope({ deviceId: 'device-1', serverTime: 1_763_000_000_000, relay: RELAY }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const result = await client.register({ token: 'at-secret' }, REGISTER_BODY)

    expect(result.relay).toEqual(RELAY)
    expect(result.relay.authToken).toBeUndefined()
    expect(backend.requests).toHaveLength(1)
    expect(backend.requests[0]?.method).toBe('POST')
    expect(backend.requests[0]?.url).toBe('/mio/client/v1/mobile/devices/register')
    expect(backend.requests[0]?.headers.authorization).toBe('Bearer at-secret')
    expect(backend.requests[0]?.headers['x-client']).toBe('mauwork-desktop')
    expect(backend.requests[0]?.headers['x-device-id']).toBe('device-1')
    expect(backend.requests[0]?.body).toEqual(REGISTER_BODY)
  })

  it('accepts a success envelope whose errorCode is explicitly null', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        code: 200,
        msg: '',
        data: { deviceId: 'device-1', serverTime: 1_763_000_000_000, relay: RELAY },
        errorCode: null,
        traceId: 't-1',
      }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const result = await client.register({ token: 'at-secret' }, REGISTER_BODY)

    expect(result.relay).toEqual(RELAY)
  })

  it('accepts explicit null account and relay for an unknown device', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        code: 200,
        msg: '',
        data: { known: false, serverTime: 1_763_000_000_000, account: null, relay: null, pendingActions: [] },
        errorCode: null,
        traceId: 't-1',
      }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const result = await client.heartbeat({ token: 'at' }, {
      deviceId: 'device-1', origins: [], clientVersion: '0.8.16', tlsFingerprint: '',
    })

    expect(result).toEqual({ known: false, serverTime: 1_763_000_000_000, pendingActions: [] })
  })

  it('reports an unknown device without relay facts and defaults pendingActions', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(envelope({ known: false, serverTime: 1_763_000_000_000 }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const result = await client.heartbeat({ token: 'at' }, {
      deviceId: 'device-1', origins: [], clientVersion: '0.8.16', tlsFingerprint: '',
    })

    expect(result).toEqual({ known: false, serverTime: 1_763_000_000_000, pendingActions: [] })
    expect(backend.requests[0]?.url).toBe('/mio/client/v1/mobile/devices/heartbeat')
    expect(backend.requests[0]?.body).toEqual({
      deviceId: 'device-1', origins: [], clientVersion: '0.8.16', tlsFingerprint: '',
    })
  })

  it('surfaces the backend error code and trace id', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(409, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ code: 409, msg: 'device is offline', data: null, errorCode: 'dev/offline', traceId: 't-1' }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const failure = await rejection(client.register({ token: 'at' }, REGISTER_BODY))

    expect(failure.code).toBe('dev/offline')
    expect(failure.options.httpStatus).toBe(409)
    expect(failure.options.traceId).toBe('t-1')
    expect(failure.message).not.toContain('at-secret')
  })

  it('maps a 401 without a backend code to TOKEN_INVALID', async () => {
    const backend = await startBackend((_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ code: 401, msg: 'token expired', data: null }))
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const failure = await rejection(client.heartbeat({ token: 'at' }, {
      deviceId: 'device-1', origins: [], clientVersion: '0.8.16', tlsFingerprint: '',
    }))

    expect(failure.code).toBe('TOKEN_INVALID')
  })

  it('rejects an invalid envelope and invalid data', async () => {
    const backend = await startBackend((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(request.url?.endsWith('/register')
        ? JSON.stringify({ code: 200, data: { deviceId: 'device-1', serverTime: 1 } })
        : 'not json')
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })
    const invalidData = await rejection(client.register({ token: 'at' }, REGISTER_BODY))
    const invalidJson = await rejection(client.heartbeat({ token: 'at' }, {
      deviceId: 'device-1', origins: [], clientVersion: '0.8.16', tlsFingerprint: '',
    }))

    expect(invalidData.code).toBe('PROTOCOL')
    expect(invalidData.message).toMatch(/relay/)
    expect(invalidJson.code).toBe('PROTOCOL')
  })

  it('accepts 204 and reports 404 when deleting a device', async () => {
    const backend = await startBackend((request, response) => {
      if (request.url?.endsWith('/missing')) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ code: 404, msg: 'not found', data: null, errorCode: 'dev/not-found' }))
        return
      }
      response.writeHead(204)
      response.end()
    })
    const client = new DirectoryClient({ baseUrl: backend.baseUrl })

    await expect(client.remove({ token: 'at' }, 'device-1')).resolves.toBeUndefined()
    expect(backend.requests[0]?.method).toBe('DELETE')
    expect(backend.requests[0]?.url).toBe('/mio/client/v1/mobile/devices/device-1')
    const failure = await rejection(client.remove({ token: 'at' }, 'missing'))
    expect(failure.code).toBe('dev/not-found')
  })

  it('times out an unanswered request', async () => {
    const backend = await startBackend(silent)
    const client = new DirectoryClient({ baseUrl: backend.baseUrl, timeoutMs: 50 })
    const failure = await rejection(client.heartbeat({ token: 'at' }, {
      deviceId: 'device-1', origins: [], clientVersion: '0.8.16', tlsFingerprint: '',
    }))

    expect(failure.code).toBe('TIMEOUT')
  })
})
