/**
 * Materialize the pinned FRP client binaries into `bin/` for packaging.
 *
 * `bin/frpc-manifest.json` is the only source of the FRP version, release
 * assets and SHA-256 digests: release tarballs carry the official binaries for
 * macOS (arm64, x64) and Windows (x64), while the plugin itself never downloads
 * at runtime. `prepack` runs this script, and `src/relay/frpc-binary.ts`
 * verifies the extracted binary against the same manifest before starting it.
 *
 * The downloaded executables stay untracked; only the manifest is committed.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { gunzipSync, inflateRawSync } from 'node:zlib'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = join(repositoryRoot, 'bin', 'frpc-manifest.json')
const binDirectory = join(repositoryRoot, 'bin')
const cacheDirectory = join(tmpdir(), 'mauwork-frpc')

/** Hatched progress is noisy in CI logs; one line per target says enough. */
async function sha256File(path) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest('hex')
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Read one NUL-padded ASCII field.
 * @param {Buffer} buffer archive bytes.
 * @param {number} start field offset.
 * @param {number} length field length.
 * @returns {string} trimmed field text.
 */
function readString(buffer, start, length) {
  const field = buffer.subarray(start, start + length)
  const end = field.indexOf(0)
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8').trim()
}

/**
 * Extract one file from a ZIP archive without third-party dependencies.
 * @param {Buffer} archive archive bytes.
 * @param {string} wanted basename to extract.
 * @returns {Buffer} extracted file bytes.
 */
function extractZipEntry(archive, wanted) {
  let eocd = -1
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65_557); offset--) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset
      break
    }
  }
  if (eocd === -1) throw new Error('ZIP end-of-central-directory record not found')
  const entryCount = archive.readUInt16LE(eocd + 10)
  let cursor = archive.readUInt32LE(eocd + 16)
  for (let index = 0; index < entryCount; index++) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP central directory entry is corrupt')
    const method = archive.readUInt16LE(cursor + 10)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const name = readString(archive, cursor + 46, nameLength)
    cursor += 46 + nameLength + extraLength + commentLength
    if (basename(name) !== wanted) continue
    if (archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP local file header is corrupt')
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const data = archive.subarray(localOffset + 30 + localNameLength + localExtraLength)
    if (method === 0) return Buffer.from(data.subarray(0, compressedSize))
    if (method === 8) return inflateRawSync(data.subarray(0, compressedSize))
    throw new Error(`ZIP entry ${name} uses unsupported compression method ${String(method)}`)
  }
  throw new Error(`ZIP archive does not contain ${wanted}`)
}

/**
 * Extract one file from a gzip-compressed tar archive.
 * @param {Buffer} gzipped archive bytes.
 * @param {string} wanted basename to extract.
 * @returns {Buffer} extracted file bytes.
 */
function extractTarEntry(gzipped, wanted) {
  const archive = gunzipSync(gzipped)
  let offset = 0
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const name = readString(header, 0, 100)
    const prefix = readString(header, 345, 155)
    const size = Number.parseInt(readString(header, 124, 12) || '0', 8)
    const type = String.fromCharCode(header[156])
    const dataStart = offset + 512
    if ((type === '0' || type === '\0') && basename(prefix === '' ? name : `${prefix}/${name}`) === wanted) {
      return Buffer.from(archive.subarray(dataStart, dataStart + size))
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  throw new Error(`tar archive does not contain ${wanted}`)
}

/**
 * Read one asset into the shared cache, downloading it when absent or stale.
 * @param {string} url pinned asset URL.
 * @param {string} asset asset file name.
 * @param {string} expectedSha256 published asset digest.
 * @returns {Promise<Buffer>} verified archive bytes.
 */
async function readArchive(url, asset, expectedSha256) {
  const cached = join(cacheDirectory, asset)
  try {
    const bytes = await readFile(cached)
    if (sha256Bytes(bytes) === expectedSha256) return bytes
  } catch {
    // A missing or truncated cache is re-downloaded below.
  }
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(120_000),
    headers: { 'user-agent': 'mauwork-mobile-access-pack' },
  })
  if (!response.ok || response.body === null) {
    throw new Error(`could not download ${url} (HTTP ${String(response.status)}); prepack needs access to the pinned GitHub release`)
  }
  await mkdir(cacheDirectory, { recursive: true })
  const partial = `${cached}.partial`
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial))
  const bytes = await readFile(partial)
  const digest = sha256Bytes(bytes)
  if (digest !== expectedSha256) {
    await rm(partial, { force: true })
    throw new Error(`${asset} SHA-256 mismatch: expected ${expectedSha256}, received ${digest}`)
  }
  await rename(partial, cached)
  return bytes
}

/**
 * Ensure one target executable matches its pinned digest.
 * @param {Record<string, string>} target manifest entry.
 * @param {string} baseUrl pinned release directory URL.
 * @param {{ checkOnly: boolean }} options whether to skip network and writes.
 * @returns {Promise<'present' | 'fetched' | 'missing'>} resulting state.
 */
async function ensureTarget(target, baseUrl, options) {
  const output = join(binDirectory, target.output)
  let current
  try {
    current = await stat(output)
  } catch {
    current = undefined
  }
  if (current !== undefined && current.isFile() && await sha256File(output) === target.binarySha256) {
    return 'present'
  }
  if (options.checkOnly) return 'missing'
  const archive = await readArchive(`${baseUrl}/${target.asset}`, target.asset, target.archiveSha256)
  const binary = target.asset.endsWith('.zip')
    ? extractZipEntry(archive, target.output.endsWith('.exe') ? 'frpc.exe' : 'frpc')
    : extractTarEntry(archive, 'frpc')
  const digest = sha256Bytes(binary)
  if (digest !== target.binarySha256) {
    throw new Error(`${target.output} SHA-256 mismatch: expected ${target.binarySha256}, extracted ${digest}`)
  }
  await mkdir(binDirectory, { recursive: true })
  const partial = `${output}.partial`
  await writeFile(partial, binary)
  await chmod(partial, 0o755)
  await rm(output, { force: true })
  await rename(partial, output)
  return 'fetched'
}

async function main() {
  const args = process.argv.slice(2)
  const checkOnly = args.includes('--check')
  const targetIndex = args.indexOf('--target')
  const only = targetIndex === -1 ? undefined : args[targetIndex + 1]
  if (targetIndex !== -1 && only === undefined) throw new Error('--target requires a manifest output name')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const targets = manifest.targets ?? []
  const selected = only === undefined ? targets : targets.filter(target => target.output === only)
  if (selected.length === 0) throw new Error(`frpc manifest has no target named ${String(only)}`)
  const failures = []
  for (const target of selected) {
    const state = await ensureTarget(target, manifest.baseUrl, { checkOnly })
    if (state === 'missing') {
      failures.push(target.output)
      console.error(`frpc ${target.output} (FRP ${manifest.version}) is missing or does not match the pinned SHA-256`)
    } else {
      console.log(`frpc ${target.output} (FRP ${manifest.version}) ${state}`)
    }
  }
  if (failures.length > 0) {
    if (checkOnly) throw new Error(`run "npm run fetch:frpc" to download ${failures.join(', ')}`)
    throw new Error(`could not materialize ${failures.join(', ')}`)
  }
}

main().catch(error => {
  console.error(`fetch-frpc: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
