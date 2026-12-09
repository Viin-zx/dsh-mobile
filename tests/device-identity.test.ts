import { describe, expect, it } from 'vitest'
import {
  deriveDeviceId,
  machineDeviceId,
  parseDarwinPlatformUuid,
  parseWindowsMachineGuid,
  readMachineId,
  type MachineIdentitySeams,
} from '../src/directory/device-identity.js'

const WINDOWS_OUTPUT = [
  '',
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography',
  '    MachineGuid    REG_SZ    11111111-1111-4111-8111-111111111111',
  '',
].join('\r\n')

const DARWIN_OUTPUT = [
  '+-o J316sAP  <class IOPlatformExpertDevice>',
  '  {',
  '    "IOPlatformSerialNumber" = "C02ABCDEFGHI"',
  '    "IOPlatformUUID" = "0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0"',
  '  }',
].join('\n')

describe('machine identity', () => {
  it('extracts MachineGuid from reg query output', () => {
    expect(parseWindowsMachineGuid(WINDOWS_OUTPUT)).toBe('11111111-1111-4111-8111-111111111111')
    expect(parseWindowsMachineGuid('ERROR: The system was unable to find the specified registry key or value.')).toBeUndefined()
  })

  it('extracts IOPlatformUUID from ioreg output', () => {
    expect(parseDarwinPlatformUuid(DARWIN_OUTPUT)).toBe('0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0')
    expect(parseDarwinPlatformUuid('    "IOPlatformSerialNumber" = "C02ABCDEFGHI"')).toBeUndefined()
  })

  it('reads Windows MachineGuid through reg.exe', async () => {
    const calls: Array<{ file: string, args: readonly string[] }> = []
    const machineId = await readMachineId('win32', {
      run: async (file, args) => {
        calls.push({ file, args })
        return WINDOWS_OUTPUT
      },
    })
    expect(machineId).toBe('11111111-1111-4111-8111-111111111111')
    expect(calls).toEqual([{
      file: 'reg',
      args: ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'],
    }])
  })

  it('falls back to the default registry view when the 64-bit view fails', async () => {
    const calls: string[][] = []
    const machineId = await readMachineId('win32', {
      run: async (_file, args) => {
        calls.push([...args])
        if (args.includes('/reg:64')) throw new Error('unsupported view')
        return WINDOWS_OUTPUT
      },
    })
    expect(machineId).toBe('11111111-1111-4111-8111-111111111111')
    expect(calls).toHaveLength(2)
    expect(calls[1]).not.toContain('/reg:64')
  })

  it('reads the macOS platform UUID through ioreg', async () => {
    const machineId = await readMachineId('darwin', { run: async () => DARWIN_OUTPUT })
    expect(machineId).toBe('0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0')
  })

  it('reads the Linux machine id and falls back to the dbus copy', async () => {
    const read: string[] = []
    const machineId = await readMachineId('linux', {
      readTextFile: async path => {
        read.push(path)
        if (path === '/etc/machine-id') throw new Error('missing')
        return '  2f5c1d3e4b5a6978  \n'
      },
    })
    expect(machineId).toBe('2f5c1d3e4b5a6978')
    expect(read).toEqual(['/etc/machine-id', '/var/lib/dbus/machine-id'])
  })

  it('skips an empty Linux machine id file', async () => {
    const machineId = await readMachineId('linux', {
      readTextFile: async path => path === '/etc/machine-id' ? '  \n' : 'dbus-id',
    })
    expect(machineId).toBe('dbus-id')
  })

  it('returns no machine id when the host cannot be read', async () => {
    expect(await readMachineId('win32', { run: async () => { throw new Error('missing') } })).toBeUndefined()
    expect(await readMachineId('darwin', { run: async () => 'no uuid here' })).toBeUndefined()
    expect(await readMachineId('linux', { readTextFile: async () => { throw new Error('missing') } })).toBeUndefined()
    expect(await readMachineId('freebsd', { run: async () => { throw new Error('unused') } })).toBeUndefined()
  })
})

describe('device id derivation', () => {
  it('derives a stable 32-character hex id from machine facts', () => {
    const id = deriveDeviceId('win32', 'C:\\Users\\me\\.dsh\\mobile-access', '11111111-1111-4111-8111-111111111111')
    expect(id).toMatch(/^[0-9a-f]{32}$/u)
    expect(deriveDeviceId('win32', 'C:\\Users\\me\\.dsh\\mobile-access', '11111111-1111-4111-8111-111111111111')).toBe(id)
  })

  it('separates platforms, state directories, and machines', () => {
    const base = deriveDeviceId('win32', '/home/me/.dsh/mobile-access', 'machine-1')
    expect(deriveDeviceId('darwin', '/home/me/.dsh/mobile-access', 'machine-1')).not.toBe(base)
    expect(deriveDeviceId('win32', '/home/me/other/.dsh/mobile-access', 'machine-1')).not.toBe(base)
    expect(deriveDeviceId('win32', '/home/me/.dsh/mobile-access', 'machine-2')).not.toBe(base)
  })

  it('falls back to a random id when the machine cannot be read', async () => {
    const machine = await machineDeviceId('win32', '/home/me/.dsh/mobile-access', {
      run: async () => { throw new Error('missing') },
    })
    expect(machine).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
    expect(await machineDeviceId('win32', '/home/me/.dsh/mobile-access', {
      run: async () => { throw new Error('missing') },
      fallback: () => 'fallback-id',
    })).toBe('fallback-id')
  })

  it('derives the same id for the same machine through the seams', async () => {
    const seams: MachineIdentitySeams = { run: async () => WINDOWS_OUTPUT }
    const first = await machineDeviceId('win32', 'C:\\Users\\me\\.dsh\\mobile-access', seams)
    const second = await machineDeviceId('win32', 'C:\\Users\\me\\.dsh\\mobile-access', seams)
    expect(first).toMatch(/^[0-9a-f]{32}$/u)
    expect(second).toBe(first)
  })
})
