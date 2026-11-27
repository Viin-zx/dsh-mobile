import { execFileText as execFile } from './exec-file.js'
import { DSH_MOBILE_VERSION, MINIMUM_ANDROID_APP_VERSION } from './version.js'

export type DiagnosticStatus = 'ok' | 'warning' | 'error' | 'info'
export type DiagnosticReason =
  | 'versions-current'
  | 'lan-setup-required' | 'network-unavailable' | 'network-interface'
  | 'lan-ready' | 'lan-off'
  | 'firewall-ready' | 'firewall-missing' | 'firewall-unknown' | 'firewall-inactive'
  | 'competing-remote-channel'
  | 'plugin-inspection-unavailable'
  | 'phone-network-unknown'

export interface DiagnosticFacts {
  readonly interfaceName?: string
  readonly endpointSuffix?: string
}

/** One user-facing diagnostic result with stable localization data and server fallback copy. */
export interface DiagnosticCheck {
  readonly id: string
  readonly status: DiagnosticStatus
  readonly reason: DiagnosticReason
  readonly facts?: DiagnosticFacts
  readonly label: string
  readonly detail: string
  readonly action?: string
  /** Which side supplied evidence; a computer check is never phone acceptance. */
  readonly scope?: 'configuration' | 'computer' | 'phone'
}

/** Runtime facts available without exposing credentials or local file paths. */
export interface DiagnosticSnapshot {
  readonly dshVersion: string
  /** Another plugin injects a remote transport before the DSH client boots. */
  readonly competingRemoteChannelBoot?: boolean
  /** An optional index-injection observation failed; do not conclude that no competing script exists. */
  readonly indexInspectionUnavailable?: boolean
  readonly lan: {
    readonly configured?: boolean
    readonly running: boolean
    readonly origin?: string
    readonly configuredInterface?: string
    readonly interfaceName?: string
    readonly networkError?: string
    readonly port?: number
  }
}

interface FirewallObservation {
  readonly state: 'ready' | 'missing' | 'unknown' | 'not-applicable'
}

/** Injectable probes keep diagnostics deterministic in tests. */
export interface DiagnosticProbes {
  readonly firewall?: (port: number | undefined) => Promise<FirewallObservation>
}

/** Sanitized diagnostic response copied by the desktop UI. */
export interface ConnectionDiagnostics {
  readonly version: 1
  readonly generatedAt: number
  readonly overall: 'ok' | 'attention' | 'error'
  readonly versions: {
    readonly plugin: string
    readonly dsh: string
    readonly minimumAndroidApp: string
  }
  readonly summary: string
  readonly checks: readonly DiagnosticCheck[]
  readonly report: string
  readonly coverage: { readonly measuredFrom: 'computer'; readonly unverified: readonly string[] }
}

/** Recognize the active remote-web-ui boot hook without evaluating or modifying it. */
export function hasCompetingRemoteChannelBoot(rows: readonly { readonly kind: string; readonly text?: string }[]): boolean {
  return rows.some(row => row.kind === 'script' && row.text?.includes('__DSH_REMOTE_CHANNEL_BOOT__') === true)
}

function check(
  id: string,
  status: DiagnosticStatus,
  reason: DiagnosticReason,
  label: string,
  detail: string,
  action?: string,
  facts?: DiagnosticFacts,
): DiagnosticCheck {
  const scope = id === 'versions' ? 'configuration' : id === 'phone-network' ? 'phone' : 'computer'
  return Object.freeze({ id, status, reason, scope, ...(facts === undefined ? {} : { facts: Object.freeze(facts) }), label, detail, ...(action === undefined ? {} : { action }) })
}

function maskLanOrigin(origin: string | undefined): string {
  if (origin === undefined) return '未分配'
  try {
    const url = new URL(origin)
    const octets = url.hostname.split('.')
    const host = octets.length === 4 ? `${octets[0]}.${octets[1]}.${octets[2]}.x` : '局域网地址'
    return `${url.protocol}//${host}${url.port === '' ? '' : `:${url.port}`}`
  } catch {
    return '地址格式无效'
  }
}

