import { describe, expect, it } from 'vitest'
import { parseRelayEndpoint, relayCustomDomain, renderFrpcConfig } from '../src/relay/frpc-config.js'

const BASE = {
  serverAddr: 'relay.mauwork.test',
  serverPort: 7000,
  user: 'device-1',
  customDomain: 'dev-test1234.relay.mauwork.test',
  proxyName: 'dev-test1234',
  localHost: '127.0.0.1',
  localPort: 3443,
  lease: 'header.payload.signature',
  adminPort: 45_678,
  logFile: 'C:/state/relay/frpc.log',
}

describe('frpc config', () => {
  it('renders the proxy, lease metadata, and admin API', () => {
    const text = renderFrpcConfig(BASE)
    expect(text).toContain('serverAddr = "relay.mauwork.test"')
    expect(text).toContain('serverPort = 7000')
    expect(text).toContain('user = "device-1"')
    expect(text).toContain('loginFailExit = true')
    expect(text).toContain('[webServer]')
    expect(text).toContain('port = 45678')
    expect(text).toContain('[[proxies]]')
    expect(text).toContain('type = "https"')
    expect(text).toContain('customDomains = ["dev-test1234.relay.mauwork.test"]')
    expect(text).toContain('localIP = "127.0.0.1"')
    expect(text).toContain('localPort = 3443')
    expect(text).toContain('metadatas = { lease = "header.payload.signature" }')
    expect(text).not.toContain('[auth]')
  })

  it('renders token authentication only when configured', () => {
    const text = renderFrpcConfig({ ...BASE, authToken: 'shared-token' })
    expect(text).toContain('[auth]')
    expect(text).toContain('method = "token"')
    expect(text).toContain('token = "shared-token"')
    expect(text.indexOf('[auth]')).toBeLessThan(text.indexOf('[log]'))
  })

  it('parses control endpoints', () => {
    expect(parseRelayEndpoint('relay.mauwork.test:7000')).toEqual({ host: 'relay.mauwork.test', port: 7000 })
    expect(parseRelayEndpoint(' [::1]:7000 ')).toEqual({ host: '::1', port: 7000 })
    expect(parseRelayEndpoint('relay.mauwork.test')).toBeUndefined()
    expect(parseRelayEndpoint(':7000')).toBeUndefined()
    expect(parseRelayEndpoint('relay.mauwork.test:0')).toBeUndefined()
    expect(parseRelayEndpoint('relay.mauwork.test:http')).toBeUndefined()
  })

  it('extracts the HTTPS public hostname', () => {
    expect(relayCustomDomain('https://dev-test1234.relay.mauwork.test')).toBe('dev-test1234.relay.mauwork.test')
    expect(relayCustomDomain('http://dev-test1234.relay.mauwork.test')).toBeUndefined()
    expect(relayCustomDomain('not a url')).toBeUndefined()
  })
})
