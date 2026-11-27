/**
 * Locate the installed package root from the running module.
 *
 * The host bundle runs from `lib/` while source runs from `src/...`; walking up
 * to the nearest package.json anchors both layouts without hardcoding the
 * package name, depth, or process.cwd().
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Walk up from one directory to the nearest package.json.
 *
 * @param start - directory of the calling module.
 * @returns the package root directory.
 * @throws Error when no ancestor holds package.json.
 */
export function findPackageRoot(start: string): string {
  let directory = start
  for (;;) {
    if (existsSync(join(directory, 'package.json'))) return directory
    const parent = dirname(directory)
    if (parent === directory) throw new Error('package root not found')
    directory = parent
  }
}

/** Package root of the bundled host module. */
export const packageRoot = findPackageRoot(dirname(fileURLToPath(import.meta.url)))
