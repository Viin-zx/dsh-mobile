import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NonceStore } from '../src/directory/nonce-store.js'

const roots: string[] = []

async function nonceFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mauwork-nonces-'))
  roots.push(directory)
  return join(directory, 'directory-nonces.json')
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('ticket nonce store', () => {
  it('accepts a ticket id once and rejects a replay', async () => {
    const store = new NonceStore(await nonceFile(), { now: () => 1_000 })
    expect(await store.consume('ticket-1')).toBe(true)
    expect(await store.consume('ticket-1')).toBe(false)
    expect(await store.consume('ticket-2')).toBe(true)
  })

  it('persists across instances', async () => {
    const file = await nonceFile()
    expect(await new NonceStore(file, { now: () => 1_000 }).consume('ticket-1')).toBe(true)
    expect(await new NonceStore(file, { now: () => 1_001 }).consume('ticket-1')).toBe(false)
  })

  it('allows reuse after the retention window expires', async () => {
    const file = await nonceFile()
    let now = 1_000
    const store = new NonceStore(file, { now: () => now, retentionMs: 600_000 })
    expect(await store.consume('ticket-1')).toBe(true)
    now += 599_999
    expect(await store.consume('ticket-1')).toBe(false)
    now += 1
    expect(await store.consume('ticket-1')).toBe(true)
  })

  it('prunes expired ids from disk', async () => {
    const file = await nonceFile()
    let now = 1_000
    const store = new NonceStore(file, { now: () => now, retentionMs: 100 })
    await store.consume('old')
    now += 50
    await store.consume('fresh')
    now += 60
    expect(await store.prune()).toBe(1)
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { entries: [string, number][] }
    expect(parsed.entries.map(([id]) => id)).toEqual(['fresh'])
  })

  it('recovers from a corrupt file without throwing', async () => {
    const file = await nonceFile()
    await writeFile(file, 'not json at all', 'utf8')
    const store = new NonceStore(file, { now: () => 5 })
    expect(await store.consume('ticket-1')).toBe(true)
    const files = await readdir(join(file, '..'))
    expect(files).toContain('directory-nonces.json')
  })

  it('accepts only one of many concurrent redemptions', async () => {
    const store = new NonceStore(await nonceFile(), { now: () => 1_000 })
    const results = await Promise.all(Array.from({ length: 10 }, () => store.consume('same-ticket')))
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  it('rejects malformed ticket ids', async () => {
    const store = new NonceStore(await nonceFile())
    await expect(store.consume('')).rejects.toThrow(TypeError)
    await expect(store.consume('x'.repeat(513))).rejects.toThrow(TypeError)
  })
})
