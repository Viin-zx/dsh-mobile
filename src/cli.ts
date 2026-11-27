#!/usr/bin/env node
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { preferredLanInterfaceNames, selectLanNetwork } from './managed-setup.js'
import { prepareManagedLanSetup, removeWindowsFirewall } from './lan-setup.js'
import { restrictPrivateFile } from './private-file.js'

interface SetupOptions {
  readonly address?: string
  readonly port: number
  readonly dshPort: number
  readonly configureFirewall: boolean
}

function parseOptions(args: readonly string[]): SetupOptions {
  let address: string | undefined
  let port = 3443
  let dshPort = 3080
  let configureFirewall = true
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index]
    const value = args[index + 1]
    if (name === '--address' && value !== undefined) {
      address = value
      index += 1
      continue
    }
    if (name === '--port' && value !== undefined) {
      port = Number(value)
      index += 1
      continue
    }
    if (name === '--dsh-port' && value !== undefined) {
      dshPort = Number(value)
      index += 1
      continue
    }
    if (name === '--no-firewall') {
      configureFirewall = false
      continue
    }
    throw new Error(`unknown setup option: ${name ?? ''}`)
  }
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be from 1024 through 65535')
  if (!Number.isSafeInteger(dshPort) || dshPort < 1024 || dshPort > 65535) throw new Error('--dsh-port must be from 1024 through 65535')
  return { ...(address === undefined ? {} : { address }), port, dshPort, configureFirewall }
}

function dshHome(): string {
  return resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))
}

async function setup(args: readonly string[]): Promise<void> {
  const options = parseOptions(args)
  const preferredInterfaces = options.address === undefined ? await preferredLanInterfaceNames() : []
  const network = selectLanNetwork(options.address, undefined, undefined, preferredInterfaces)
  const home = dshHome()
  const directory = join(home, 'mobile-access')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const customCss = join(directory, 'mobile.css')
  try {
    await readFile(customCss)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await writeFile(customCss, [
      '/* Safe mobile overrides. DSH Mobile applies saved changes on the phone automatically. */',
      ':root {',
      '  --dsh-mobile-accent: #2563eb;',
      '  --dsh-mobile-font-scale: 1;',
      '  --dsh-mobile-radius: 14px;',
      '}',
      '',
    ].join('\n'), { mode: 0o600 })
  }

  const customScript = join(directory, 'mobile.js')
  try {
    await readFile(customScript)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await writeFile(customScript, [
      '/* Mount mobile-only Web features here. Saved changes are applied automatically. */',
      'window.dshMobile.register(({ root }) => {',
      '  root.replaceChildren()',
      '  return () => root.replaceChildren()',
      '})',
      '',
    ].join('\n'), { mode: 0o600 })
  }

  if (options.configureFirewall && process.platform === 'win32') {
    console.log('Windows will request administrator approval for two LAN-only firewall rules.')
  }
  const result = await prepareManagedLanSetup({
    setupFile: join(directory, 'setup.json'),
    controlFile: join(directory, 'control.json'),
    network,
    listenPort: options.port,
    dshPort: options.dshPort,
    configureFirewall: options.configureFirewall,
  })

  console.log(`DSH Mobile follows ${network.name} and is currently configured for ${result.origin}`)
  console.log(`Install this CA certificate on Android once: ${result.androidCertificate}`)
  console.log(`Ask DSH to customize the mobile Web UI and features in: ${customCss} and ${customScript}`)
  console.log('Start DSH with: dsh --profile web')
  console.log('Then open the Mobile card in the lower-left corner and create a pairing key.')
}

async function purge(args: readonly string[]): Promise<void> {
  if (args.length !== 1 || args[0] !== '--yes') throw new Error('purge requires --yes')
  const home = dshHome()
  await rm(join(home, 'mobile-access'), { recursive: true, force: true })
  await removeWindowsFirewall()
  console.log('Removed DSH Mobile certificates, devices, preferences, and custom Web files.')
}

function help(): void {
  console.log([
    'dsh-mobile setup [--address 192.168.x.x] [--port 3443] [--dsh-port 3080] [--no-firewall]',
    'dsh-mobile purge --yes',
    '',
    'Run through the DSH profile:',
    '  dsh plugin --profile web exec dsh-mobile setup',
  ].join('\n'))
}

async function main(): Promise<void> {
  const [command = 'help', ...args] = process.argv.slice(2)
  if (command === 'setup') await setup(args)
  else if (command === 'purge') await purge(args)
  else if (command === 'help' || command === '--help' || command === '-h') help()
  else throw new Error(`unknown command: ${command}`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
