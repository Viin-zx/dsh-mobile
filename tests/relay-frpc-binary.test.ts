import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findPackageRoot } from '../src/package-root.js'
import { resolveFrpcBinary, verifyFrpcBinary } from '../src/relay/frpc-binary.js'

const temporaryRoots: string[] = []
const platformName = `frpc-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  temporaryRoots.push(root)
  return root
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

async function writeBinary(root: string, name: string, content: string): Promise<string> {
  const directory = join(root, 'bin')
  await mkdir(directory, { recursive: true })
  const path = join(directory, name)
  await writeFile(path, content)
  return path
}

async function writeManifest(root: string, targets: Array<{ output: string, binarySha256: string }>): Promise<void> {
  const directory = join(root, 'bin')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'frpc-manifest.json'), JSON.stringify({ targets }))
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
    await writeBinary(root, `frpc-${process.platform}-${process.arch}${suffix}`, '')
    await writeBinary(root, `frpc${suffix}`, '')
    expect(resolveFrpcBinary(root)).toBe(join(root, 'bin', platformName))
  })

  it('ignores an unsuffixed binary and reports absence', async () => {
    const root = await temporaryRoot('dsh-mobile-frpc-fallback-')
    const suffix = process.platform === 'win32' ? '.exe' : ''
    expect(resolveFrpcBinary(root)).toBeUndefined()
    await writeBinary(root, `frpc${suffix}`, '')
    expect(resolveFrpcBinary(root)).toBeUndefined()
  })
})

describe('frpc binary verification', () => {
  it('accepts the platform binary that matches the pinned digest', async () => {
    const root = await temporaryRoot('dsh-mobile-frpc-verified-')
    const content = 'pinned-frpc-bytes'
    const path = await writeBinary(root, platformName, content)
    await writeManifest(root, [{ output: platformName, binarySha256: digest(content) }])
    expect(verifyFrpcBinary(path, root)).toBe(true)
  })

  it('rejects a binary whose bytes no longer match', async () => {
    const root = await temporaryRoot('dsh-mobile-frpc-tampered-')
    const path = await writeBinary(root, platformName, 'replaced-frpc-bytes')
    await writeManifest(root, [{ output: platformName, binarySha256: digest('pinned-frpc-bytes') }])
    expect(verifyFrpcBinary(path, root)).toBe(false)
  })

  it('rejects a binary without a packaged manifest', async () => {
    const root = await temporaryRoot('dsh-mobile-frpc-unlisted-')
    const content = 'unlisted-frpc-bytes'
    const path = await writeBinary(root, platformName, content)
    expect(verifyFrpcBinary(path, root)).toBe(false)
    await writeManifest(root, [{ output: 'frpc-other-arch', binarySha256: digest(content) }])
    expect(verifyFrpcBinary(path, root)).toBe(false)
  })
})
