/**
 * Supervise the bundled frpc process that binds this computer's relay
 * subdomain to the local gateway.
 *
 * The process is the only thing that talks to the relay; this module owns its
 * configuration file, its restart schedule, and the connection fact reported to
 * the directory state machine. frpc's loopback status API is the source of
 * truth for "connected", so a process that is alive but rejected by the relay
 * never masquerades as online.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname } from 'node:path'
import type { DirectoryRelay } from '../directory/directory-client.js'
import { parseRelayEndpoint, relayCustomDomain, renderFrpcConfig } from './frpc-config.js'

/** Options for {@link FrpcSupervisor}. */
export interface FrpcSupervisorOptions {
  /** Executable plus fixed prefix arguments; production passes only the binary. */
  readonly command: readonly [string, ...string[]]
  /** Absolute configuration path, rewritten atomically on every update. */
  readonly configPath: string
  /** Absolute log path placed in the generated configuration. */
  readonly logFile: string
  /** Current local gateway target, or `undefined` while it is not listening. */
  readonly localTarget: () => { readonly host: string; readonly port: number } | undefined
  /** Receives every connection-state transition. */
  readonly onConnected?: (connected: boolean) => void
  /** Diagnostics sink; never receives the lease or other credentials. */
  readonly onError?: (error: unknown, context: string) => void
  /** Status polling period; defaults to 2 seconds. */
  readonly pollIntervalMs?: number
  /** First restart delay; defaults to 1 second. */
  readonly restartBaseMs?: number
  /** Restart delay cap; defaults to 30 seconds. */
  readonly restartMaxMs?: number
  /** How long a process may stay continuously unconnected before it is replaced; defaults to 60 seconds. */
  readonly stallMs?: number
}

type ProxyState = 'running' | 'error' | 'unknown'

function proxyState(body: unknown): ProxyState {
  if (typeof body !== 'object' || body === null) return 'unknown'
  let sawError = false
  for (const key of ['https', 'http', 'tcp', 'udp', 'tcpmux', 'stcp']) {
    const list = (body as Record<string, unknown>)[key]
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (typeof entry !== 'object' || entry === null) continue
      const status = (entry as Record<string, unknown>).status
      if (status === 'running') return 'running'
      // frpc reports a relay-rejected proxy as `start error`, not `error`.
      if (typeof status === 'string' && status.includes('error')) sawError = true
    }
  }
  return sawError ? 'error' : 'unknown'
}

async function allocateLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  if (address === null || typeof address === 'string') throw new Error('could not allocate an frpc admin port')
  return address.port
}

/** Own one frpc child process for the lifetime of the directory runtime. */
export class FrpcSupervisor {
  private readonly options: FrpcSupervisorOptions
  private facts: { readonly relay: DirectoryRelay, readonly deviceId: string } | undefined
  private child: ChildProcess | undefined
  private adminPort: number | undefined
  private connected = false
  /** False while suspended or stopped; guards the awaits inside {@link start}. */
  private wanted = false
  private attempt = 0
  /** When the current process was first observed not running, or `undefined` while it is running. */
  private unhealthySince: number | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private restartTimer: ReturnType<typeof setTimeout> | undefined
  private starting = false
  private stopped = false

  /** @param options - process command, file locations, and diagnostics. */
  constructor(options: FrpcSupervisorOptions) {
    this.options = options
  }

  /**
   * Apply fresh relay facts. Starts the process when it is idle, refreshes the
   * on-disk lease when it is running, and retries immediately during backoff.
   *
   * @param relay - relay facts from register or heartbeat.
   * @param deviceId - device id that must match the lease's `did`.
   */
  async update(relay: DirectoryRelay, deviceId: string): Promise<void> {
    this.facts = { relay, deviceId }
    if (this.stopped) return
    this.wanted = true
    if (this.child !== undefined && this.adminPort !== undefined) {
      const adminPort = this.adminPort
      if (await this.writeConfig(adminPort)) await this.reload(adminPort)
      return
    }
    if (this.restartTimer !== undefined) {
      this.clearRestart()
      this.attempt = 0
    }
    await this.start()
  }

  /**
   * Stop the process and every timer while keeping the supervisor reusable.
   *
   * Account removal suspends the relay; a later registration for the same
   * runtime must be able to start it again.
   *
   * @returns once the child is gone and no timer remains.
   */
  async suspend(): Promise<void> {
    if (this.stopped) return
    this.wanted = false
    this.clearPoll()
    this.clearRestart()
    await this.killChild()
    this.setConnected(false)
  }

  /** Stop the process and every timer; later updates are ignored. */
  async stop(): Promise<void> {
    if (this.stopped) return
    await this.suspend()
    this.stopped = true
  }

