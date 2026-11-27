import { describe, expect, it } from 'vitest'
import { localizedDiagnosticEntryCopy } from '../src/client.js'
import { DIAGNOSTIC_REASON_MESSAGES } from '../src/client-messages.js'

describe.each(['en', 'it', 'zh'] as const)('diagnostic copy (%s)', locale => {
  const catalog = DIAGNOSTIC_REASON_MESSAGES[locale] as Readonly<Record<string, readonly [string, string]>>

  it('localizes every deterministic reason with a non-empty detail and any required action', () => {
    const englishKeys = Object.keys(DIAGNOSTIC_REASON_MESSAGES.en).sort()
    const englishCatalog = DIAGNOSTIC_REASON_MESSAGES.en as Readonly<Record<string, readonly [string, string]>>
    expect(Object.keys(DIAGNOSTIC_REASON_MESSAGES[locale]).sort()).toEqual(englishKeys)
    for (const key of englishKeys) {
      expect(catalog[key]![0].length, key).toBeGreaterThan(0)
      // Informational entries carry no action; every reason the Host asks the user
      // to act on must keep one in each locale.
      if (englishCatalog[key]![1] !== '') expect(catalog[key]![1].length, key).toBeGreaterThan(0)
    }
  })

  it('retains Host copy for unrecognized diagnostic reasons', () => {
    for (const reason of ['new-diagnostic-reason', 'constructor']) {
      expect(localizedDiagnosticEntryCopy({ reason, detail: 'Host detail', action: 'Host action' }, locale))
        .toMatchObject({ detail: 'Host detail', action: 'Host action' })
    }
  })

  it('retains complete versions and omits incomplete version fields', () => {
    const versions = { plugin: '1.2.3', dsh: '4.5.6', minimumAndroidApp: '7.8.9' }
    expect(localizedDiagnosticEntryCopy({ reason: 'versions-current' }, locale, versions).detail)
      .toBe(`${catalog['versions-current']![0]} plugin 1.2.3, DSH 4.5.6, Android 7.8.9.`)
    expect(localizedDiagnosticEntryCopy({ reason: 'versions-current' }, locale, { plugin: '1.2.3' }).detail)
      .toBe(catalog['versions-current']![0])
  })

  it('interpolates interface and endpoint facts', () => {
    expect(localizedDiagnosticEntryCopy({ reason: 'network-interface', facts: { interfaceName: 'Wi-Fi' } }, locale).detail)
      .toBe(catalog['network-interface']![0].replace('{interfaceName}', 'Wi-Fi'))
    expect(localizedDiagnosticEntryCopy({ reason: 'lan-ready', facts: { endpointSuffix: 'https://192.168.0.x:3443' } }, locale).detail)
      .toBe(catalog['lan-ready']![0].replace('{endpointSuffix}', 'https://192.168.0.x:3443'))
  })

  it('falls back to empty facts instead of printing placeholders verbatim', () => {
    for (const reason of ['network-interface', 'lan-ready']) {
      expect(localizedDiagnosticEntryCopy({ reason }, locale).detail).not.toContain('{')
    }
  })
})
