/**
 * Stable device identity for the account directory.
 *
 * A rebuilt directory (fresh install, cleared `$DSH_HOME`, corrupt state file)
 * derives its id from the operating system machine identifier, so the backend
 * upserts the existing `(account, device)` record instead of adding a second
 * computer. Installs whose state file loads keep the stored id and never read
 * the machine.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { execFileText } from '../exec-file.js'

/** Hash input version; changing it changes every derived id. */
const DEVICE_ID_DOMAIN = 'mauwork-mobile-device-id/1'

const WINDOWS_CRYPTOGRAPHY_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Cryptography'

const WINDOWS_MACHINE_GUID_QUERIES: readonly (readonly string[])[] = [
  ['query', WINDOWS_CRYPTOGRAPHY_KEY, '/v', 'MachineGuid', '/reg:64'],
  ['query', WINDOWS_CRYPTOGRAPHY_KEY, '/v', 'MachineGuid'],
]

const LINUX_MACHINE_ID_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id'] as const

/** Dependency seams; production defaults read this host, tests inject fakes. */
export interface MachineIdentitySeams {
  /** Runs one system command and returns its standard output. */
  readonly run?: (file: string, args: readonly string[]) => Promise<string>
  /** Reads one UTF-8 text file. */
  readonly readTextFile?: (path: string) => Promise<string>
  /** Identifier used when the machine cannot be read; defaults to `randomUUID`. */
  readonly fallback?: () => string
}

type Run = NonNullable<MachineIdentitySeams['run']>
type ReadTextFile = NonNullable<MachineIdentitySeams['readTextFile']>

/** Extract `MachineGuid` from `reg query` output. */
export function parseWindowsMachineGuid(output: string): string | undefined {
  const match = /MachineGuid\s+REG_SZ\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu.exec(output)
  return match?.[1]
}

/** Extract `IOPlatformUUID` from `ioreg -rd1 -c IOPlatformExpertDevice` output. */
export function parseDarwinPlatformUuid(output: string): string | undefined {
  const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(output)
  return match?.[1]
}

async function runCommand(file: string, args: readonly string[]): Promise<string> {
  return (await execFileText(file, args, { timeout: 5_000 })).stdout
}

async function readText(path: string): Promise<string> {
  return readFile(path, 'utf8')
}

async function queryWindowsMachineGuid(run: Run, args: readonly string[]): Promise<string | undefined> {
  try {
    return parseWindowsMachineGuid(await run('reg', args))
  } catch {
    // One registry view can be unavailable (32-bit or restricted hosts).
    return undefined
  }
}

async function queryDarwinPlatformUuid(run: Run): Promise<string | undefined> {
  try {
    return parseDarwinPlatformUuid(await run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']))
  } catch {
    // Missing ioreg or restricted output falls back to a random id.
    return undefined
  }
}

async function readLinuxMachineId(readTextFile: ReadTextFile): Promise<string | undefined> {
  for (const path of LINUX_MACHINE_ID_FILES) {
    try {
      const value = (await readTextFile(path)).trim()
      if (value !== '') return value
    } catch {
      // Some distributions only ship the fallback location.
    }
  }
  return undefined
}

/**
 * Read the operating system's stable machine identifier.
 *
 * @param platform - platform reported to the backend.
 * @param seams - command, file, or fallback replacements for tests.
 * @returns the trimmed identifier, or `undefined` when this host exposes none.
 */
export async function readMachineId(
  platform: NodeJS.Platform,
  seams: MachineIdentitySeams = {},
): Promise<string | undefined> {
  const run = seams.run ?? runCommand
  if (platform === 'win32') {
    for (const args of WINDOWS_MACHINE_GUID_QUERIES) {
      const machineId = await queryWindowsMachineGuid(run, args)
      if (machineId !== undefined) return machineId
    }
    return undefined
  }
  if (platform === 'darwin') return queryDarwinPlatformUuid(run)
  if (platform === 'linux') return readLinuxMachineId(seams.readTextFile ?? readText)
  return undefined
}

/**
 * Derive the account-directory device id from one machine identifier.
 *
 * The state directory is part of the input so two DSH homes on the same machine
 * stay separate computers in one account.
 */
export function deriveDeviceId(platform: string, stateDirectory: string, machineId: string): string {
  return createHash('sha256')
    .update(`${DEVICE_ID_DOMAIN}\u0000${platform}\u0000${resolve(stateDirectory)}\u0000${machineId}`)
    .digest('hex')
    .slice(0, 32)
}

/**
 * Produce the device id for a rebuilt directory.
 *
 * @param platform - platform reported to the backend.
 * @param stateDirectory - directory holding `directory.json`.
 * @param seams - test replacements for the machine reads and random fallback.
 * @returns a 32-character lowercase hex id, or a random UUID when the machine
 * cannot be identified (the behavior before machine-derived ids).
 */
export async function machineDeviceId(
  platform: NodeJS.Platform,
  stateDirectory: string,
  seams: MachineIdentitySeams = {},
): Promise<string> {
  const machineId = await readMachineId(platform, seams)
  if (machineId === undefined) return (seams.fallback ?? randomUUID)()
  return deriveDeviceId(platform, stateDirectory, machineId)
}