/**
 * Read-only PowerShell that reports whether both managed LAN rules are usable.
 *
 * The verdict mirrors `windowsFirewallSetupScript`'s post-condition: enabled,
 * inbound, allow, and `Profile` exactly `Any`. A Domain/Private-scoped rule is
 * active only on those networks, so reporting it as ready would tell a user on
 * a Public network that nothing needs fixing. The script only reads: it never
 * enables, creates or deletes a rule, and the caller keeps its 3s budget.
 * @param port - managed LAN listener port the rules must cover.
 */
export function windowsFirewallProbeScript(port: number): string {
  return [
    "$specs = @(@{ Name = 'DSH Mobile HTTPS'; Protocol = 'TCP' }, @{ Name = 'DSH Mobile Discovery'; Protocol = 'UDP' })",
    '$ready = $true',
    '$specs | ForEach-Object {',
    '  $spec = $_',
    "  $rule = Get-NetFirewallRule -DisplayName $spec.Name -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and $_.Profile -eq 'Any' } | Select-Object -First 1",
    '  if ($null -eq $rule) { $ready = $false; return }',
    '  $filters = @($rule | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue)',
    `  $matching = @($filters | Where-Object { $_.Protocol -eq $spec.Protocol -and ($_.LocalPort -eq 'Any' -or $_.LocalPort -eq '${String(port)}') })`,
    '  if ($matching.Count -eq 0) { $ready = $false }',
    '}',
    "if ($ready) { 'ready' } else { 'missing' }",
  ].join('; ')
}

function defaultFirewallProbe(platform: NodeJS.Platform = process.platform): (port: number | undefined) => Promise<FirewallObservation> {
  return async (port) => {
    if (platform !== 'win32') return { state: 'not-applicable' }
    if (port === undefined) return { state: 'unknown' }
    const script = windowsFirewallProbeScript(port)
    try {
      const result = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        timeout: 3_000,
        windowsHide: true,
      })
      return { state: result.stdout.trim() === 'ready' ? 'ready' : 'missing' }
    } catch {
      return { state: 'unknown' }
    }
  }
}

function reportLine(entry: DiagnosticCheck): string {
  return `[${entry.status.toUpperCase()}][${entry.scope}] ${entry.label}: ${entry.detail}${entry.action === undefined ? '' : ` ${entry.action}`}`
}

