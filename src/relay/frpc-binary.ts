/**
 * Locate and verify the frpc executable shipped beside this package.
 *
 * `bin/frpc-manifest.json` pins the SHA-256 of every binary that packaging
 * produced. A candidate missing from that manifest, or whose bytes disagree
 * with it, is never handed to the relay supervisor: the account directory keeps
 * running and reports no relay connection instead.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { packageRoot } from '../package-root.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readPinnedDigest(root: string, output: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(root, 'bin', 'frpc-manifest.json'), 'utf8'))
  } catch {
    // Without the packaged manifest nothing can vouch for the binary.
    return undefined
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.targets)) return undefined
  for (const target of parsed.targets) {
    if (!isRecord(target)) continue
    const { output: name, binarySha256 } = target
    if (name === output && typeof binarySha256 === 'string') {
      return binarySha256
    }
  }
  return undefined
}

/**
 * Resolve the platform frpc binary.
 *
 * @param root - package root; defaults to this package's root.
 * @returns the absolute path, or `undefined` when this installation has none.
 */
export function resolveFrpcBinary(root = packageRoot): string | undefined {
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const candidate = join(root, 'bin', `frpc-${process.platform}-${process.arch}${suffix}`)
  return existsSync(candidate) ? candidate : undefined
}

/**
 * Check a resolved binary against the SHA-256 pinned by packaging.
 *
 * @param path - candidate executable returned by {@link resolveFrpcBinary}.
 * @param root - package root holding `bin/frpc-manifest.json`.
 * @returns whether the file exists, is listed for its name, and matches its digest.
 */
export function verifyFrpcBinary(path: string, root = packageRoot): boolean {
  const expected = readPinnedDigest(root, basename(path))
  if (expected === undefined) return false
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex') === expected
  } catch {
    // An unreadable candidate cannot be started either; only the caller decides
    // what to report.
    return false
  }
}
