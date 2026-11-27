import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { packageRoot as installedPackageRoot } from '../package-root.js'

export interface MobilePushAssetResponse {
  readonly contentType: 'application/manifest+json; charset=utf-8' | 'image/png'
  readonly body: string | Uint8Array
}

const ICON_FILES: Readonly<Record<string, string>> = Object.freeze({
  '/mobile-access/push/icon-180.png': 'icon-180.png',
  '/mobile-access/push/icon-192.png': 'icon-192.png',
  '/mobile-access/push/icon-512.png': 'icon-512.png',
})
const MANIFEST_PATH = '/mobile-access/push/manifest.webmanifest'
const MANIFEST = JSON.stringify({
  id: '/',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  icons: [
    { src: '/mobile-access/push/icon-180.png', sizes: '180x180', type: 'image/png' },
    { src: '/mobile-access/push/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/mobile-access/push/icon-512.png', sizes: '512x512', type: 'image/png' },
  ],
})

/** Create a fixed-allowlist loader rooted at a package root containing assets/mobile-push. */
export function createMobilePushAssetLoader(packageRoot: string): (path: string) => Promise<MobilePushAssetResponse | undefined> {
  const root = resolve(packageRoot)
  return async path => {
    if (path === MANIFEST_PATH) return { contentType: 'application/manifest+json; charset=utf-8', body: MANIFEST }
    const filename = ICON_FILES[path]
    if (!filename) return undefined
    const body = await readFile(join(root, 'assets', 'mobile-push', filename))
    return { contentType: 'image/png', body }
  }
}

const loadFromPackage = createMobilePushAssetLoader(installedPackageRoot)

/** Return only a known push manifest/icon; optional packageRoot enables explicit host injection. */
export function mobilePushAsset(path: string, root = installedPackageRoot): Promise<MobilePushAssetResponse | undefined> {
  return root === installedPackageRoot ? loadFromPackage(path) : createMobilePushAssetLoader(root)(path)
}