  private async start(): Promise<void> {
    if (this.stopped || !this.wanted || this.starting || this.facts === undefined) return
    this.starting = true
    try {
      const adminPort = await allocateLoopbackPort()
      if (!this.wanted) return
      if (!await this.writeConfig(adminPort)) {
        this.scheduleRestart()
        return
      }
      // A sweep can win either await; spawning then would escape the stop path.
      if (!this.wanted) return
      const [command, ...prefix] = this.options.command
      const child = spawn(command, [...prefix, '-c', this.options.configPath], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      })
      this.child = child
      this.adminPort = adminPort
      this.unhealthySince = Date.now()
      child.once('error', error => {
        this.options.onError?.(error, 'spawn')
        this.handleExit(child)
      })
      child.once('exit', (code, signal) => {
        this.options.onError?.(new Error(`frpc exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`), 'exit')
        this.handleExit(child)
      })
      // frpc writes warnings to stderr; draining keeps the pipe from filling.
      child.stderr?.on('data', () => undefined)
      this.startPolling()
    } catch (error) {
      this.options.onError?.(error, 'start')
      this.scheduleRestart()
    } finally {
      this.starting = false
    }
  }

  private handleExit(child: ChildProcess): void {
    if (this.child !== child) return
    this.child = undefined
    this.adminPort = undefined
    this.unhealthySince = undefined
    this.clearPoll()
    this.setConnected(false)
    if (!this.stopped) this.scheduleRestart()
  }

  private startPolling(): void {
    this.clearPoll()
    this.pollTimer = setInterval(() => { void this.poll() }, this.options.pollIntervalMs ?? 2_000)
    this.pollTimer.unref?.()
  }

  private async poll(): Promise<void> {
    const child = this.child
    const adminPort = this.adminPort
    if (child === undefined || adminPort === undefined || this.stopped) return
    let state: ProxyState = 'unknown'
    try {
      const response = await fetch(`http://127.0.0.1:${String(adminPort)}/api/status`, {
        signal: AbortSignal.timeout(1_500),
      })
      state = proxyState(await response.json())
    } catch {
      // A status read can race the process start; the next poll decides.
      state = 'unknown'
    }
    if (this.child !== child) return
    if (state === 'running') {
      this.unhealthySince = undefined
      this.attempt = 0
      this.setConnected(true)
      return
    }
    this.setConnected(false)
    this.unhealthySince ??= Date.now()
    const stalled = Date.now() - this.unhealthySince >= (this.options.stallMs ?? 60_000)
    if (state === 'error' || stalled) {
      this.options.onError?.(
        new Error(state === 'error' ? 'frpc reported a proxy error' : 'frpc stayed unconnected past the stall window'),
        'status',
      )
      // A fresh process re-reads the newest lease; back off so a persistent
      // rejection cannot turn into a spawn loop.
      await this.killChild()
      this.setConnected(false)
      this.scheduleRestart()
    }
  }

  /**
   * Ask the running process to apply the rewritten configuration; frpc does
   * not watch its file.
   *
   * @param adminPort - loopback admin port of the current child.
   */
  private async reload(adminPort: number): Promise<void> {
    try {
      const response = await fetch(`http://127.0.0.1:${String(adminPort)}/api/reload`, {
        signal: AbortSignal.timeout(3_000),
      })
      if (!response.ok) throw new Error(`frpc reload failed with HTTP ${String(response.status)}`)
    } catch (error) {
      this.options.onError?.(error, 'reload')
      // A refused reload leaves the previous lease running, so only a fresh
      // process reading the file just written can restore the intended facts.
      await this.killChild()
      this.setConnected(false)
      this.scheduleRestart()
    }
  }

  private async killChild(): Promise<void> {
    const child = this.child
    this.child = undefined
    this.adminPort = undefined
    this.unhealthySince = undefined
    this.clearPoll()
    if (child === undefined) return
    child.removeAllListeners()
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve()
      }, 3_000)
      timer.unref?.()
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill()
    })
  }

  private scheduleRestart(): void {
    if (this.stopped || !this.wanted || this.restartTimer !== undefined) return
    const base = this.options.restartBaseMs ?? 1_000
    const cap = this.options.restartMaxMs ?? 30_000
    const delay = Math.min(cap, base * 2 ** Math.min(this.attempt, 5))
    this.attempt += 1
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      void this.start()
    }, delay)
    this.restartTimer.unref?.()
  }

  private clearPoll(): void {
    if (this.pollTimer === undefined) return
    clearInterval(this.pollTimer)
    this.pollTimer = undefined
  }

  private clearRestart(): void {
    if (this.restartTimer === undefined) return
    clearTimeout(this.restartTimer)
    this.restartTimer = undefined
  }

  private setConnected(connected: boolean): void {
    if (this.connected === connected) return
    this.connected = connected
    this.options.onConnected?.(connected)
  }

  private async writeConfig(adminPort: number): Promise<boolean> {
    const facts = this.facts
    if (facts === undefined) return false
    const target = this.options.localTarget()
    if (target === undefined) {
      this.options.onError?.(new Error('mobile gateway is not listening'), 'local-target')
      return false
    }
    const control = parseRelayEndpoint(facts.relay.endpoint)
    if (control === undefined) {
      this.options.onError?.(new Error('relay endpoint is not host:port'), 'endpoint')
      return false
    }
    const customDomain = relayCustomDomain(facts.relay.publicUrl)
    if (customDomain === undefined) {
      this.options.onError?.(new Error('relay public URL is not an HTTPS origin'), 'public-url')
      return false
    }
    const authToken = facts.relay.authToken
    const text = renderFrpcConfig({
      serverAddr: control.host,
      serverPort: control.port,
      user: facts.deviceId,
      customDomain,
      proxyName: facts.relay.subdomain,
      localHost: target.host,
      localPort: target.port,
      lease: facts.relay.lease,
      adminPort,
      logFile: this.options.logFile,
      ...authToken === undefined ? {} : { authToken },
    })
    const temporary = `${this.options.configPath}.${String(process.pid)}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(this.options.configPath), { recursive: true })
      await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.options.configPath)
      return true
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      this.options.onError?.(error, 'config')
      return false
    }
  }
}
