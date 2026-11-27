import { describe, expect, it } from 'vitest'
import { DIRECTORY_DEFAULTS, resolveDirectoryConfig } from '../src/directory/config.js'

describe('directory configuration', () => {
  it('is disabled when the section is absent or explicitly off', () => {
    expect(resolveDirectoryConfig(undefined)).toBeUndefined()
    expect(resolveDirectoryConfig({ enabled: false })).toBeUndefined()
  })

  it('applies the documented defaults', () => {
    expect(resolveDirectoryConfig({})).toEqual({
      enabled: true,
      deviceName: undefined,
      requireApproval: false,
      approvalTimeoutMs: 60_000,
      heartbeatIntervalMs: 30_000,
      allowInsecureLan: false,
    })
    expect(DIRECTORY_DEFAULTS).toEqual({
      requireApproval: false,
      approvalTimeoutMs: 60_000,
      heartbeatIntervalMs: 30_000,
      allowInsecureLan: false,
    })
  })

  it('keeps explicit values and the optional device name', () => {
    expect(resolveDirectoryConfig({
      deviceName: '书房电脑',
      requireApproval: true,
      approvalTimeoutMs: 30_000,
      heartbeatIntervalMs: 15_000,
      allowInsecureLan: true,
    })).toEqual({
      enabled: true,
      deviceName: '书房电脑',
      requireApproval: true,
      approvalTimeoutMs: 30_000,
      heartbeatIntervalMs: 15_000,
      allowInsecureLan: true,
    })
  })

  it('rejects heartbeats that are too fast or too slow', () => {
    expect(() => resolveDirectoryConfig({ heartbeatIntervalMs: 1_000 })).toThrow(/at least 5000/)
    expect(() => resolveDirectoryConfig({ heartbeatIntervalMs: 400_000 })).toThrow(/between 1 and 300000/)
    expect(() => resolveDirectoryConfig({ heartbeatIntervalMs: 30_000.5 })).toThrow(/integer/)
  })

  it('rejects an invalid approval timeout or device name', () => {
    expect(() => resolveDirectoryConfig({ approvalTimeoutMs: 0 })).toThrow(/approvalTimeoutMs/)
    expect(() => resolveDirectoryConfig({ approvalTimeoutMs: 700_000 })).toThrow(/approvalTimeoutMs/)
    expect(() => resolveDirectoryConfig({ deviceName: 'x'.repeat(257) })).toThrow(/deviceName/)
    expect(() => resolveDirectoryConfig({ deviceName: 42 as unknown as string })).toThrow(/deviceName/)
  })
})
