import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { PairKeyCache, PairKeyError } from '../src/directory/pair-key.js'

const keys = generateKeyPairSync('ed25519')
const otherKeys = generateKeyPairSync('ed25519')
const rsaKeys = generateKeyPairSync('rsa', { modulusLength: 2_048 })

function spki(key: KeyObject): string {
  return (key.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url')
}

interface Captured {
  readonly url: string
  readonly accept: string | undefined
}

const servers: Server[] = []
const requests: Captured[] = []

afterEach(async () => {
  requests.splice(0)
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })))
})

async function startBackend(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    requests.push({ url: request.url ?? '', accept: request.headers.accept })
    handler(request, response)
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${address.port}`
}

function publish(response: ServerResponse, payload: unknown, status = 200): void {
  response.statusCode = status
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(payload))
}

function envelope(entries: readonly unknown[], code = 200): unknown {
  return { code, msg: '', data: { keys: entries } }
}

async function rejection(promise: Promise<unknown>): Promise<PairKeyError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof PairKeyError) return error
    throw error
  }
  throw new Error('expected the lookup to fail')
}

describe('pairing key cache', () => {
  it('fetches the published key once and caches it', async () => {
    const baseUrl = await startBackend((_request, response) => {
      publish(response, envelope([{ kid: 'k1', alg: 'EdDSA', publicKey: spki(keys.publicKey) }]))
    })
    const cache = new PairKeyCache({ baseUrl: `${baseUrl}/` })

    expect((await cache.publicKey('k1'))?.export({ format: 'pem', type: 'spki' }))
      .toBe(keys.publicKey.export({ format: 'pem', type: 'spki' }))
    await cache.publicKey('k1')

    expect(requests).toEqual([{ url: '/mio/client/v1/mobile/pair-key', accept: 'application/json' }])
  })

  it('refreshes on an unknown key id so rotations apply without a restart', async () => {
    let current = [{ kid: 'k1', publicKey: spki(keys.publicKey) }]
    const baseUrl = await startBackend((_request, response) => { publish(response, envelope(current)) })
    const cache = new PairKeyCache({ baseUrl })
    expect(await cache.publicKey('k1')).toBeDefined()

    current = [{ kid: 'k2', publicKey: spki(otherKeys.publicKey) }]
    const rotated = await cache.publicKey('k2')
    expect(rotated?.asymmetricKeyType).toBe('ed25519')
    expect(requests).toHaveLength(2)
    expect(await cache.publicKey('k1')).toBeUndefined()
  })

  it('refetches once the cache is stale', async () => {
    let now = 1_000_000
    const baseUrl = await startBackend((_request, response) => {
      publish(response, envelope([{ kid: 'k1', publicKey: spki(keys.publicKey) }]))
    })
    const cache = new PairKeyCache({ baseUrl, maxAgeMs: 1_000, now: () => now })
    await cache.publicKey('k1')
    now += 999
    await cache.publicKey('k1')
    expect(requests).toHaveLength(1)
    now += 2
    await cache.publicKey('k1')
    expect(requests).toHaveLength(2)
  })

  it('skips malformed and non-Ed25519 entries while keeping usable keys', async () => {
    const baseUrl = await startBackend((_request, response) => {
      publish(response, envelope([
        { kid: 'bad', publicKey: 'not-base64url-der' },
        { kid: 'rsa', publicKey: spki(rsaKeys.publicKey) },
        { kid: 'hmac', alg: 'HS256', publicKey: spki(keys.publicKey) },
        { kid: 'good', alg: 'EdDSA', publicKey: spki(keys.publicKey) },
      ]))
    })
    const cache = new PairKeyCache({ baseUrl })

    expect(await cache.publicKey('good')).toBeDefined()
    expect(await cache.publicKey('bad')).toBeUndefined()
    expect(await cache.publicKey('rsa')).toBeUndefined()
    expect(await cache.publicKey('hmac')).toBeUndefined()
  })

  it('shares one fetch between concurrent lookups', async () => {
    const baseUrl = await startBackend((_request, response) => {
      publish(response, envelope([{ kid: 'k1', publicKey: spki(keys.publicKey) }]))
    })
    const cache = new PairKeyCache({ baseUrl })
    const results = await Promise.all([cache.publicKey('k1'), cache.publicKey('k1'), cache.publicKey('k1')])
    expect(results.every(result => result !== undefined)).toBe(true)
    expect(requests).toHaveLength(1)
  })

  it('reports transport, status, and protocol failures distinctly', async () => {
    let failMode = 'status'
    const baseUrl = await startBackend((_request, response) => {
      if (failMode === 'status') publish(response, { code: 500, msg: 'boom', data: null }, 500)
      else if (failMode === 'text') {
        response.statusCode = 200
        response.end('<html>not json</html>')
      } else if (failMode === 'code') publish(response, envelope([], 403))
      else if (failMode === 'schema') publish(response, { code: 200, data: { keys: 'nope' } })
      else publish(response, envelope([{ kid: 'k1', publicKey: spki(keys.publicKey) }]))
    })
    const cache = new PairKeyCache({ baseUrl })

    expect((await rejection(cache.publicKey('k1'))).code).toBe('HTTP_500')
    failMode = 'text'
    expect((await rejection(cache.publicKey('k1'))).code).toBe('PROTOCOL')
    failMode = 'code'
    expect((await rejection(cache.publicKey('k1'))).code).toBe('PROTOCOL')
    failMode = 'schema'
    expect((await rejection(cache.publicKey('k1'))).code).toBe('PROTOCOL')
  })

  it('wraps a fetch failure as a network error', async () => {
    const cache = new PairKeyCache({
      baseUrl: 'http://127.0.0.1:1',
      fetch: async () => { throw new Error('connection refused') },
    })
    expect((await rejection(cache.publicKey('k1'))).code).toBe('NETWORK')
  })
})