/** Run bounded read-only checks and return a report safe to paste into an issue. */
export async function collectConnectionDiagnostics(
  snapshot: DiagnosticSnapshot,
  probes: DiagnosticProbes = {},
): Promise<ConnectionDiagnostics> {
  const checks: DiagnosticCheck[] = []
  const firewall = await (snapshot.lan.running
    ? (probes.firewall ?? defaultFirewallProbe())(snapshot.lan.port)
    : Promise.resolve<FirewallObservation>({ state: 'not-applicable' }))
  checks.push(check(
    'versions',
    'ok',
    'versions-current',
    '版本信息',
    `插件 ${DSH_MOBILE_VERSION}，DSH ${snapshot.dshVersion}，Android App 最低 ${MINIMUM_ANDROID_APP_VERSION}。`,
  ))

  if (snapshot.competingRemoteChannelBoot === true) {
    checks.push(check(
      'remote-plugin-conflict', 'warning', 'competing-remote-channel', '第三方远程插件',
      '检测到另一套远程请求通道脚本；手机页面可能进入该插件自己的配对流程。',
      '在电脑端关闭 dsh-remote-web-ui 的远程访问后刷新，再使用 DSH Mobile 当前二维码配对；不要混用两种配对码。',
    ))
  }
  if (snapshot.indexInspectionUnavailable === true) {
    checks.push(check('plugin-inspection', 'warning', 'plugin-inspection-unavailable', '页面脚本检查',
      '本次未能检查活动页面脚本；不能据此认定不存在其他远程通道。', '其余网络项目独立检查；保留复现环境并核对相关插件。'))
  }

  if (snapshot.lan.configured === false) {
    checks.push(check('network', snapshot.lan.running ? 'error' : 'info', 'lan-setup-required', '局域网配置', '尚未完成局域网初始化。', '需要局域网连接时，返回局域网页选择网卡并完成配置。'))
  } else if (snapshot.lan.networkError !== undefined) {
    checks.push(check('network', snapshot.lan.running ? 'error' : 'info', 'network-unavailable', '局域网网卡', '已保存的网卡当前不可用。', snapshot.lan.running ? '在局域网页重新确认网卡配置。' : '局域网未启用；账号中继连接不受影响。'))
  } else {
    const interfaceName = snapshot.lan.interfaceName ?? snapshot.lan.configuredInterface ?? ''
    checks.push(check(
      'network',
      'ok',
      'network-interface',
      '局域网网卡',
      interfaceName === '' ? '局域网尚未启用。' : `正在跟随 ${interfaceName}。`,
      undefined,
      interfaceName === '' ? undefined : { interfaceName },
    ))
  }

  if (snapshot.lan.running && snapshot.lan.origin !== undefined) {
    const endpointSuffix = maskLanOrigin(snapshot.lan.origin)
    checks.push(check('lan', 'ok', 'lan-ready', '局域网网关', `电脑网关已监听 ${endpointSuffix}；尚未验证手机能否到达。`, undefined, { endpointSuffix }))
  } else {
    checks.push(check('lan', 'info', 'lan-off', '局域网网关', '当前未开启。', '需要手机直连时开启局域网访问。'))
  }

  if (!snapshot.lan.running) {
    checks.push(check('firewall', 'info', 'firewall-inactive', 'Windows 防火墙', '局域网未启用，本次未检查局域网防火墙规则。', '不据此判断远程入口；需要局域网时再启用并检查。'))
  } else if (firewall.state === 'ready') {
    checks.push(check('firewall', 'ok', 'firewall-ready', 'Windows 防火墙', '局域网 TCP 与发现规则已启用。'))
  } else if (firewall.state === 'missing') {
    checks.push(check('firewall', snapshot.lan.running ? 'warning' : 'info', 'firewall-missing', 'Windows 防火墙', '未找到完整的局域网放行规则。', snapshot.lan.running ? '确认需要局域网连接，再检查相应规则；不要关闭整个防火墙。' : '局域网未启用，不据此判断远程入口失败。'))
  } else if (firewall.state === 'unknown') {
    checks.push(check('firewall', 'info', 'firewall-unknown', 'Windows 防火墙', '系统未允许插件读取防火墙状态。', '若手机找不到电脑，以管理员身份重新运行 setup。'))
  }

  checks.push(check(
    'phone-network',
    'info',
    'phone-network-unknown',
    '手机网络',
    '电脑没有验证手机网络、认证页面、资源加载或 WebSocket。',
    '请用手机当前网络实际连接，记录失败阶段；不要提供配对凭据或直接关闭安全隔离措施。',
  ))

  const overall = checks.some(entry => entry.status === 'error')
    ? 'error'
    : checks.some(entry => entry.status === 'warning') ? 'attention' : 'ok'
  const summary = overall === 'ok' ? '电脑端基础检查完成；手机、认证页面、资源与 WebSocket 尚未验证。' : overall === 'attention' ? '电脑端检查有待确认项目；请区分测量路径与实际手机连接。' : '电脑端检查有失败项目；不据此推断所有网络均不可达。'
  const report = [
    'DSH Mobile 诊断报告',
    `生成时间: ${new Date().toISOString()}`,
    `版本: plugin=${DSH_MOBILE_VERSION}; dsh=${snapshot.dshVersion}; min-app=${MINIMUM_ANDROID_APP_VERSION}`,
    `LAN: ${snapshot.lan.running ? 'on' : 'off'}; endpoint=${maskLanOrigin(snapshot.lan.origin)}`,
    'Coverage: computer-side only; phone, authenticated page, resources and WebSocket remain unverified.',
    ...checks.map(reportLine),
  ].join('\n')
  return Object.freeze({
    version: 1,
    generatedAt: Date.now(),
    overall,
    versions: Object.freeze({ plugin: DSH_MOBILE_VERSION, dsh: snapshot.dshVersion, minimumAndroidApp: MINIMUM_ANDROID_APP_VERSION }),
    summary,
    checks: Object.freeze(checks),
    report,
    coverage: Object.freeze({ measuredFrom: 'computer' as const, unverified: Object.freeze(['phone', 'authenticated-page', 'resources', 'websocket']) }),
  })
}
