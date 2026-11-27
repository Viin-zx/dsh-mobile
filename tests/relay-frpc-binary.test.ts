import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findPackageRoot } from '../src/package-root.js'
import { resolveFrpcBinary } from '../src/relay/frpc-binary.js'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  temporaryRoots.push(root)
  return root
}

describe('frpc binary location', () => {
  it('walks from a bundled lib/ module up to the package root', async () => {
    const root = await temporaryRoot('dsh-mobile-package-root-')
    await writeFile(join(root, 'package.json'), '{}\n')
    const bundledDirectory = join(root, 'lib')
    await mkdir(bundledDirectory)
    expect(findPackageRoot(bundledDirectory)).toBe(root)
  })

  it('fails loudly when no ancestor holds package.json', async () => {
    const root = await temporaryRoot('dsh-mobile-package-root-missing-')
    expect(() => findPackageRoot(root)).toThrow('package root not found')
  })

  it('prefers the platform binary shipped beside the package', async () => {
    const root = await temporaryRoot('dsh-mobile-frpc-platform-')
    const suffix = process.platform === 'win32' ? '.exe' : ''
    await mkdir(join(root, 'bin'))
    await writeFile(join(root, 'bin', `frpc${suffix}`), '')
    await writeFile(join(root, 'bin', `frpc-${process.platform}-${process.arch}${suffix}`), '')
    expect(resolveFrpcBinary(root)).toBe(join(root, 'bin', `frpc-${process.platform}-${process.arch}${suffix}`))
  })

  it('falls back to the unsuffixed binary and reports absence', async () => {
    const root = await temporaryRoot('dsh-mobile-frpc-fallback-')
    const suffix = process.platform === 'win32' ? '.exe' : ''
    expect(resolveFrpcBinary(root)).toBeUndefined()
    await mkdir(join(root, 'bin'))
    await writeFile(join(root, 'bin', `frpc${suffix}`), '')
    expect(resolveFrpcBinary(root)).toBe(join(root, 'bin', `frpc${suffix}`))
  })
})