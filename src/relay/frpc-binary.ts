/**
 * Locate the frpc executable shipped beside this package.
 *
 * Packaging owns the actual files; an installation without them keeps the
 * account directory running but reports no relay connection.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { packageRoot } from '../package-root.js'

/**
 * Resolve the platform frpc binary.
 *
 * @param root - package root; defaults to this package's root.
 * @returns the absolute path, or `undefined` when this installation has none.
 */
export function resolveFrpcBinary(root = packageRoot): string | undefined {
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const candidates = [
    join(root, 'bin', `frpc-${process.platform}-${process.arch}${suffix}`),
    join(root, 'bin', `frpc${suffix}`),
  ]
  return candidates.find(candidate => existsSync(candidate))
}
