import { describe, expect, it } from 'vitest'
import {
  collectConnectionDiagnostics,
  hasCompetingRemoteChannelBoot,
  type DiagnosticSnapshot,
} from '../src/diagnostics.js'

const healthy: DiagnosticSnapshot = {
  dshVersion: '0.1.1-rc.2',
  lan: {
    running: true,
    origin: 'https://192.168.0.101:3443',
    configuredInterface: 'Wi-Fi',
    interfaceName: 'Wi-Fi',
    port: 3443,
  },
}

describe('connection diagnostics', () => {
  it('recognizes only an active third-party remote boot script row', () => {
    expect(hasCompetingRemoteChannelBoot([{ kind: 'script', text: '(function(){w["__DSH_REMOTE_CHANNEL_BOOT__"]=seat})();' }])).toBe(true)
    const externalScript = [{ kind: 'script-src', src: '/plugins/remote.js' }]
    expect(hasCompetingRemoteChannelBoot(externalScript)).toBe(false)
    expect(hasCompetingRemoteChannelBoot([{ kind: 'script', text: 'window.__DSH_TRANSPORT__={ownsHost:true}' }])).toBe(false)
    expect(hasCompetingRemoteChannelBoot([])).toBe(false)
  })

  it('explains a competing remote pairing flow without treating its code as a DSH Mobile token', async () => {
    const result = await collectConnectionDiagnostics({ ...healthy, competingRemoteChannelBoot: true }, {
      firewall: async () => ({ state: 'ready' }),
    })
    expect(result.overall).toBe('attention')
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'remote-plugin-conflict', status: 'warning', reason: 'competing-remote-channel', action: expect.stringContaining('不要混用两种配对码') }),
    ]))
  })

  it('reports an uninspected page as unverified instead of clear', async () => {
    const result = await collectConnectionDiagnostics({ ...healthy, indexInspectionUnavailable: true }, {
      firewall: async () => ({ state: 'ready' }),
    })
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'plugin-inspection', reason: 'plugin-inspection-unavailable', detail: expect.stringContaining('不能据此认定') }),
    ]))
  })

  it('reports missing inactive LAN setup as an optional next step rather than a failed connection', async () => {
    const result = await collectConnectionDiagnostics({
      ...healthy,
      lan: { configured: false, running: false },
    })

    expect(result.overall).toBe('ok')
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'network', status: 'info', reason: 'lan-setup-required', action: expect.stringContaining('选择网卡') }),
      expect.objectContaining({ id: 'lan', status: 'info', reason: 'lan-off' }),
      expect.objectContaining({ id: 'firewall', status: 'info', reason: 'firewall-inactive' }),
    ]))
  })

  it('summarizes a healthy LAN path without copying the exact address', async () => {
    const result = await collectConnectionDiagnostics(healthy, {
      firewall: async () => ({ state: 'ready' }),
    })

    expect(result.overall).toBe('ok')
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'lan', status: 'ok', reason: 'lan-ready', facts: { endpointSuffix: 'https://192.168.0.x:3443' } }),
      expect.objectContaining({ id: 'network', reason: 'network-interface', facts: { interfaceName: 'Wi-Fi' } }),
      expect.objectContaining({ id: 'firewall', status: 'ok', reason: 'firewall-ready' }),
      expect.objectContaining({ id: 'phone-network', reason: 'phone-network-unknown' }),
    ]))
    expect(result.report).toContain('https://192.168.0.x:3443')
    expect(result.report).not.toContain('192.168.0.101')
    expect(result.checks.some(entry => entry.id === 'remote')).toBe(false)
  })

  it('turns missing firewall rules into the shortest recovery action', async () => {
    const result = await collectConnectionDiagnostics(healthy, {
      firewall: async () => ({ state: 'missing' }),
    })

    expect(result.overall).toBe('attention')
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'firewall', status: 'warning', action: expect.stringContaining('不要关闭整个防火墙') }),
    ]))
  })

  it('reports an unavailable saved adapter and a failed LAN listener', async () => {
    const result = await collectConnectionDiagnostics({
      ...healthy,
      lan: { ...healthy.lan, networkError: 'interface-missing', running: false },
    })
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'network', status: 'info', reason: 'network-unavailable', action: expect.stringContaining('账号中继连接不受影响') }),
      expect.objectContaining({ id: 'lan', status: 'info', reason: 'lan-off' }),
    ]))
    expect(result.overall).toBe('ok')
  })
})
