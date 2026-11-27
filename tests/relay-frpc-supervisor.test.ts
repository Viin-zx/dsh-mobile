import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryRelay } from '../src/directory/directory-client.js'
import { FrpcSupervisor } from '../src/relay/frpc-supervisor.js'

const FAKE = fileURLToPath(new URL('./support/fake-frpc.mjs', import.meta.url))
const roots: string[] = []
const supervisors: FrpcSupervisor[] = []

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(supervisor => supervisor.stop()))
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

function relay(lease: string): DirectoryRelay {
  return {
    subdomain: 'dev-test1234',
    publicUrl: 'https://dev-test1234.relay.mauwork.test',
    endpoint: 'relay.mauwork.test:7000',
    lease,
    leaseExpiresAt: Date.now() + 600_000,
  }
}

interface RunEntry {
  readonly event: 'start' | 'crash' | 'reload'
  readonly config?: string
}

async function setup(options: {
  status?: string
  crash?: boolean
  reloadStatus?: number
  target?: () => { host: string, port: number } | undefined
  stallMs?: number
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mauwork-frpc-'))
  roots.push(directory)
  const log = join(directory, 'runs.jsonl')
  const metaPath = join(directory, 'meta.json')
  const crashFile = join(directory, 'crash-once')
  await writeFile(metaPath, JSON.stringify({
    log,
    status: options.status ?? 'running',
    crashFile,
    ...options.reloadStatus === undefined ? {} : { reloadStatus: options.reloadStatus },
  }))
  if (options.crash === true) await writeFile(crashFile, '1')

  const connected: boolean[] = []
  const errors: string[] = []
  const configPath = join(directory, 'relay', 'frpc.toml')
  const supervisor = new FrpcSupervisor({
    command: [process.execPath, FAKE, metaPath],
    configPath,
    logFile: join(directory, 'relay', 'frpc.log'),
    localTarget: options.target ?? (() => ({ host: '127.0.0.1', port: 3443 })),
    pollIntervalMs: 50,
    restartBaseMs: 50,
    restartMaxMs: 200,
    ...options.stallMs === undefined ? {} : { stallMs: options.stallMs },
    onConnected: value => { connected.push(value) },
    onError: (error, context) => { errors.push(`${context}: ${String(error)}`) },
  })
  supervisors.push(supervisor)

  async function runs(): Promise<RunEntry[]> {
    if (!existsSync(log)) return []
    return (await readFile(log, 'utf8')).split('\n').filter(line => line !== '')
      .map(line => JSON.parse(line) as RunEntry)
  }

  return { supervisor, connected, errors, configPath, runs }
}

describe('frpc supervisor', () => {
  it('starts frpc with the lease and reports the connection', async () => {
    const test = await setup()
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(() => { expect(test.connected).toContain(true) }, { timeout: 10_000 })

    const config = await readFile(test.configPath, 'utf8')
    expect(config).toContain('serverAddr = "relay.mauwork.test"')
    expect(config).toContain('serverPort = 7000')
    expect(config).toContain('user = "device-1"')
    expect(config).toContain('customDomains = ["dev-test1234.relay.mauwork.test"]')
    expect(config).toContain('localPort = 3443')
    expect(config).toContain('metadatas = { lease = "lease-1" }')
    expect((await test.runs()).filter(entry => entry.event === 'start')).toHaveLength(1)

    await test.supervisor.stop()
    expect(test.connected.at(-1)).toBe(false)
  })

  it('rewrites the lease and reloads the running process instead of replacing it', async () => {
    const test = await setup()
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(() => { expect(test.connected).toContain(true) }, { timeout: 10_000 })

    await test.supervisor.update(relay('lease-2'), 'device-1')
    expect(await readFile(test.configPath, 'utf8')).toContain('metadatas = { lease = "lease-2" }')
    await vi.waitFor(async () => {
      expect((await test.runs()).filter(entry => entry.event === 'reload')).toHaveLength(1)
    }, { timeout: 10_000 })
    expect((await test.runs()).filter(entry => entry.event === 'start')).toHaveLength(1)
    expect(test.connected.filter(value => value === false)).toHaveLength(0)
  })

  it('replaces the process when the reload is refused', async () => {
    const test = await setup({ reloadStatus: 400 })
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(() => { expect(test.connected).toContain(true) }, { timeout: 10_000 })

    await test.supervisor.update(relay('lease-2'), 'device-1')
    await vi.waitFor(async () => {
      expect((await test.runs()).filter(entry => entry.event === 'start').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 10_000 })
    expect(test.errors.join('\n')).toContain('reload')
  })

  it('restarts after an unexpected exit and reconnects', async () => {
    const test = await setup({ crash: true })
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(() => { expect(test.connected).toContain(true) }, { timeout: 10_000 })

    const entries = await test.runs()
    expect(entries[0]?.event).toBe('start')
    expect(entries[1]?.event).toBe('crash')
    expect(entries.filter(entry => entry.event === 'start').length).toBeGreaterThanOrEqual(2)
    expect(test.errors.join('\n')).toContain('frpc exited')
  })

  it('replaces a process whose proxy the relay rejected', async () => {
    const test = await setup({ status: 'start error' })
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(async () => {
      expect((await test.runs()).filter(entry => entry.event === 'start').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 10_000 })
    expect(test.errors.join('\n')).toContain('proxy error')
    expect(test.connected).not.toContain(true)
  })

  it('keeps retrying with backoff while the relay stays unreachable', async () => {
    const test = await setup({ status: 'waiting', stallMs: 150 })
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(async () => {
      expect((await test.runs()).filter(entry => entry.event === 'start').length).toBeGreaterThanOrEqual(2)
    }, { timeout: 10_000 })
    expect(test.connected).not.toContain(true)
    expect(test.errors.join('\n')).toContain('stayed unconnected past the stall window')
  })

  it('waits for the gateway before starting', async () => {
    let target: { host: string, port: number } | undefined
    const test = await setup({ target: () => target })
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(await test.runs()).toHaveLength(0)
    expect(test.errors.join('\n')).toContain('mobile gateway is not listening')

    target = { host: '127.0.0.1', port: 3443 }
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(() => { expect(test.connected).toContain(true) }, { timeout: 10_000 })
  })

  it('suspends without retiring and starts again with fresh relay facts', async () => {
    const test = await setup()
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(() => { expect(test.connected).toContain(true) }, { timeout: 10_000 })
    await test.supervisor.suspend()
    expect(test.connected.at(-1)).toBe(false)
    const starts = (await test.runs()).filter(entry => entry.event === 'start').length

    await test.supervisor.update(relay('lease-2'), 'device-1')
    await vi.waitFor(async () => {
      expect((await test.runs()).filter(entry => entry.event === 'start').length).toBe(starts + 1)
    }, { timeout: 10_000 })
    expect(await readFile(test.configPath, 'utf8')).toContain('metadatas = { lease = "lease-2" }')
  })

  it('stops the child and ignores later updates', async () => {
    const test = await setup()
    await test.supervisor.update(relay('lease-1'), 'device-1')
    await vi.waitFor(() => { expect(test.connected).toContain(true) }, { timeout: 10_000 })
    await test.supervisor.stop()

    const starts = (await test.runs()).filter(entry => entry.event === 'start').length
    await test.supervisor.update(relay('lease-2'), 'device-1')
    await new Promise(resolve => setTimeout(resolve, 150))
    expect((await test.runs()).filter(entry => entry.event === 'start')).toHaveLength(starts)
  })
})
