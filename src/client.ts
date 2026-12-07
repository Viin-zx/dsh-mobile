import type { ViewerServices } from './mobile-viewer-file-menu.js'
import { ANDROID_RELEASE_MANIFEST_URL, androidAppApkUrl } from './android-app-download.js'
import { createElement, type ReactElement, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  DIAGNOSTIC_REASON_MESSAGES,
  DIAGNOSTIC_SCOPE_MESSAGES,
  LOCALIZED_DIAGNOSTIC_COPY,
  MOBILE_CONTROL_MESSAGES,
  type MobileControlLocale,
} from './client-messages.js'
import { directoryPhaseMessageKey, parseDirectoryStatus, type DirectoryApprovalEntry, type DirectoryStatusPage } from './client-directory.js'
import { installNativeMobileSurface, NATIVE_MOBILE_STYLES, resolveNativeMobileLanguage } from './native-mobile.js'
import { installVoiceSession } from './voice-session.js'
import { installDraftTransfer } from './draft-transfer.js'
import { installMobileFontPreference, MobileFontSizeRow } from './mobile-font.js'
import { COMPOSER_COLLAPSE_SETTINGS_ORDER, ComposerCollapseSettings } from './composer-collapse-settings.js'
import { MobileDisplayScaleRow } from './mobile-display-scale.js'
import { MobileNativeSettingsActionController, type MobileNativeSettingsAction } from './mobile-native-settings-action.js'
import { CLIENT_MODULE_STYLES, ClientModuleSettingsRow, closeClientModuleDialog, disposeClientModuleDialogs } from './client-module-ui.js'
import { isDesktopAdminSurface, localAdminRequestHeaders } from './local-admin-host.js'
import {
  decodeTaskNotificationNavigate,
  fireDeviceRevoked,
  fireTaskNotifyEvent,
  isDeviceRevokedPayload,
  parseTaskNotifyPayload,
  sessionIdFromNotificationRoute,
  taskCompletionTag,
  taskNotificationNavigate,
} from './task-notify.js'
import { invokeBoundNativeCapability } from './native-capability.js'
import { pickBrowserFiles } from './browser-file-picker.js'
import { createMobileAssetLoadReporter, fetchMobileExtensionManifest, ownsMobileCustomization, readMobileAssetText, type MobileAssetLoadFailure } from './mobile-custom-assets.js'
import { installCustomizationNotice } from './mobile-customization-notice.js'
import { CUSTOM_ASSET_LIMITS, LEGACY_CUSTOM_ASSET_LIMIT } from './mobile-custom-assets.js'
import { installMobileConnectionRecovery, type MobileConnectionState } from './client-recovery.js'
import { installMobileUiLocalePersistence } from './mobile-ui-locale.js'
import { createMobilePushBrowserApi, type MobilePushBrowserApi } from './mobile-push/browser-api.js'
import { browserPushEnvironment, createMobilePushController, type MobilePushEnvironment } from './mobile-push/client.js'
import { MobilePushSettings } from './mobile-push/settings.js'
import { SESSION_PREFETCH_SETTINGS_ORDER, SessionPrefetchSettings } from './session-prefetch-settings.js'
import { installPushNavigation } from './mobile-push/navigation.js'
import { dismissMobileDirectoryPicker, hasUpstreamBrowsePicker, installMobileDirectoryPicker } from './mobile-directory-picker.js'
import { footerFormFor, measureFooterSeat } from './footer-form.js'

export { shouldNudgeReconnect, shouldRenewSession } from './client-recovery.js'
export type { MobileConnectionState } from './client-recovery.js'

// The reading-mode opt-in lives in this bundle (the settings row writes it) while
// the layout bundle reads it; publishing both sides keeps the cross-bundle
// contract driveable from the shipped bundles in the browser fixture.
export { readComposerCollapseEnabled, writeComposerCollapseEnabled } from './composer-collapse.js'

export { DIAGNOSTIC_REASON_MESSAGES, DIAGNOSTIC_SCOPE_MESSAGES, LOCALIZED_DIAGNOSTIC_COPY, MOBILE_CONTROL_MESSAGES } from './client-messages.js'
export type { MobileControlLocale } from './client-messages.js'

interface ClientContext {
  effect(effect: () => void | (() => void), label?: string): void
  get(name: 'connection'): MobileConnectionHandle | undefined
  get(name: string): unknown
  /** Public Cordis child lifecycle; optional so minimal harness contexts without the navigation feature stay valid. */
  inject?(services: readonly MobilePushNavigationService[], callback: (context: ClientNavigationContext) => (() => void) | undefined): { dispose(): unknown }
  inject?(services: readonly ['sidebarRight', 'remote', 'remote.workspaceFiles', 'connection'], callback: (context: ViewerServices) => (() => void)): { dispose(): unknown }
  /** Optional account stream: desktop surfaces must leave with the signed-in state. */
  inject?(services: readonly ['remote', 'remote.mioAccount'], callback: (context: MobileAccountWatchContext) => (() => void) | undefined): { dispose(): unknown }
  slots: {
    inject(key: string, callback: () => (() => void)): () => void
    register<Props>(options: { name: string; id: string; order?: number; priority?: number; label?: string }, component: (props: Props) => unknown): () => void
  }
}

/** Public client services the authenticated tap consumer follows (scoped child lifecycle, never a required plugin dependency). */
const mobilePushNavigationServices = ['sessions', 'workspaces', 'uiWorkspace'] as const
type MobilePushNavigationService = typeof mobilePushNavigationServices[number]

/** Shape of the public navigation services as provided on a scoped child context. */
interface ClientNavigationContext {
  readonly sessions: { readonly list: { getSnapshot(): { readonly phase: string; readonly byId: Readonly<Record<string, unknown>>; readonly ids: readonly string[] }; subscribe(listener: () => void): () => void } }
  readonly workspaces: { readonly list: { getSnapshot(): { readonly phase: string; readonly items: readonly unknown[] }; subscribe(listener: () => void): () => void } }
  readonly uiWorkspace: { openSession(sessionId: string): void }
}

/** Account Remote face consumed to follow the signed-in state; absent on harnesses without it. */
interface MobileAccountWatchContext {
  readonly remote: {
    readonly mioAccount?: {
      watch?(signal: AbortSignal): AsyncIterable<unknown>
      watchExpiry?(signal: AbortSignal): AsyncIterable<unknown>
    }
  }
}

interface MobileConnectionHandle {
  isLoopback: boolean
  /** Present on a live client connection; absent in the headless test harness. */
  readonly state?: {
    getSnapshot: () => MobileConnectionState
    subscribe: (listener: () => void) => () => void
  }
  reconnect?: () => void
}

interface MobileExtensionContext {
  readonly document: Document
  readonly request: (path: string, init?: RequestInit) => Promise<Response>
  readonly root: HTMLElement
  readonly window: Window
}

type MobileExtensionMount = (context: MobileExtensionContext) => void | (() => void)
type MobileSurfacePlacement = 'page' | 'sidebar-action' | 'header-action' | 'composer-dock' | 'settings-section' | 'overlay'

/**
 * Set a surface's visibility; opening a page or overlay brings it to the front.
 * @param container - the registered surface element.
 * @param open - whether to show it.
 */
export function setMobileSurfaceOpen(container: HTMLElement, open: boolean): void {
  container.hidden = !open
  if (open && container.isConnected
    && (container.dataset.dshMobileSurfacePlacement === 'page' || container.dataset.dshMobileSurfacePlacement === 'overlay')) {
    container.parentElement?.append(container)
  }
}

function visibleBackLayer(view: Window, element: HTMLElement): boolean {
  if (!element.isConnected || element.hidden || element.closest('[hidden],[inert],[aria-hidden="true"]') !== null) return false
  const style = view.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0
}

/**
 * Consume page-level surfaces and dismissible DSH overlays before layout navigation.
 * Composer model popups use DSH's Escape handling to return from a pane before closing.
 * @param view - the page window receiving the native Back request.
 * @param page - the current DSH document.
 * @param blocked - feedback for a foreground layer without a safe close action.
 * @returns a disposer for the capture listener.
 */
export function installMobileNativeBack(view: Window, page: Document, blocked: () => void): () => void {
  const onBack = (event: Event): void => {
    if (!event.cancelable || event.defaultPrevented) return
    const claim = (): void => { event.preventDefault(); event.stopImmediatePropagation() }
    if (closeClientModuleDialog()) { claim(); return }
    const viewerMenu = [...page.querySelectorAll<HTMLDialogElement>('dialog.dsh-mobile-viewer-file-menu[open]')].filter(element => visibleBackLayer(view, element)).at(-1)
    if (viewerMenu !== undefined) {
      claim()
      viewerMenu.dispatchEvent(new Event('cancel', { cancelable: true }))
      return
    }
    const surfaces = [...page.querySelectorAll<HTMLElement>('[data-dsh-mobile-surface-placement="page"], [data-dsh-mobile-surface-placement="overlay"]')]
    const surface = surfaces.filter(element => visibleBackLayer(view, element)).at(-1)
    if (surface !== undefined) {
      setMobileSurfaceOpen(surface, false)
      claim()
      return
    }

    const modelPopups = new Map<HTMLElement, HTMLElement>()
    for (const trigger of page.querySelectorAll<HTMLElement>('[data-dsh-mobile-composer-model-trigger][aria-expanded="true"]')) {
      const popupId = trigger.getAttribute('aria-controls')
      const popup = popupId === null ? null : page.getElementById(popupId)
      if (popup !== null && visibleBackLayer(view, trigger) && visibleBackLayer(view, popup)
        && (popup.getAttribute('role') === 'menu' || popup.getAttribute('role') === 'group')) {
        modelPopups.set(popup, trigger)
      }
    }
    const modalSelector = '[role="dialog"][aria-modal="true"], [role="menu"], [role="group"][id]'
    const layers = [...page.querySelectorAll<HTMLElement>(modalSelector)].filter(element => visibleBackLayer(view, element)
      && (element.getAttribute('role') !== 'group' || modelPopups.has(element)))
    const top = layers.at(-1)
    if (top === undefined) return
    claim()
    if (dismissMobileDirectoryPicker(top)) return
    const modelEntry = [...modelPopups].find(([popup]) => popup.contains(top))
    if (modelEntry !== undefined) {
      const [modelPopup, trigger] = modelEntry
      // Overlapping foreign layers do not establish that the model popup is foreground.
      if (layers.some(layer => !modelPopup.contains(layer))) { blocked(); return }
      const focused = page.activeElement
      const target = focused !== null && modelPopup.contains(focused) ? focused : trigger
      const escape = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
      target.dispatchEvent(escape)
      if (!escape.defaultPrevented) blocked()
      return
    }
    if (top.getAttribute('data-shortcut-modal') === 'sidebar' && top.closest('[data-sidebar-drawer]') !== null) {
      // The DSH drawer owns its focus, mask and dismissal. Route to its
      // existing keyboard handler instead of guessing a close button.
      if (layers.some(layer => layer !== top && !top.contains(layer))) { blocked(); return }
      const focused = page.activeElement
      const target = focused !== null && top.contains(focused) ? focused : top
      const escape = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })
      target.dispatchEvent(escape)
      if (!escape.defaultPrevented) blocked()
      return
    }
    if (top.getAttribute('role') === 'dialog') {
      const wrapper = top.parentElement
      const mask = wrapper?.firstElementChild as HTMLElement | null | undefined
      const maskStyle = mask === undefined || mask === null ? undefined : view.getComputedStyle(mask)
      if (wrapper?.getAttribute('role') === 'presentation' && wrapper.children.length === 2
        && wrapper.lastElementChild === top && mask?.tagName === 'DIV'
        && mask.getAttribute('aria-hidden') !== 'false' && mask.getAttribute('role') === null
        && mask.getAttribute('tabindex') === null && mask.getAttribute('contenteditable') === null
        && mask.children.length === 0 && (mask.textContent ?? '').trim() === '' && mask.isConnected && !mask.hidden
        && maskStyle?.display !== 'none' && maskStyle?.visibility !== 'hidden' && mask.getClientRects().length > 0) {
        mask.click()
        return
      }
    } else if (top.getAttribute('data-menu-material') === 'translucent'
      && layers.filter(layer => layer.getAttribute('role') === 'menu').length === 1) {
      // DSH Menu closes on an outside pointerdown. Dispatch on the document,
      // never on an arbitrary menu item or third-party action.
      page.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      return
    }
    blocked()
  }
  const capture = { capture: true }
  view.addEventListener('dsh-mobile:native-back', onBack, capture)
  return () => { view.removeEventListener('dsh-mobile:native-back', onBack, capture) }
}

interface MobileSurface {
  readonly id: string
  readonly placement: MobileSurfacePlacement
  readonly label: string
  mount(container: HTMLElement): void | (() => void)
}
interface MobileClientApi {
  readonly host: {
    invoke(action: string, input: unknown): Promise<unknown>
    fetch(path: string, init?: RequestInit): Promise<Response>
    assetUrl(path: string): string
  }
  readonly ui: {
    registerSurface(surface: MobileSurface): () => void
    open(surfaceId: string): void
    close(surfaceId: string): void
    toast(message: string): void
  }
  readonly native: {
    capabilities(): Promise<readonly string[]>
    invoke(action: string, input?: unknown): Promise<unknown>
  }
  readonly signal: AbortSignal
  readonly document: Document
  readonly window: Window
}
interface MobileClientDefinition {
  readonly apiVersion: 1
  readonly id: string
  activate(api: MobileClientApi): void | (() => void) | Promise<void | (() => void)>
}

declare global {
  interface Window {
    dshMobile?: {
      register(mount: MobileExtensionMount): void
      define(definition: MobileClientDefinition): void
    }
    __DSH_MOBILE_FRONTEND__?: 'dedicated'
    __DSH_MOBILE_NATIVE__?: {
      capabilities(): Promise<readonly string[]> | readonly string[]
      invoke(action: string, input?: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>
    }
    __DSH_MOBILE_KEYBOARD_STATE__?: { readonly imeVisible: boolean; readonly noHardwareKeyboard: boolean } | null
  }
}

const queuedDefinitions: MobileClientDefinition[] = []
let queuedLegacyMount: MobileExtensionMount | undefined
if (typeof window !== 'undefined' && window.dshMobile === undefined) {
  window.dshMobile = {
    register: mount => { queuedLegacyMount = mount },
    define: definition => { queuedDefinitions.push(definition) },
  }
}

export function selectMobileControlLocale(documentLanguage = '', navigatorLanguages: readonly string[] = []): MobileControlLocale {
  for (const value of [documentLanguage, ...navigatorLanguages]) {
    const language = value.trim().toLowerCase().split(/[-_]/u)[0]
    if (language === 'it' || language === 'en' || language === 'zh') return language
  }
  return 'en'
}

export function selectedMobileControlLocale(): MobileControlLocale {
  return selectMobileControlLocale(document.documentElement.lang, navigator.languages?.length ? navigator.languages : [navigator.language])
}

/**
 * Guidance when an open third-party layer has no safe close action.
 * @param locale - current Mobile UI language.
 * @returns localized guidance.
 */
export function mobileBackBlockedMessage(locale: MobileControlLocale): string {
  const messages: Record<MobileControlLocale, string> = {
    en: 'Close the open panel first.',
    it: 'Chiudi prima il pannello aperto.',
    zh: '请先关闭当前弹层。',
  }
  return messages[locale]
}

/** Remount one plugin-owned surface when DSH changes the document language. */
export function installDshLanguageBoundSurface(install: () => () => void): () => void {
  let locale = selectedMobileControlLocale()
  let dispose = install()
  const observer = new MutationObserver(() => {
    const next = selectedMobileControlLocale()
    if (next === locale) return
    dispose()
    locale = next
    dispose = install()
  })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
  return () => {
    observer.disconnect()
    dispose()
  }
}

function controlTranslator(locale = selectedMobileControlLocale()): (key: string, values?: Readonly<Record<string, string | number>>) => string {
  const messages = MOBILE_CONTROL_MESSAGES as Record<MobileControlLocale, Record<string, string>>
  return (key, values = {}) => {
    const template = messages[locale][key] ?? messages.en[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (_match: string, name: string) => String(values[name] ?? `{${name}}`))
  }
}

export function normalizeDiagnosticOverall(value: unknown): 'ok' | 'attention' | 'error' {
  return value === 'ok' ? 'ok' : value === 'attention' ? 'attention' : 'error'
}

export function normalizeDiagnosticStatus(value: unknown): 'ok' | 'warning' | 'error' | 'info' {
  return value === 'ok' || value === 'warning' || value === 'error' || value === 'info' ? value : 'error'
}

export function diagnosticOverallForChecks(value: unknown, statuses: readonly unknown[]): 'ok' | 'attention' | 'error' {
  const normalized = statuses.map(normalizeDiagnosticStatus)
  const payloadOverall = normalizeDiagnosticOverall(value)
  if (payloadOverall === 'error' || normalized.includes('error')) return 'error'
  if (payloadOverall === 'attention' || normalized.includes('warning')) return 'attention'
  return 'ok'
}

export function validateDiagnosticChecks(value: unknown): { readonly entries: readonly Record<string, unknown>[]; readonly malformed: boolean } {
  if (!Array.isArray(value)) return { entries: [], malformed: true }
  const entries: Record<string, unknown>[] = []
  let malformed = false
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) { malformed = true; continue }
    entries.push(candidate as Record<string, unknown>)
  }
  return { entries, malformed }
}

export function diagnosticEntriesForRender(data: Readonly<Record<string, unknown>>): readonly Record<string, unknown>[] {
  const overallKnown = data.overall === 'ok' || data.overall === 'attention' || data.overall === 'error'
  const validated = validateDiagnosticChecks(data.checks)
  const statusesKnown = validated.entries.every(entry => entry.status === 'ok' || entry.status === 'warning' || entry.status === 'error' || entry.status === 'info')
  if (!overallKnown || validated.malformed || validated.entries.length === 0 || !statusesKnown) {
    throw new TypeError('diagnostics envelope is unavailable')
  }
  return validated.entries
}

export function renderDiagnosticPayloadSafely(
  data: Record<string, unknown>,
  render: (data: Record<string, unknown>) => void,
  onFailure: (error: unknown) => void,
): void {
  try { render(data) } catch (error) { onFailure(error) }
}

export function diagnosticServerCopy(entry: Readonly<Record<string, unknown>>): { readonly label: string; readonly detail: string; readonly action: string } {
  return {
    label: typeof entry.label === 'string' ? entry.label : '',
    detail: typeof entry.detail === 'string' ? entry.detail : '',
    action: typeof entry.action === 'string' ? entry.action : '',
  }
}

/**
 * Match DSH's client-side privilege hint to the authenticated mobile gateway.
 * The gateway authenticates the paired device and forwards allowed requests to
 * DSH's loopback listener, so settings RPCs receive the same Host-side checks
 * as the desktop page even though the phone's visible URL is a LAN address.
 */
export function trustAuthenticatedGatewayConnection(connection: MobileConnectionHandle): () => void {
  const previous = connection.isLoopback
  connection.isLoopback = true
  return () => { connection.isLoopback = previous }
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  return node
}

interface MobileSwitchComputerCopy {
  readonly title: string
  readonly description: string
  readonly action: string
  readonly busy: string
  readonly retry: string
  readonly error: string
}

function mobileSwitchComputerCopy(locale: MobileControlLocale): MobileSwitchComputerCopy {
  if (locale === 'zh') return {
    title: '切换电脑',
    description: '返回已配对设备列表，选择要打开的电脑。',
    action: '切换电脑',
    busy: '正在切换…',
    retry: '重试',
    error: '切换失败，请重试。',
  }
  if (locale === 'it') return {
    title: 'Cambia computer',
    description: 'Torna all’elenco dei computer associati e scegli quale aprire.',
    action: 'Cambia computer',
    busy: 'Cambio in corso…',
    retry: 'Riprova',
    error: 'Cambio non riuscito. Riprova.',
  }
  return {
    title: 'Switch computer',
    description: 'Return to the paired-device list and choose a computer to open.',
    action: 'Switch computer',
    busy: 'Switching…',
    retry: 'Retry',
    error: 'Could not switch computers. Try again.',
  }
}

function useMobileNativeSettingsAction(action: MobileNativeSettingsAction) {
  const [controller] = useState(() => new MobileNativeSettingsActionController(action, () => window.__DSH_MOBILE_NATIVE__))
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useEffect(() => {
    controller.start()
    window.addEventListener('dsh-mobile-native-ready', controller.refresh)
    return () => {
      window.removeEventListener('dsh-mobile-native-ready', controller.refresh)
      controller.stop()
    }
  }, [controller])
  return { ...snapshot, invoke: controller.invoke }
}

/** Render the native-app-only action in DSH's General settings row style. */
function MobileSwitchComputerRow(): unknown {
  const { supported, state, invoke } = useMobileNativeSettingsAction('mobile.switch-computer')
  if (!supported) return null
  const locale = selectedMobileControlLocale()
  const copy = mobileSwitchComputerCopy(locale)
  // Native navigation owns the successful WebView replacement.
  const busy = state === 'busy' || state === 'success'
  return createElement('div', { className: 'dsh-mobile-settings_row', lang: locale },
    createElement('div', { className: 'dsh-mobile-settings_rowText' },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, state === 'error' ? copy.error : copy.description),
    ),
    createElement('button', {
      type: 'button',
      className: 'dsh-mobile-settings_selector',
      disabled: busy,
      'aria-busy': busy ? 'true' : undefined,
      onClick: invoke,
    }, busy ? copy.busy : state === 'error' ? copy.retry : copy.action),
  )
}

interface MobileTaskNotificationCopy {
  readonly title: string
  readonly description: string
  readonly action: string
  readonly busy: string
  readonly success: string
  readonly reopen: string
  readonly error: string
  readonly retry: string
}

function mobileTaskNotificationCopy(locale: MobileControlLocale): MobileTaskNotificationCopy {
  if (locale === 'zh') return {
    title: '任务通知',
    description: '在 Android 系统中开启任务完成和待确认提醒。',
    action: '通知设置',
    busy: '正在打开…',
    success: '请在系统提示或设置中确认任务通知权限。',
    reopen: '重新打开',
    error: '无法打开通知设置，请重试。',
    retry: '重试',
  }
  if (locale === 'it') return {
    title: 'Notifiche delle attività',
    description: 'Attiva gli avvisi Android per le attività completate o in attesa di conferma.',
    action: 'Impostazioni notifiche',
    busy: 'Apertura…',
    success: 'Conferma il permesso nella richiesta o nelle impostazioni di sistema.',
    reopen: 'Riapri',
    error: 'Impossibile aprire le impostazioni delle notifiche. Riprova.',
    retry: 'Riprova',
  }
  return {
    title: 'Task notifications',
    description: 'Enable Android reminders for completed tasks and pending confirmation.',
    action: 'Notification settings',
    busy: 'Opening…',
    success: 'Confirm notification access in the system prompt or settings.',
    reopen: 'Open again',
    error: 'Could not open notification settings. Try again.',
    retry: 'Retry',
  }
}

/** Render the Android-only notification permission entry in DSH General settings. */
function MobileTaskNotificationRow(): unknown {
  const { supported, state, invoke } = useMobileNativeSettingsAction('notification.settings')
  if (!supported) return null
  const locale = selectedMobileControlLocale()
  const copy = mobileTaskNotificationCopy(locale)
  return createElement('div', { className: 'dsh-mobile-settings_row', lang: locale },
    createElement('div', { className: 'dsh-mobile-settings_rowText' },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' },
        state === 'success' ? copy.success : state === 'error' ? copy.error : copy.description),
    ),
    createElement('button', {
      type: 'button',
      className: 'dsh-mobile-settings_selector',
      disabled: state === 'busy',
      'aria-busy': state === 'busy' ? 'true' : undefined,
      onClick: invoke,
    }, state === 'busy' ? copy.busy : state === 'success' ? copy.reopen : state === 'error' ? copy.retry : copy.action),
  )
}

interface MobileBackgroundNotificationCopy {
  readonly title: string
  readonly description: string
  readonly enabled: string
  readonly disabled: string
  readonly busy: string
  readonly error: string
  readonly connected: string
  readonly disconnected: string
}

function mobileBackgroundNotificationCopy(locale: MobileControlLocale): MobileBackgroundNotificationCopy {
  if (locale === 'zh') return {
    title: '后台任务提醒',
    description: 'App 页面被系统挂起后，通过可关闭的常驻连接继续接收任务完成提醒。',
    enabled: '关闭后台提醒',
    disabled: '开启后台提醒',
    busy: '正在处理…',
    error: '无法更新后台提醒；请确认任务通知权限和当前连接。',
    connected: '已连接',
    disconnected: '未连接',
  }
  if (locale === 'it') return {
    title: 'Promemoria in background',
    description: 'Continua a ricevere gli avvisi quando Android sospende la pagina, tramite una connessione persistente disattivabile.',
    enabled: 'Disattiva promemoria',
    disabled: 'Attiva promemoria',
    busy: 'Operazione…',
    error: 'Impossibile aggiornare i promemoria; controlla il permesso notifiche e la connessione attiva.',
    connected: 'Connesso',
    disconnected: 'Non connesso',
  }
  return {
    title: 'Background task reminders',
    description: 'Keep receiving completion alerts after Android suspends the page, through a dismissible persistent connection.',
    enabled: 'Disable background reminders',
    disabled: 'Enable background reminders',
    busy: 'Working…',
    error: 'Could not update background reminders. Check notification permission and the active connection.',
    connected: 'Connected',
    disconnected: 'Not connected',
  }
}

/** Render the App's real connection state when the installed App reports it. */
export function mobileBackgroundStatusText(
  locale: MobileControlLocale,
  connected: boolean | undefined,
  lastError: string | undefined,
): string | undefined {
  if (connected === undefined) return undefined
  const copy = mobileBackgroundNotificationCopy(locale)
  if (connected) return copy.connected
  return lastError === undefined ? copy.disconnected : `${copy.disconnected} (${lastError})`
}

/** Android-only opt-in for the foreground SSE fallback when the WebView is suspended. */
function MobileBackgroundNotificationRow(): unknown {
  const [supported, setSupported] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [connected, setConnected] = useState<boolean | undefined>(undefined)
  const [lastError, setLastError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    let active = true
    const refresh = (): void => {
      const attempt = ++generation.current
      const bridge = window.__DSH_MOBILE_NATIVE__
      if (bridge === undefined) {
        if (active) { setSupported(false); setError(false) }
        return
      }
      void Promise.resolve(bridge.capabilities()).then(async capabilities => {
        const available = capabilities.includes('notification.background.get') && capabilities.includes('notification.background.set')
        if (!active || attempt !== generation.current) return
        setSupported(available)
        if (!available) return
        const result = await bridge.invoke('notification.background.get', {}) as {
          readonly enabled?: unknown
          readonly connected?: unknown
          readonly lastError?: unknown
        }
        if (!active || attempt !== generation.current) return
        if (typeof result?.enabled !== 'boolean') throw new Error('invalid background notification status')
        setEnabled(result.enabled)
        setConnected(typeof result.connected === 'boolean' ? result.connected : undefined)
        setLastError(typeof result.lastError === 'string' ? result.lastError : undefined)
        setError(false)
      }).catch(() => {
        if (active && attempt === generation.current) { setSupported(true); setError(true) }
      })
    }
    refresh()
    window.addEventListener('dsh-mobile-native-ready', refresh)
    return () => {
      active = false
      generation.current += 1
      window.removeEventListener('dsh-mobile-native-ready', refresh)
    }
  }, [])
  if (!supported) return null
  const locale = selectedMobileControlLocale()
  const copy = mobileBackgroundNotificationCopy(locale)
  const statusText = enabled ? mobileBackgroundStatusText(locale, connected, lastError) : undefined
  const toggle = (): void => {
    const bridge = window.__DSH_MOBILE_NATIVE__
    if (bridge === undefined || busy) return
    const attempt = ++generation.current
    setBusy(true); setError(false)
    void bridge.invoke('notification.background.set', { enabled: !enabled }).then(result => {
      if (attempt !== generation.current) return
      const next = (result as { readonly enabled?: unknown } | undefined)?.enabled
      if (typeof next !== 'boolean') throw new Error('invalid background notification status')
      setEnabled(next)
      // The set acknowledgement only carries `enabled`; read the connection state that the
      // service just started to settle on.
      void bridge.invoke('notification.background.get', {}).then(statusResult => {
        if (attempt !== generation.current) return
        const status = statusResult as {
          readonly enabled?: unknown
          readonly connected?: unknown
          readonly lastError?: unknown
        } | undefined
        if (typeof status?.enabled === 'boolean') setEnabled(status.enabled)
        setConnected(typeof status?.connected === 'boolean' ? status.connected : undefined)
        setLastError(typeof status?.lastError === 'string' ? status.lastError : undefined)
      }).catch(() => undefined)
    }).catch(() => {
      if (attempt === generation.current) setError(true)
    }).finally(() => {
      if (attempt === generation.current) setBusy(false)
    })
  }
  return createElement('div', { className: 'dsh-mobile-settings_row', lang: locale },
    createElement('div', { className: 'dsh-mobile-settings_rowText' },
      createElement('div', { className: 'dsh-mobile-settings_title' }, copy.title),
      createElement('div', { className: 'dsh-mobile-settings_desc', 'aria-live': 'polite' }, error ? copy.error : statusText ?? copy.description),
    ),
    createElement('button', {
      type: 'button',
      className: 'dsh-mobile-settings_selector',
      disabled: busy,
      'aria-busy': busy ? 'true' : undefined,
      'aria-pressed': enabled ? 'true' : 'false',
      onClick: toggle,
    }, busy ? copy.busy : enabled ? copy.enabled : copy.disabled),
  )
}

const CONTROL_REQUEST_TIMEOUT_MS = 15_000
const LONG_CONTROL_REQUEST_TIMEOUT_MS = 210_000
const CONTROL_PANEL_ID = 'dsh-mobile-control-panel'

export interface ClientReleaseInfo {
  readonly updateAvailable: boolean
  readonly latestVersion?: string
  readonly androidVersion?: string
  readonly androidDownloadUrl: string
  /** Published APK byte size read from the release bucket. */
  readonly androidCompatBytes?: number
  /** Trimmed release notes body for the preview card (best effort). */
  readonly releaseNotes?: string
}

function releaseVersion(value: unknown): string | undefined {
  return typeof value === 'string'
    && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value)
    ? value
    : undefined
}

/** Reduce the loopback release response to trusted text and download metadata. */
export function clientReleaseInfo(data: Readonly<Record<string, unknown>>): ClientReleaseInfo {
  const latestVersion = releaseVersion(data.latestVersion)
  const androidVersion = releaseVersion(data.androidVersion)
  const expectedAndroidDownloadUrl = androidVersion === undefined ? undefined : androidAppApkUrl(androidVersion)
  const androidDownloadUrl = expectedAndroidDownloadUrl !== undefined && data.androidDownloadUrl === expectedAndroidDownloadUrl
    ? expectedAndroidDownloadUrl
    : ANDROID_RELEASE_MANIFEST_URL
  return {
    updateAvailable: data.updateAvailable === true && latestVersion !== undefined,
    ...(latestVersion === undefined ? {} : { latestVersion }),
    ...(androidVersion === undefined ? {} : { androidVersion }),
    androidDownloadUrl,
    ...(typeof data.androidCompatBytes === 'number' && data.androidCompatBytes > 0 ? { androidCompatBytes: data.androidCompatBytes } : {}),
    ...(typeof data.releaseNotes === 'string' && data.releaseNotes !== '' ? { releaseNotes: data.releaseNotes.slice(0, 4000) } : {}),
  }
}

/** Non-2xx answer from the local admin routes; `status` tells a missing route from a plugin error. */
class ControlRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** Whether the host answered 404, which means this plugin's admin route is not registered yet. */
function controlRouteMissing(error: unknown): boolean {
  return error instanceof ControlRequestError && error.status === 404
}

async function requestJson(
  path: string,
  init?: RequestInit,
  timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const controller = new AbortController()
  const upstreamSignal = init?.signal
  const abortFromUpstream = (): void => { controller.abort(upstreamSignal?.reason) }
  if (upstreamSignal?.aborted === true) abortFromUpstream()
  else upstreamSignal?.addEventListener('abort', abortFromUpstream, { once: true })
  const timer = window.setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetch(path, {
      ...init,
      signal: controller.signal,
      headers: localAdminRequestHeaders(init, location),
    })
    // Read the text first: a proxy, an older host, or a non-plugin route can answer
    // with a plain-text body, and response.json() would surface a raw SyntaxError.
    const text = await response.text()
    let body: Record<string, unknown> = {}
    if (text.trim() !== '') {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        if (!response.ok) throw new ControlRequestError(response.status, `HTTP ${String(response.status)} (${path})`)
        throw new Error(`${controlTranslator()('invalidResponse')} (${path})`)
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (!response.ok) throw new ControlRequestError(response.status, `HTTP ${String(response.status)} (${path})`)
        throw new Error(`${controlTranslator()('invalidResponse')} (${path})`)
      }
      body = parsed as Record<string, unknown>
    }
    if (!response.ok) {
      throw new ControlRequestError(response.status, typeof body.error === 'string' ? body.error : `HTTP ${String(response.status)}`)
    }
    return body
  } catch (error) {
    if (controller.signal.aborted && upstreamSignal?.aborted !== true) {
      throw new Error(controlTranslator()('requestTimeout'))
    }
    throw error
  } finally {
    clearTimeout(timer)
    upstreamSignal?.removeEventListener('abort', abortFromUpstream)
  }
}

/**
 * Localize a diagnostic entry, retaining Host text for unknown diagnostic reasons.
 * @param entry Diagnostic fields received from the control API.
 * @param locale Language of the mounted control panel.
 * @param versions Optional version fields from the diagnostic response.
 * @returns Detail and next-step text shared by the visible card and copied report.
 */
export function localizedDiagnosticEntryCopy(
  entry: Readonly<Record<string, unknown>>,
  locale: MobileControlLocale,
  versions?: unknown,
): { readonly detail: string; readonly action: string } {
  const serverCopy = diagnosticServerCopy(entry)
  const reason = typeof entry.reason === 'string' ? entry.reason : ''
  const facts = entry.facts !== null && typeof entry.facts === 'object' ? entry.facts as Record<string, unknown> : {}
  const catalog = DIAGNOSTIC_REASON_MESSAGES[locale] as Readonly<Record<string, readonly [string, string]>>
  const templates = Object.prototype.hasOwnProperty.call(catalog, reason) ? catalog[reason] : undefined
  if (templates === undefined) return serverCopy
  const values: Record<string, string> = {
    interfaceName: typeof facts.interfaceName === 'string' ? facts.interfaceName : '',
    endpointSuffix: typeof facts.endpointSuffix === 'string' ? facts.endpointSuffix : '',
  }
  const interpolate = (template: string): string => template.replace(/\{(\w+)\}/gu, (_match, key: string) => values[key] ?? '')
  let detail = interpolate(templates[0])
  const action = interpolate(templates[1])
  if (reason === 'versions-current') {
    const fields = versions !== null && typeof versions === 'object' ? versions as Record<string, unknown> : {}
    if ([fields.plugin, fields.dsh, fields.minimumAndroidApp].every(value => typeof value === 'string')) {
      detail += ` plugin ${String(fields.plugin)}, DSH ${String(fields.dsh)}, Android ${String(fields.minimumAndroidApp)}.`
    }
  }
  return { detail, action }
}

function installControl(ctx: ClientContext): { remove: () => void; toggle: () => void; isOpen: () => boolean } {

  const locale = selectedMobileControlLocale()
  const localeTag = locale === 'it' ? 'it-IT' : locale === 'zh' ? 'zh-CN' : 'en-US'
  const t = controlTranslator(locale)
  const lifecycle = new AbortController()
  const controlRequestJson = (path: string, init?: RequestInit, timeoutMs?: number): Promise<Record<string, unknown>> => requestJson(path, { ...init, signal: lifecycle.signal }, timeoutMs)
  const root = element('div', 'dsh-mobile-control'); root.lang = locale
  const panel = element('section', 'dsh-mobile-control__panel'); panel.id = CONTROL_PANEL_ID; panel.hidden = true; panel.lang = locale
  panel.setAttribute('aria-label', t('mobileAccess'))
  const header = element('header', 'dsh-mobile-control__header')
  const title = element('h2'); title.textContent = t('mobileAccess')
  const headerActions = element('div', 'dsh-mobile-control__header-actions')
  const updatePlugin = element('button', 'dsh-mobile-control__update-plugin'); updatePlugin.type = 'button'; updatePlugin.textContent = t('updatePlugin'); updatePlugin.hidden = true
  // Preview card shown before applying an update: what’s new + notices, then confirm.
  const updateCard = element('div', 'dsh-mobile-control__update-card'); updateCard.hidden = true
  const updateCardTitle = element('div', 'dsh-mobile-control__update-card-title')
  const updateCardNotes = element('pre', 'dsh-mobile-control__update-notes'); updateCardNotes.setAttribute('tabindex', '0')
  const updateCardNotice = element('p', 'dsh-mobile-control__update-notice'); updateCardNotice.textContent = t('updateNotice')
  const updateActions = element('div', 'dsh-mobile-control__update-actions')
  const updateNow = element('button', 'dsh-mobile-control__primary'); updateNow.type = 'button'; updateNow.textContent = t('updateNow')
  const updateLater = element('button', 'dsh-mobile-control__secondary'); updateLater.type = 'button'; updateLater.textContent = t('updateLater')
  updateActions.append(updateLater, updateNow); updateCard.append(updateCardTitle, updateCardNotes, updateCardNotice, updateActions)
  const diagnosticsEntry = element('button', 'dsh-mobile-control__diagnostic-entry'); diagnosticsEntry.type = 'button'; diagnosticsEntry.textContent = t('diagnostics'); diagnosticsEntry.setAttribute('aria-label', t('openDiagnostics')); diagnosticsEntry.setAttribute('aria-pressed', 'false')
  const close = element('button', 'dsh-mobile-control__close'); close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', t('collapseMobileAccess'))
  const devicesEntry = element('button', 'dsh-mobile-control__diagnostic-entry'); devicesEntry.type = 'button'; devicesEntry.textContent = t('device'); devicesEntry.setAttribute('aria-label', t('connectedDevices')); devicesEntry.setAttribute('aria-pressed', 'false')
  const phoneEntry = element('button', 'dsh-mobile-control__diagnostic-entry'); phoneEntry.type = 'button'; phoneEntry.textContent = t('phoneLinkEntry'); phoneEntry.setAttribute('aria-label', t('openPhoneLink')); phoneEntry.setAttribute('aria-pressed', 'false')
  headerActions.append(updatePlugin, diagnosticsEntry, devicesEntry, phoneEntry, close)
  const releaseNotice = element('p', 'dsh-mobile-control__release-notice'); releaseNotice.hidden = true; releaseNotice.setAttribute('role', 'status'); releaseNotice.setAttribute('aria-live', 'polite')
  const appDownloads = element('div', 'dsh-mobile-control__app-downloads')
  const appDownload = element('a', 'dsh-mobile-control__app-download'); appDownload.href = ANDROID_RELEASE_MANIFEST_URL; appDownload.target = '_blank'; appDownload.rel = 'noopener noreferrer'; appDownload.textContent = t('downloadAndroid'); appDownload.setAttribute('aria-label', t('downloadAndroidAria'))
  appDownloads.append(appDownload)
  const lanView = element('div', 'dsh-mobile-control__view')
  const lanSetup = element('section', 'dsh-mobile-control__lan-setup'); lanSetup.hidden = true
  const lanSetupTitle = element('h3', 'dsh-mobile-control__section-title'); lanSetupTitle.textContent = t('lanSetupTitle')
  const lanSetupIntro = element('p', 'dsh-mobile-control__intro'); lanSetupIntro.textContent = t('lanSetupIntro')
  const lanSetupForm = element('div', 'dsh-mobile-control__lan-setup-form')
  const lanSetupLabel = element('label', 'dsh-mobile-control__field'); lanSetupLabel.textContent = t('lanSetupNetwork')
  const lanSetupSelect = element('select'); lanSetupSelect.setAttribute('aria-label', t('lanSetupNetwork'))
  const lanSetupNote = element('p', 'dsh-mobile-control__component-note'); lanSetupNote.textContent = t('lanSetupFirewallNote')
  const lanSetupActions = element('div', 'dsh-mobile-control__lan-setup-actions')
  const lanSetupRefresh = element('button', 'dsh-mobile-control__secondary'); lanSetupRefresh.type = 'button'; lanSetupRefresh.textContent = t('lanSetupRefresh')
  const lanSetupConfigure = element('button', 'dsh-mobile-control__primary'); lanSetupConfigure.type = 'button'; lanSetupConfigure.textContent = t('lanSetupConfigure')
  const lanSetupStatus = element('p', 'dsh-mobile-control__status'); lanSetupStatus.setAttribute('role', 'status'); lanSetupStatus.setAttribute('aria-live', 'polite')
  // Changing the bound network after setup: re-enumerate interfaces, confirm, keep CA/pairings.
  const lanChange = element('section', 'dsh-mobile-control__lan-setup'); lanChange.hidden = true
  const lanChangeTitle = element('h3', 'dsh-mobile-control__section-title'); lanChangeTitle.textContent = t('lanChangeTitle')
  const lanChangeIntro = element('p', 'dsh-mobile-control__intro'); lanChangeIntro.textContent = t('lanChangeIntro')
  const lanChangeForm = element('div', 'dsh-mobile-control__lan-setup-form')
  const lanChangeLabel = element('label', 'dsh-mobile-control__field'); lanChangeLabel.textContent = t('lanChangeSelect')
  const lanChangeSelect = element('select'); lanChangeSelect.setAttribute('aria-label', t('lanChangeSelect'))
  lanChangeLabel.append(lanChangeSelect)
  const lanChangeActions = element('div', 'dsh-mobile-control__lan-setup-actions')
  const lanChangeRefresh = element('button', 'dsh-mobile-control__secondary'); lanChangeRefresh.type = 'button'; lanChangeRefresh.textContent = t('lanChangeRefresh')
  const lanChangeConfirm = element('button', 'dsh-mobile-control__primary'); lanChangeConfirm.type = 'button'; lanChangeConfirm.textContent = t('lanChangeConfirm')
  lanChangeActions.append(lanChangeRefresh, lanChangeConfirm)
  const lanChangeStatus = element('p', 'dsh-mobile-control__status'); lanChangeStatus.setAttribute('role', 'status'); lanChangeStatus.setAttribute('aria-live', 'polite')
  lanChangeForm.append(lanChangeLabel, lanChangeActions)
  lanChange.append(lanChangeTitle, lanChangeIntro, lanChangeForm, lanChangeStatus)
  const trustedNetworks = element('details', 'dsh-mobile-control__details')
  const trustedNetworksSummary = element('summary'); trustedNetworksSummary.textContent = t('trustedNetworksTitle')
  const trustedNetworksHelp = element('p', 'dsh-mobile-control__component-note'); trustedNetworksHelp.textContent = t('trustedNetworksHelp')
  const trustedNetworksLabel = element('label', 'dsh-mobile-control__field'); trustedNetworksLabel.textContent = t('trustedNetworksLabel')
  const trustedNetworksInput = element('textarea'); trustedNetworksInput.rows = 2; trustedNetworksInput.placeholder = '11.24.0.0/24\n2001:db8::/32'; trustedNetworksInput.autocomplete = 'off'; trustedNetworksInput.spellcheck = false
  const trustedNetworksSave = element('button', 'dsh-mobile-control__secondary'); trustedNetworksSave.type = 'button'; trustedNetworksSave.textContent = t('trustedNetworksSave')
  const trustedNetworksStatus = element('p', 'dsh-mobile-control__status'); trustedNetworksStatus.setAttribute('role', 'status'); trustedNetworksStatus.setAttribute('aria-live', 'polite')
  trustedNetworksLabel.append(trustedNetworksInput); trustedNetworks.append(trustedNetworksSummary, trustedNetworksHelp, trustedNetworksLabel, trustedNetworksSave, trustedNetworksStatus)
  let trustedNetworksLoaded = false
  let trustedNetworksLoading = false
  let trustedNetworksSupported = false
  let trustedNetworksDirty = false
  let trustedNetworksBusy = false
  const syncTrustedNetworksControls = (): void => {
    const enabled = trustedNetworksLoaded && trustedNetworksSupported && !trustedNetworksLoading && !trustedNetworksBusy
    trustedNetworksInput.disabled = !enabled
    trustedNetworksSave.disabled = !enabled
    trustedNetworks.setAttribute('aria-busy', String(trustedNetworksLoading || trustedNetworksBusy))
  }
  syncTrustedNetworksControls()
  const renderTrustedNetworks = (data: Record<string, unknown>): void => {
    trustedNetworksLoaded = true
    trustedNetworksSupported = data.supported === true
    syncTrustedNetworksControls()
    if (!trustedNetworksDirty) trustedNetworksInput.value = Array.isArray(data.extraAllowedCidrs) ? data.extraAllowedCidrs.filter(value => typeof value === 'string').join('\n') : ''
    trustedNetworksStatus.textContent = !trustedNetworksSupported ? t('trustedNetworksUnavailable') : data.restartRequired === true ? t('trustedNetworksRestart') : ''
    trustedNetworksHelp.textContent = `${t('trustedNetworksHelp')}${data.windowsFirewall === true ? ` ${t('trustedNetworksWindows')}` : ''}`
  }
  trustedNetworks.addEventListener('toggle', () => {
    if (!trustedNetworks.open || trustedNetworksLoaded || trustedNetworksLoading) return
    trustedNetworksLoading = true
    syncTrustedNetworksControls()
    trustedNetworksStatus.textContent = t('loadingStatus')
    void controlRequestJson('/api/mobile-access/lan/trusted-networks').then(renderTrustedNetworks, () => {
      trustedNetworksLoaded = false; trustedNetworksSupported = false; trustedNetworksStatus.textContent = t('trustedNetworksFailed')
    }).finally(() => { trustedNetworksLoading = false; syncTrustedNetworksControls() })
  })
  trustedNetworksInput.addEventListener('input', () => { trustedNetworksDirty = true; trustedNetworksInput.removeAttribute('aria-invalid') })
  trustedNetworksSave.addEventListener('click', () => {
    if (trustedNetworksBusy || !trustedNetworksLoaded || !trustedNetworksSupported) return
    trustedNetworksBusy = true; syncTrustedNetworksControls()
    const extraAllowedCidrs = trustedNetworksInput.value.trim().split(/[\s,]+/u).filter(Boolean)
    void controlRequestJson('/api/mobile-access/lan/trusted-networks', { method: 'POST', body: JSON.stringify({ extraAllowedCidrs }) }).then(data => {
      trustedNetworksDirty = false; renderTrustedNetworks(data)
    }, () => { trustedNetworksStatus.textContent = t('trustedNetworksInvalid'); trustedNetworksInput.setAttribute('aria-invalid', 'true') }).finally(() => {
      trustedNetworksBusy = false; syncTrustedNetworksControls()
    })
  })
  const loopbackTunnel = element('details', 'dsh-mobile-control__details')
  const loopbackTunnelSummary = element('summary'); loopbackTunnelSummary.textContent = t('loopbackTunnelTitle')
  const loopbackTunnelHelp = element('p', 'dsh-mobile-control__component-note'); loopbackTunnelHelp.textContent = t('loopbackTunnelHelp')
  const loopbackTunnelRisk = element('p', 'dsh-mobile-control__component-note')
  // The visitor may be bound to its own port, so the port is an explicit field rather than a
  // value inferred from the listener.
  const loopbackTunnelPortRow = element('label', 'dsh-mobile-control__component-note')
  const loopbackTunnelPortLabel = element('span'); loopbackTunnelPortLabel.textContent = t('loopbackTunnelPortLabel')
  const loopbackTunnelPortInput = element('input', 'dsh-mobile-control__text')
  loopbackTunnelPortInput.type = 'number'
  loopbackTunnelPortInput.min = '1'
  loopbackTunnelPortInput.max = '65535'
  loopbackTunnelPortInput.step = '1'
  loopbackTunnelPortInput.inputMode = 'numeric'
  const loopbackTunnelPortHint = element('p', 'dsh-mobile-control__component-note'); loopbackTunnelPortHint.textContent = t('loopbackTunnelPortHint')
  // Changing the port used to mean toggling the switch off and on, because the switch is the
  // only thing that posts. This applies the field while leaving the switch alone.
  const loopbackTunnelPortApply = element('button', 'dsh-mobile-control__secondary')
  loopbackTunnelPortApply.type = 'button'
  loopbackTunnelPortApply.textContent = t('loopbackTunnelPortApply')
  loopbackTunnelPortRow.append(loopbackTunnelPortLabel, loopbackTunnelPortInput, loopbackTunnelPortApply)
  const loopbackTunnelToggle = element('button', 'dsh-mobile-control__secondary'); loopbackTunnelToggle.type = 'button'
  const loopbackTunnelStatus = element('p', 'dsh-mobile-control__status'); loopbackTunnelStatus.setAttribute('role', 'status'); loopbackTunnelStatus.setAttribute('aria-live', 'polite')
  loopbackTunnel.append(loopbackTunnelSummary, loopbackTunnelHelp, loopbackTunnelRisk, loopbackTunnelPortRow, loopbackTunnelPortHint, loopbackTunnelToggle, loopbackTunnelStatus)
  let loopbackTunnelLoaded = false
  let loopbackTunnelLoading = false
  let loopbackTunnelSupported = false
  let loopbackTunnelBusy = false
  let loopbackTunnelEnabled = false
  let loopbackTunnelPort = 3443
  const syncLoopbackTunnelControls = (): void => {
    const ready = loopbackTunnelLoaded && loopbackTunnelSupported && !loopbackTunnelLoading && !loopbackTunnelBusy
    loopbackTunnelToggle.disabled = !ready
    loopbackTunnelToggle.hidden = loopbackTunnelLoaded && !loopbackTunnelSupported
    loopbackTunnelToggle.setAttribute('aria-pressed', String(loopbackTunnelEnabled))
    loopbackTunnelToggle.textContent = loopbackTunnelEnabled ? t('loopbackTunnelOn') : t('loopbackTunnelOff')
    loopbackTunnelRisk.textContent = t('loopbackTunnelRisk').replaceAll('{port}', String(loopbackTunnelPort))
    loopbackTunnelPortRow.hidden = loopbackTunnelLoaded && !loopbackTunnelSupported
    loopbackTunnelPortHint.hidden = loopbackTunnelPortRow.hidden
    loopbackTunnelPortInput.disabled = !ready
    loopbackTunnelPortApply.disabled = !ready
    if (document.activeElement !== loopbackTunnelPortInput) loopbackTunnelPortInput.value = String(loopbackTunnelPort)
    loopbackTunnel.setAttribute('aria-busy', String(loopbackTunnelLoading || loopbackTunnelBusy))
  }
  syncLoopbackTunnelControls()
  const renderLoopbackTunnel = (data: Record<string, unknown>): void => {
    loopbackTunnelLoaded = true
    loopbackTunnelSupported = data.supported === true
    loopbackTunnelEnabled = data.enabled === true
    if (typeof data.tunnelPort === 'number') loopbackTunnelPort = data.tunnelPort
    else if (typeof data.listenPort === 'number') loopbackTunnelPort = data.listenPort
    syncLoopbackTunnelControls()
    loopbackTunnelStatus.textContent = !loopbackTunnelSupported
      ? t('loopbackTunnelUnavailable')
      : data.restartRequired === true ? t('loopbackTunnelRestart') : ''
  }
  // The switch changes what the listener accepts, so it is read on open and saved on
  // toggle; a saved change reports that a restart is still pending rather than
  // pretending the running listener already honours it.
  loopbackTunnel.addEventListener('toggle', () => {
    if (!loopbackTunnel.open || loopbackTunnelLoading) return
    loopbackTunnelLoading = true
    syncLoopbackTunnelControls()
    loopbackTunnelStatus.textContent = t('loadingStatus')
    void controlRequestJson('/api/mobile-access/lan/loopback-tunnel').then(renderLoopbackTunnel, () => {
      loopbackTunnelLoaded = false; loopbackTunnelSupported = false
      loopbackTunnelStatus.textContent = t('loopbackTunnelFailed')
    }).finally(() => { loopbackTunnelLoading = false; syncLoopbackTunnelControls() })
  })
  // Both the switch and the apply button post the same payload, so the port is validated in
  // one place and a malformed value is reported rather than silently replaced.
  const submitLoopbackTunnel = (enabled: boolean): void => {
    if (loopbackTunnelBusy || !loopbackTunnelLoaded || !loopbackTunnelSupported) return
    const requested = Number(loopbackTunnelPortInput.value)
    if (!Number.isInteger(requested) || requested < 1 || requested > 65535) {
      loopbackTunnelStatus.textContent = t('loopbackTunnelPortInvalid')
      return
    }
    loopbackTunnelBusy = true; syncLoopbackTunnelControls()
    void controlRequestJson('/api/mobile-access/lan/loopback-tunnel', {
      method: 'POST', body: JSON.stringify({ enabled, port: requested }),
    }).then(renderLoopbackTunnel, () => {
      loopbackTunnelStatus.textContent = t('loopbackTunnelInvalid')
    }).finally(() => { loopbackTunnelBusy = false; syncLoopbackTunnelControls() })
  }
  loopbackTunnelToggle.addEventListener('click', () => {
    submitLoopbackTunnel(!loopbackTunnelEnabled)
  })
  // Applying the port keeps the switch as it is, so a port change is one action instead of off/on.
  loopbackTunnelPortApply.addEventListener('click', () => { submitLoopbackTunnel(loopbackTunnelEnabled) })
  lanSetupLabel.append(lanSetupSelect); lanSetupActions.append(lanSetupRefresh, lanSetupConfigure); lanSetupForm.append(lanSetupLabel, lanSetupNote, lanSetupActions); lanSetup.append(lanSetupTitle, lanSetupIntro, lanSetupForm, lanSetupStatus)
  const access = element('div', 'dsh-mobile-control__access'); access.hidden = true
  const accessLabel = element('span', 'dsh-mobile-control__access-label'); accessLabel.textContent = t('browserAccess')
  const accessLink = element('a', 'dsh-mobile-control__access-link'); accessLink.target = '_blank'; accessLink.rel = 'noreferrer'
  access.append(accessLabel, accessLink)
  const qrBox = element('div', 'dsh-mobile-control__qr')
  const lanPairingValidity = element('p', 'dsh-mobile-control__component-status'); lanPairingValidity.hidden = true
  let activeLanPairUrl = ''
  let activeLanLoopbackPairUrl = ''
  let activeLanPairExpiresAt = 0
  let lanPairingBusy = false
  let lanPairingGeneration = 0
  const status = element('p', 'dsh-mobile-control__status'); status.textContent = t('loadingStatus')
  const actions = element('div', 'dsh-mobile-control__actions')
  const toggle = element('button', 'dsh-mobile-control__secondary'); toggle.type = 'button'
  const pair = element('button', 'dsh-mobile-control__primary'); pair.type = 'button'; pair.textContent = t('generateCopyKey')
  const linkPair = element('button', 'dsh-mobile-control__secondary'); linkPair.type = 'button'; linkPair.textContent = t('copyPairLink')
  // Shown only when the gateway reported a loopback address, so a LAN-only setup never
  // offers a link it cannot honour.
  const loopbackPair = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__loopback-pair'); loopbackPair.type = 'button'; loopbackPair.hidden = true; loopbackPair.textContent = t('loopbackPairCopy')
  const manageRow = element('div', 'dsh-mobile-control__manage-row')
  const manageDevices = element('button', 'dsh-mobile-control__manage'); manageDevices.type = 'button'; manageDevices.textContent = t('connectedDevices')
  manageRow.append(manageDevices)
  const devicePanel = element('div', 'dsh-mobile-control__devices')
  const wsPathsSection = element('section', 'dsh-mobile-control__ws-paths')
  const wsPathsTitle = element('h3', 'dsh-mobile-control__section-title'); wsPathsTitle.textContent = t('wsPathsTitle')
  const wsPathsIntro = element('p', 'dsh-mobile-control__intro'); wsPathsIntro.textContent = t('wsPathsIntro')
  const wsPathsDetected = element('div', 'dsh-mobile-control__ws-paths-detected'); wsPathsDetected.hidden = true
  const wsPathsDetectedTitle = element('p', 'dsh-mobile-control__ws-paths-detected-title'); wsPathsDetectedTitle.textContent = t('wsPathsDetected')
  const wsPathsDetectedList = element('ul', 'dsh-mobile-control__ws-paths-list')
  wsPathsDetected.append(wsPathsDetectedTitle, wsPathsDetectedList)
  const wsPathsList = element('ul', 'dsh-mobile-control__ws-paths-list')
  const wsPathsAdvanced = element('details', 'dsh-mobile-control__ws-paths-advanced')
  const wsPathsAdvancedSummary = element('summary'); wsPathsAdvancedSummary.textContent = t('wsPathsAdvancedToggle')
  const wsPathsAdvancedHint = element('p', 'dsh-mobile-control__intro'); wsPathsAdvancedHint.textContent = t('wsPathsAdvancedHint')
  const wsPathsRow = element('div', 'dsh-mobile-control__ws-paths-row')
  const wsPathsInput = element('input', 'dsh-mobile-control__ws-paths-input'); wsPathsInput.type = 'text'; wsPathsInput.placeholder = t('wsPathsPlaceholder'); wsPathsInput.setAttribute('aria-label', t('wsPathsTitle'))
  const wsPathsAdd = element('button', 'dsh-mobile-control__primary'); wsPathsAdd.type = 'button'; wsPathsAdd.textContent = t('wsPathsAdd')
  const wsPathsStatus = element('p', 'dsh-mobile-control__status'); wsPathsStatus.hidden = true; wsPathsStatus.setAttribute('aria-live', 'polite')
  wsPathsRow.append(wsPathsInput, wsPathsAdd)
  wsPathsAdvanced.append(wsPathsAdvancedSummary, wsPathsAdvancedHint, wsPathsRow, wsPathsStatus)
  wsPathsSection.append(wsPathsTitle, wsPathsIntro, wsPathsDetected, wsPathsList, wsPathsAdvanced)
  let wsPathsCurrent: string[] = []
  let wsPathsBlocked: { readonly path: string; readonly attempts: number }[] = []
  let wsPathsLoaded = false
  const renderWsPaths = (paths: readonly string[]): void => {
    wsPathsCurrent = [...paths]
    wsPathsList.replaceChildren()
    if (paths.length === 0) {
      const empty = element('li', 'dsh-mobile-control__ws-paths-empty'); empty.textContent = t('wsPathsEmpty'); wsPathsList.append(empty)
    }
    for (const path of paths) {
      const item = element('li', 'dsh-mobile-control__ws-paths-item')
      const label = element('code'); label.textContent = path
      const remove = element('button', 'dsh-mobile-control__ws-paths-remove'); remove.type = 'button'; remove.textContent = t('wsPathsRemove'); remove.setAttribute('aria-label', `${t('wsPathsRemove')}: ${path}`)
      remove.addEventListener('click', () => { void saveWsPaths(wsPathsCurrent.filter(entry => entry !== path)) })
      item.append(label, remove)
      wsPathsList.append(item)
    }
  }
  const wsGroupOf = (path: string): string => {
    const slash = path.lastIndexOf('/')
    return slash > 0 ? path.slice(0, slash) : '/'
  }
  let wsPathsSeenAttempts = 0
  let wsDotAnnounced = 0
  const wsDotStatus = element('p', 'dsh-mobile-control__ws-sr-status')
  wsDotStatus.setAttribute('role', 'status'); wsDotStatus.setAttribute('aria-atomic', 'true')
  const wsBlockedTotal = (blocked: readonly { readonly attempts: number }[]): number =>
    blocked.reduce((sum, entry) => sum + entry.attempts, 0)
  const renderWsDot = (): void => {
    for (const stale of document.querySelectorAll('.dsh-mobile-control__ws-dot')) stale.remove()
    if (!wsDotStatus.isConnected) root.append(wsDotStatus)
    const pending = wsPathsBlocked.filter(entry => !wsPathsCurrent.includes(entry.path))
    const pendingCount = pending.length
    if (pendingCount === 0 || wsBlockedTotal(wsPathsBlocked) <= wsPathsSeenAttempts) {
      if (pendingCount === 0 && wsDotAnnounced !== 0) { wsDotAnnounced = 0; wsDotStatus.textContent = '' }
      return
    }
    if (wsDotAnnounced !== pendingCount) {
      wsDotAnnounced = pendingCount
      wsDotStatus.textContent = t('wsPathsAnnounce', { n: String(pendingCount) })
    }
    for (const trigger of document.querySelectorAll('.dsh-mobile-control__trigger, .dsh-mobile-control__diagnostic-entry')) {
      const dot = element('span', 'dsh-mobile-control__ws-dot'); dot.textContent = String(pendingCount); dot.title = t('wsPathsNewBlocked'); dot.setAttribute('aria-hidden', 'true')
      dot.addEventListener('click', event => { event.stopPropagation(); setOpen(true); selectView('diagnostics') })
      trigger.append(dot)
    }
  }
  const renderWsBlocked = (blocked: readonly { readonly path: string; readonly attempts: number }[]): void => {
    wsPathsDetectedList.replaceChildren()
    const pending = blocked.filter(entry => !wsPathsCurrent.includes(entry.path))
    wsPathsDetected.hidden = pending.length === 0
    const groups = new Map<string, { readonly path: string; readonly attempts: number }[]>()
    for (const entry of pending) {
      const group = wsGroupOf(entry.path)
      const list = groups.get(group)
      if (list) list.push(entry); else groups.set(group, [entry])
    }
    for (const [group, entries] of groups) {
      const groupItem = element('li', 'dsh-mobile-control__ws-paths-group')
      const groupHead = element('div', 'dsh-mobile-control__ws-paths-group-head')
      const groupLabel = element('code'); groupLabel.textContent = `${group}/*`
      const groupCount = element('span', 'dsh-mobile-control__ws-count')
      groupCount.textContent = t('wsPathsGroupMeta', { n: entries.length, m: entries.reduce((sum, entry) => sum + entry.attempts, 0) })
      groupHead.append(groupLabel, groupCount)
      if (entries.length > 1) {
        const allowAll = element('button', 'dsh-mobile-control__primary'); allowAll.type = 'button'; allowAll.textContent = t('wsPathsAllowAll')
        allowAll.addEventListener('click', () => { saveWsPaths([...wsPathsCurrent, ...entries.map(entry => entry.path)]) })
        groupHead.append(allowAll)
      }
      groupItem.append(groupHead)
      for (const entry of entries) {
        const item = element('div', 'dsh-mobile-control__ws-paths-item is-child')
        const label = element('code'); label.textContent = `${entry.path} ×${String(entry.attempts)}`
        const allow = element('button', 'dsh-mobile-control__primary'); allow.type = 'button'; allow.textContent = t('wsPathsAllow'); allow.setAttribute('aria-label', `${t('wsPathsAllow')}: ${entry.path}`)
        allow.addEventListener('click', () => { saveWsPaths([...wsPathsCurrent, entry.path]) })
        item.append(label, allow)
        groupItem.append(item)
      }
      wsPathsDetectedList.append(groupItem)
    }
    renderWsDot()
  }
  const loadWsPaths = (): void => {
    void controlRequestJson('/api/mobile-access/remote/websocket-paths').then(data => {
      wsPathsLoaded = true
      wsPathsStatus.hidden = true
      renderWsPaths(Array.isArray(data.paths) ? data.paths.filter((entry): entry is string => typeof entry === 'string') : [])
      void controlRequestJson('/api/mobile-access/remote/websocket-paths/blocked').then(blocked => {
        const entries = Array.isArray(blocked.blocked) ? blocked.blocked : []
        wsPathsBlocked = entries.filter((entry): entry is { path: string; attempts: number } =>
          typeof entry === 'object' && entry !== null
          && typeof (entry as { path?: unknown }).path === 'string'
          && typeof (entry as { attempts?: unknown }).attempts === 'number')
        renderWsBlocked(wsPathsBlocked)
      }, () => { /* approved list already rendered; detected list stays hidden */ })
    }, error => {
      wsPathsStatus.hidden = false
      wsPathsStatus.textContent = t('requestFailed', { error: String(error) })
    })
  }
  const saveWsPaths = (paths: readonly string[]): void => {
    wsPathsStatus.hidden = true
    void controlRequestJson('/api/mobile-access/remote/websocket-paths', { method: 'POST', body: JSON.stringify({ paths }) }).then(data => {
      wsPathsLoaded = true
      renderWsPaths(Array.isArray(data.paths) ? data.paths.filter((entry): entry is string => typeof entry === 'string') : [])
      renderWsBlocked(wsPathsBlocked)
    }, error => {
      wsPathsStatus.hidden = false
      wsPathsStatus.textContent = t('requestFailed', { error: String(error) })
    })
  }
  wsPathsAdd.addEventListener('click', () => {
    const value = wsPathsInput.value.trim()
    if (value === '') {
      wsPathsStatus.hidden = false
      wsPathsStatus.textContent = t('wsPathsInvalid')
      return
    }
    wsPathsInput.value = ''
    saveWsPaths([...wsPathsCurrent, value])
  })
  const diagnosticsView = element('div', 'dsh-mobile-control__view is-diagnostics'); diagnosticsView.hidden = true
  // The connected-device list is its own page (like diagnostics), reached from the
  // LAN view's "Connected devices" button, instead of expanding inline.
  const devicesView = element('div', 'dsh-mobile-control__view is-devices'); devicesView.hidden = true
  devicesView.append(devicePanel)
  // Account-directory registration and phone approvals are their own page as well;
  // phones sign in to the same account, so their pairing requests land here.
  const directoryView = element('div', 'dsh-mobile-control__view is-directory'); directoryView.hidden = true
  const directoryIntro = element('p', 'dsh-mobile-control__intro'); directoryIntro.textContent = t('directoryIntro')
  const directoryStatusCard = element('section', 'dsh-mobile-control__directory-status'); directoryStatusCard.setAttribute('aria-live', 'polite')
  const directoryPhase = element('strong', 'dsh-mobile-control__directory-phase'); directoryPhase.textContent = t('directoryPhaseUnknown')
  const directoryHint = element('span', 'dsh-mobile-control__directory-hint'); directoryHint.hidden = true; directoryHint.textContent = t('directoryRequireApproval')
  const directoryReason = element('span', 'dsh-mobile-control__directory-reason'); directoryReason.hidden = true
  const directoryFields = element('dl', 'dsh-mobile-control__directory-fields')
  const directoryField = (labelKey: string): HTMLElement => {
    const label = element('dt'); label.textContent = t(labelKey)
    const value = element('dd'); value.textContent = '—'
    directoryFields.append(label, value)
    return value
  }
  const directoryNameValue = directoryField('directoryDeviceName')
  const directorySubdomainValue = directoryField('directorySubdomain')
  const directoryPublicValue = directoryField('directoryPublicUrl')
  const directoryRelayValue = directoryField('directoryRelay')
  const directoryOriginsValue = directoryField('directoryOrigins')
  const directoryFingerprintValue = directoryField('directoryFingerprint')
  const directoryHeartbeatValue = directoryField('directoryLastHeartbeat')
  directoryStatusCard.append(directoryPhase, directoryHint, directoryReason, directoryFields)
  const directoryFeedback = element('p', 'dsh-mobile-control__diagnostic-feedback'); directoryFeedback.hidden = true; directoryFeedback.setAttribute('role', 'status'); directoryFeedback.setAttribute('aria-live', 'polite')
  const directoryRenameRow = element('div', 'dsh-mobile-control__directory-rename')
  const directoryRenameInput = element('input', 'dsh-mobile-control__directory-rename-input'); directoryRenameInput.type = 'text'; directoryRenameInput.maxLength = 64; directoryRenameInput.placeholder = t('directoryRenamePlaceholder'); directoryRenameInput.setAttribute('aria-label', t('directoryRenameTitle'))
  const directoryRename = element('button', 'dsh-mobile-control__secondary'); directoryRename.type = 'button'; directoryRename.textContent = t('directoryRenameAction')
  directoryRenameRow.append(directoryRenameInput, directoryRename)
  const directoryActions = element('div', 'dsh-mobile-control__manage-row')
  const directoryRefreshButton = element('button', 'dsh-mobile-control__manage'); directoryRefreshButton.type = 'button'; directoryRefreshButton.textContent = t('directoryRefresh')
  const directoryReAddButton = element('button', 'dsh-mobile-control__manage'); directoryReAddButton.type = 'button'; directoryReAddButton.textContent = t('directoryReAdd'); directoryReAddButton.hidden = true
  const directoryLeaveButton = element('button', 'dsh-mobile-control__manage is-danger'); directoryLeaveButton.type = 'button'; directoryLeaveButton.textContent = t('directoryLeave'); directoryLeaveButton.hidden = true
  directoryActions.append(directoryRefreshButton, directoryReAddButton, directoryLeaveButton)
  const directoryApprovalsTitle = element('h3', 'dsh-mobile-control__section-title'); directoryApprovalsTitle.textContent = t('directoryApprovalsTitle')
  const directoryApprovalsList = element('div', 'dsh-mobile-control__devices')
  directoryView.append(directoryIntro, directoryStatusCard, directoryFeedback, directoryRenameRow, directoryActions, directoryApprovalsTitle, directoryApprovalsList)
  const diagnosticsIntro = element('p', 'dsh-mobile-control__intro'); diagnosticsIntro.textContent = t('diagnosticsIntro')
  const diagnosticsSummary = element('section', 'dsh-mobile-control__diagnostic-summary is-idle'); diagnosticsSummary.setAttribute('aria-live', 'polite')
  const diagnosticsSummaryMain = element('div', 'dsh-mobile-control__diagnostic-summary-main')
  const diagnosticsSummaryIcon = element('span', 'dsh-mobile-control__diagnostic-summary-icon'); diagnosticsSummaryIcon.setAttribute('aria-hidden', 'true')
  const diagnosticsSummaryBody = element('div', 'dsh-mobile-control__diagnostic-summary-body')
  const diagnosticsSummaryTitle = element('strong'); diagnosticsSummaryTitle.textContent = t('diagnosticsNotRun')
  const diagnosticsSummaryText = element('span'); diagnosticsSummaryText.textContent = t('diagnosticsStartHint')
  const diagnosticsSummaryMeta = element('span', 'dsh-mobile-control__diagnostic-summary-meta'); diagnosticsSummaryMeta.textContent = t('diagnosticsIdleMeta')
  diagnosticsSummaryBody.append(diagnosticsSummaryTitle, diagnosticsSummaryText)
  diagnosticsSummaryMain.append(diagnosticsSummaryIcon, diagnosticsSummaryBody)
  diagnosticsSummary.append(diagnosticsSummaryMain, diagnosticsSummaryMeta)
  const diagnosticsToolbar = element('div', 'dsh-mobile-control__diagnostic-toolbar')
  const diagnosticsRun = element('button', 'dsh-mobile-control__primary dsh-mobile-control__diagnostic-run'); diagnosticsRun.type = 'button'; diagnosticsRun.textContent = t('diagnosticsStart')
  const diagnosticsCopy = element('button', 'dsh-mobile-control__secondary dsh-mobile-control__diagnostic-copy'); diagnosticsCopy.type = 'button'; diagnosticsCopy.textContent = t('diagnosticsCopy'); diagnosticsCopy.disabled = true; diagnosticsCopy.hidden = true
  diagnosticsToolbar.append(diagnosticsRun, diagnosticsCopy)
  const diagnosticsFeedback = element('p', 'dsh-mobile-control__diagnostic-feedback'); diagnosticsFeedback.hidden = true; diagnosticsFeedback.setAttribute('role', 'status'); diagnosticsFeedback.setAttribute('aria-live', 'polite')
  const diagnosticsChecks = element('div', 'dsh-mobile-control__diagnostic-checks'); diagnosticsChecks.hidden = true
  const diagnosticsDetails = element('details', 'dsh-mobile-control__details dsh-mobile-control__diagnostic-details'); diagnosticsDetails.hidden = true
  const diagnosticsDetailsSummary = element('summary'); diagnosticsDetailsSummary.textContent = t('diagnosticsAdvanced')
  const diagnosticsReport = element('pre', 'dsh-mobile-control__diagnostic-report')
  diagnosticsDetails.append(diagnosticsDetailsSummary, diagnosticsReport)
  // Account connection is the primary path; the QR code and link remain a
  // fallback for signed-out or temporary phones, so they stay collapsed.
  const pairingAdvanced = element('details', 'dsh-mobile-control__details')
  const pairingAdvancedSummary = element('summary'); pairingAdvancedSummary.textContent = t('pairingAdvanced')
  const pairingAdvancedHint = element('p', 'dsh-mobile-control__component-note'); pairingAdvancedHint.textContent = t('pairingAdvancedHint')
  pairingAdvanced.append(pairingAdvancedSummary, pairingAdvancedHint, qrBox, lanPairingValidity, pair, linkPair, loopbackPair)
  header.append(title, headerActions); actions.append(toggle)
  lanView.append(lanSetup, lanChange, access, status, actions, pairingAdvanced, trustedNetworks, loopbackTunnel)
  diagnosticsView.append(diagnosticsIntro, diagnosticsSummary, diagnosticsToolbar, diagnosticsFeedback, diagnosticsChecks, wsPathsSection, diagnosticsDetails)
  panel.append(header, releaseNotice, updateCard, appDownloads, lanView, diagnosticsView, devicesView, directoryView); root.append(panel); document.body.append(root)
  // Pairing requests are only listed inside this panel, so a request that arrives
  // while it is closed gets its own page-level prompt (plan §11.x 审批弹窗).
  const approvalPrompt = element('div', 'dsh-mobile-control__approval-prompt')
  approvalPrompt.hidden = true
  approvalPrompt.setAttribute('role', 'alertdialog')
  approvalPrompt.setAttribute('aria-live', 'assertive')
  const approvalPromptTitle = element('p', 'dsh-mobile-control__approval-prompt-title'); approvalPromptTitle.textContent = t('directoryApprovalsTitle')
  const approvalPromptMeta = element('p', 'dsh-mobile-control__approval-prompt-meta')
  const approvalPromptAllow = element('button', 'dsh-mobile-control__primary'); approvalPromptAllow.type = 'button'; approvalPromptAllow.textContent = t('directoryAllow')
  const approvalPromptDeny = element('button', 'dsh-mobile-control__device-revoke'); approvalPromptDeny.type = 'button'; approvalPromptDeny.textContent = t('directoryDeny')
  approvalPrompt.append(approvalPromptTitle, approvalPromptMeta, approvalPromptAllow, approvalPromptDeny)
  root.append(approvalPrompt)
  let running = false
  let origin = ''
  let lanConfigured = true
  let lanRestartRequired = false
  let lanSetupLoaded = false
  let lanChangeLoaded = false
  let lanChangeBusy = false
  let lanChangeRequest: Promise<void> | undefined
  let diagnosticsBusy = false
  let copiedDiagnosticReport = ''
  let pluginUpdateAvailable = false
  let pluginLatestVersion = ''
  let pluginReleaseNotes = ''
  let updateInFlight = false
  const renderRelease = (data: Record<string, unknown>): void => {
    const release = clientReleaseInfo(data)
    pluginUpdateAvailable = release.updateAvailable
    pluginLatestVersion = release.latestVersion ?? ''
    pluginReleaseNotes = release.releaseNotes ?? ''
    updatePlugin.hidden = !pluginUpdateAvailable || !diagnosticsView.hidden || !updateCard.hidden
    updatePlugin.textContent = t('updatePlugin')
    if (pluginLatestVersion !== '') updatePlugin.setAttribute('aria-label', t('updatePluginAria', { version: pluginLatestVersion }))
    if (release.androidVersion !== undefined) {
      const version = release.androidVersion
      const compatSize = release.androidCompatBytes === undefined ? undefined : (release.androidCompatBytes / 1048576).toFixed(1)
      appDownload.textContent = compatSize === undefined ? t('downloadAndroidVersion', { version }) : t('downloadAndroidVersionSize', { version, size: compatSize })
      appDownload.setAttribute('aria-label', t('downloadAndroidVersionAria', { version }))
    }
    appDownload.href = release.androidDownloadUrl
  }
  const selectView = (view: 'lan' | 'diagnostics' | 'devices' | 'directory'): void => {
    const subpage = view !== 'lan'
    lanView.hidden = view !== 'lan'
    diagnosticsView.hidden = view !== 'diagnostics'
    devicesView.hidden = view !== 'devices'
    directoryView.hidden = view !== 'directory'
    diagnosticsEntry.setAttribute('aria-pressed', String(view === 'diagnostics'))
    diagnosticsEntry.textContent = view === 'diagnostics' ? t('back') : t('diagnostics')
    diagnosticsEntry.setAttribute('aria-label', view === 'diagnostics' ? t('backToMobile') : t('openDiagnostics'))
    devicesEntry.setAttribute('aria-pressed', String(view === 'devices'))
    devicesEntry.textContent = view === 'devices' ? t('back') : t('device')
    devicesEntry.setAttribute('aria-label', view === 'devices' ? t('backToMobile') : t('connectedDevices'))
    phoneEntry.setAttribute('aria-pressed', String(view === 'directory'))
    phoneEntry.textContent = view === 'directory' ? t('back') : t('phoneLinkEntry')
    phoneEntry.setAttribute('aria-label', view === 'directory' ? t('backToMobile') : t('openPhoneLink'))
    if (view === 'diagnostics') {
      wsPathsSeenAttempts = wsBlockedTotal(wsPathsBlocked)
      renderWsDot()
      if (!wsPathsLoaded) loadWsPaths()
    }
    if (view === 'directory') loadDirectory()
    updatePlugin.hidden = subpage || !pluginUpdateAvailable
    appDownloads.hidden = subpage
    title.textContent = view === 'devices' ? t('connectedDevices') : view === 'directory' ? t('phoneLinkTitle') : view === 'diagnostics' ? t('connectionDiagnostics') : t('lanAccess')
  }
  selectView('lan')
  let returnFocus: HTMLElement | undefined
  const setOpen = (open: boolean): void => {
    const changed = panel.hidden === open
    if (open && changed && document.activeElement instanceof HTMLElement) returnFocus = document.activeElement
    panel.hidden = !open
    if (open) { panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); approvalPrompt.hidden = true }
    else { panel.removeAttribute('role'); panel.removeAttribute('aria-modal') }
    if (open && changed) void controlRequestJson('/api/mobile-access/release').then(renderRelease, () => {})
    if (changed) {
      if (open) close.focus()
      else if (returnFocus?.isConnected) returnFocus.focus()
    }
    for (const trigger of document.querySelectorAll('.dsh-mobile-control__trigger')) trigger.setAttribute('aria-expanded', String(open))
  }
  panel.addEventListener('keydown', event => {
    if (event.defaultPrevented) return
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); return }
    if (event.key !== 'Tab') return
    const controls = [...panel.querySelectorAll<HTMLElement>('button,a[href],input,select,textarea,[tabindex]')]
      .filter(node => node.tabIndex >= 0 && !node.matches(':disabled') && node.getClientRects().length > 0)
    const first = controls[0], last = controls.at(-1)
    if (event.shiftKey && document.activeElement === first && last !== undefined) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && document.activeElement === last && first !== undefined) { event.preventDefault(); first.focus() }
  })
  const renderLanPairingExpiry = (): void => {
    if (!running || activeLanPairExpiresAt === 0) return
    lanPairingValidity.hidden = false
    if (Date.now() >= activeLanPairExpiresAt) {
      activeLanPairUrl = ''
      activeLanLoopbackPairUrl = ''
      loopbackPair.hidden = true
      showQr('')
      qrBox.textContent = t('pairingExpired')
      lanPairingValidity.textContent = t('pairingExpired')
    } else lanPairingValidity.textContent = t('pairingExpires', { time: formatTime(activeLanPairExpiresAt) })
  }
  const render = (data: Record<string, unknown>): void => {
    const previousOrigin = origin
    lanConfigured = data.configured !== false
    lanRestartRequired = data.restartRequired === true
    running = data.running === true
    origin = running && typeof data.origin === 'string' ? data.origin : ''
    lanSetup.hidden = lanConfigured && !lanRestartRequired
    lanChange.hidden = !lanConfigured || lanRestartRequired || data.rebindSupported !== true
    if (!lanChange.hidden && !lanChangeLoaded) loadLanChange()
    lanSetupForm.hidden = lanRestartRequired
    lanSetupIntro.hidden = lanRestartRequired
    status.hidden = !lanConfigured || lanRestartRequired
    if (!lanConfigured && !lanSetupLoaded) loadLanSetup()
    if (lanRestartRequired) {
      const pendingOrigin = typeof data.pendingOrigin === 'string' ? data.pendingOrigin : ''
      lanSetupStatus.textContent = t('lanSetupRestart', { origin: pendingOrigin })
    } else if (!lanConfigured && lanSetupStatus.textContent === '') {
      lanSetupStatus.textContent = t('lanSetupRequired')
    }
    access.hidden = origin === ''
    accessLink.href = origin
    accessLink.textContent = origin
    accessLink.title = origin
    status.classList.toggle('is-running', running)
    status.textContent = data.recoveryRequired === true ? t('lanChangeRecoveryRequired') : !lanConfigured ? t('lanSetupRequired') : lanRestartRequired ? t('lanSetupRestart', { origin: typeof data.pendingOrigin === 'string' ? data.pendingOrigin : '' }) : running ? t('lanOn') : t('lanOff')
    if (!running || previousOrigin !== origin) {
      lanPairingGeneration += 1
      activeLanPairUrl = ''
      activeLanLoopbackPairUrl = ''
      loopbackPair.hidden = true
      activeLanPairExpiresAt = 0
      lanPairingValidity.hidden = true
      showQr('')
    } else renderLanPairingExpiry()
    toggle.textContent = running ? t('disableLan') : t('enableLan')
    actions.hidden = !lanConfigured || lanRestartRequired
    manageRow.hidden = !lanConfigured || lanRestartRequired
    pair.disabled = !running || lanPairingBusy
    linkPair.disabled = !running || lanPairingBusy
    manageDevices.disabled = !running
  }
  const renderLanSetup = (data: Record<string, unknown>): void => {
    if (data.restartRequired === true || data.configured === true) {
      render(data)
      return
    }
    const networks = Array.isArray(data.networks) ? data.networks.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null) : []
    lanSetupSelect.replaceChildren()
    const hasRecommended = networks.some(network => network.recommended === true)
    if (!hasRecommended && networks.length > 1) {
      const placeholder = element('option'); placeholder.value = ''; placeholder.textContent = t('lanSetupChooseNetwork'); placeholder.disabled = true; placeholder.selected = true
      lanSetupSelect.append(placeholder)
    }
    for (const network of networks) {
      if (typeof network.address !== 'string' || typeof network.name !== 'string') continue
      const option = element('option'); option.value = network.address
      option.textContent = `${network.name} · ${network.address}${network.recommended === true ? ` · ${t('lanSetupRecommended')}` : ''}`
      option.selected = network.recommended === true || (!hasRecommended && networks.length === 1)
      lanSetupSelect.append(option)
    }
    const available = networks.some(network => typeof network.address === 'string' && typeof network.name === 'string')
    lanSetupConfigure.disabled = lanSetupSelect.value === ''
    lanSetupStatus.textContent = available ? t('lanSetupRequired') : t('lanSetupNoNetworks')
    lanSetupNote.hidden = data.windowsFirewall !== true
  }
  lanSetupSelect.addEventListener('change', () => { lanSetupConfigure.disabled = lanSetupSelect.value === '' })
  const loadLanSetup = (): void => {
    lanSetupLoaded = true
    lanSetupRefresh.disabled = true
    void controlRequestJson('/api/mobile-access/lan/setup').then(renderLanSetup, () => {
      lanSetupStatus.textContent = t('lanSetupFailed')
    }).finally(() => { lanSetupRefresh.disabled = false })
  }
  lanSetupRefresh.addEventListener('click', () => { loadLanSetup() })
  lanSetupConfigure.addEventListener('click', () => {
    if (lanSetupSelect.value === '') return
    lanSetupConfigure.disabled = true
    lanSetupRefresh.disabled = true
    lanSetupConfigure.textContent = t('lanSetupConfiguring')
    lanSetupStatus.textContent = t('lanSetupConfiguring')
    void controlRequestJson('/api/mobile-access/lan/setup', {
      method: 'POST',
      body: JSON.stringify({ confirm: true, address: lanSetupSelect.value, configureFirewall: true }),
    }, LONG_CONTROL_REQUEST_TIMEOUT_MS).then(renderLanSetup, () => {
      lanSetupStatus.textContent = t('lanSetupFailed')
    }).finally(() => {
      lanSetupConfigure.textContent = t('lanSetupConfigure')
      lanSetupRefresh.disabled = false
      lanSetupConfigure.disabled = lanRestartRequired || lanSetupSelect.options.length === 0
    })
  })
  const syncLanChange = (): void => {
    const waiting = lanChangeBusy || lanChangeRequest !== undefined
    lanChangeSelect.disabled = waiting
    lanChangeRefresh.disabled = waiting
    lanChangeConfirm.disabled = waiting || lanChangeSelect.options.length === 0
  }
  const renderLanChange = (data: Record<string, unknown>): void => {
    const networks = Array.isArray(data.networks)
      ? data.networks.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
      : []
    lanChangeSelect.replaceChildren()
    for (const network of networks) {
      const name = typeof network.name === 'string' ? network.name : ''
      const address = typeof network.address === 'string' ? network.address : ''
      if (name === '') continue
      const option = element('option')
      option.value = name
      option.textContent = `${name} · ${address}${network.current === true ? ` · ${t('lanChangeCurrent')}` : ''}`
      if (network.current === true) option.selected = true
      lanChangeSelect.append(option)
    }
    syncLanChange()
  }
  const loadLanChange = (): Promise<void> => {
    if (lanChangeRequest !== undefined) return lanChangeRequest
    lanChangeLoaded = true
    lanChangeRequest = Promise.all([
      controlRequestJson('/api/mobile-access/lan/networks'),
      controlRequestJson('/api/mobile-access/lan/control'),
    ]).then(([data, control]) => {
      if (!lifecycle.signal.aborted) { renderLanChange(data); render(control) }
    }, () => {
      if (!lifecycle.signal.aborted) lanChangeStatus.textContent = t('lanChangeRefreshFailed')
    }).finally(() => { lanChangeRequest = undefined; if (!lifecycle.signal.aborted) syncLanChange() })
    syncLanChange()
    return lanChangeRequest
  }
  lanChangeRefresh.addEventListener('click', () => { void loadLanChange() })
  lanChangeSelect.addEventListener('change', syncLanChange)
  lanChangeConfirm.addEventListener('click', () => {
    if (lanChangeSelect.value === '' || lanChangeBusy || lanChangeRequest !== undefined) return
    lanChangeBusy = true
    syncLanChange()
    lanChangeConfirm.textContent = t('lanChangeBusy')
    lanChangeStatus.textContent = t('lanChangeBusy')
    void controlRequestJson('/api/mobile-access/lan/rebind', {
      method: 'POST',
      body: JSON.stringify({ networkInterface: lanChangeSelect.value }),
    }, LONG_CONTROL_REQUEST_TIMEOUT_MS).then(async data => {
      if (lifecycle.signal.aborted) return
      lanChangeStatus.textContent = data.disconnected === true && data.ready === true ? t('lanChangeOkDisconnected') : t('lanChangeOk')
      try {
        const control = await controlRequestJson('/api/mobile-access/lan/control')
        if (lifecycle.signal.aborted) return
        render(control)
        await loadLanChange()
        if (!lifecycle.signal.aborted && data.ready === true) openPairing('key')
      } catch {
        if (!lifecycle.signal.aborted) lanChangeStatus.textContent = t('lanChangeRefreshFailed')
      }
    }, error => {
      if (lifecycle.signal.aborted) return
      const text = String(error)
      lanChangeStatus.textContent = text.includes('lan_rebind_unchanged') ? t('lanChangeUnchanged')
        : text.includes('lan_rebind_network_unavailable') ? t('lanChangeUnavailable')
        : text.includes('lan_rebind_unsupported') ? t('lanChangeUnsupported')
        : text.includes('lan_rebind_recovery_required') ? t('lanChangeRecoveryRequired')
        : t('lanChangeFailed')
    }).finally(() => {
      lanChangeBusy = false
      if (lifecycle.signal.aborted) return
      lanChangeConfirm.textContent = t('lanChangeConfirm')
      syncLanChange()
    })
  })
  const clearQrTarget = (target: HTMLDivElement): void => {
    if (typeof target.replaceChildren === 'function') {
      target.replaceChildren()
      return
    }
    // Fake DOM nodes in tests may lack replaceChildren; emulate it.
    try {
      while (target.firstChild) target.removeChild(target.firstChild)
    } catch { /* keep whatever the fake DOM supports */ }
  }
  const showQr = (svg: string): void => {
    clearQrTarget(qrBox)
    if (svg === '') {
      const placeholder = element('span', 'dsh-mobile-control__qr-placeholder')
      placeholder.textContent = t('qrPlaceholder')
      qrBox.hidden = false
      qrBox.append(placeholder)
      return
    }
    const image = element('img')
    image.alt = t('pairingQr')
    image.width = 176
    image.height = 176
    image.src = `data:image/svg+xml;base64,${btoa(svg)}`
    qrBox.hidden = false
    qrBox.append(image)
  }
  showQr('')
  const openPairing = (target: 'key' | 'link'): void => {
    if (lanPairingBusy || !running) return
    lanPairingBusy = true
    pair.disabled = true
    linkPair.disabled = true
    const pairingOrigin = origin
    const generation = lanPairingGeneration
    if (target === 'key' || activeLanPairExpiresAt <= Date.now()) {
      activeLanPairUrl = ''
      activeLanLoopbackPairUrl = ''
      loopbackPair.hidden = true
      activeLanPairExpiresAt = 0
      lanPairingValidity.hidden = true
      status.classList.remove('is-key')
      showQr('')
    }
    const operation = target === 'link' && activeLanPairUrl !== '' && activeLanPairExpiresAt > Date.now()
      ? Promise.resolve({ pairUrl: activeLanPairUrl, expiresAt: activeLanPairExpiresAt, loopbackPairUrl: activeLanLoopbackPairUrl })
      : controlRequestJson('/api/mobile-access/lan/pairing/open', { method: 'POST', body: '{}' })
    void operation.then(async data => {
      if (lifecycle.signal.aborted || !running || origin !== pairingOrigin || generation !== lanPairingGeneration) return
      const value = typeof data.pairUrl === 'string' ? data.pairUrl : ''
      if (value === '' || typeof data.expiresAt !== 'number' || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now()) {
        status.textContent = t('keyGenerationFailed')
        return
      }
      activeLanPairUrl = value
      activeLanLoopbackPairUrl = typeof data.loopbackPairUrl === 'string' ? data.loopbackPairUrl : ''
      loopbackPair.hidden = activeLanLoopbackPairUrl === ''
      activeLanPairExpiresAt = data.expiresAt
      lanPairingValidity.hidden = false
      lanPairingValidity.textContent = t('pairingExpires', { time: formatTime(data.expiresAt) })
      if ('qrSvg' in data) showQr(typeof data.qrSvg === 'string' ? data.qrSvg : '')
      // Generating the LAN pairing code only shows the QR; it no longer copies
      // the plaintext key to the clipboard. Copying stays explicit via the link.
      if (target === 'key') {
        pairingAdvanced.open = true
        status.classList.remove('is-key'); status.textContent = t('qrGenerated'); return
      }
      if (value === '') { status.textContent = t('keyGenerationFailed'); return }
      try {
        await navigator.clipboard.writeText(value)
        status.textContent = t('linkCopied')
      } catch {
        status.textContent = t('copySecret', { kind: t('pairingLink'), value })
        status.classList.add('is-key')
      }
    }, error => { status.textContent = t('requestFailed', { error: String(error) }) }).finally(() => {
      lanPairingBusy = false
      pair.disabled = !running
      linkPair.disabled = !running
    })
  }
  toggle.addEventListener('click', () => { toggle.disabled = true; void controlRequestJson('/api/mobile-access/lan/control', { method: 'POST', body: JSON.stringify({ running: !running }) }).then(render, error => { status.textContent = controlRouteMissing(error) ? t('pluginNotActive') : t('requestFailed', { error: String(error) }) }).finally(() => { toggle.disabled = false }) })
  const formatTime = (ms: unknown): string => typeof ms === 'number' ? new Date(ms).toLocaleString(localeTag) : ''
  const renderDevices = (data: Record<string, unknown>): void => {
    const devices = Array.isArray(data.devices) ? data.devices as Record<string, unknown>[] : []
    devicePanel.replaceChildren()
    if (devices.length === 0) {
      const empty = element('p', 'dsh-mobile-control__device-empty'); empty.textContent = t('noDevices')
      devicePanel.append(empty)
      return
    }
    // The directory issues one credential per reachable origin, so one phone can
    // arrive as several rows; show each phone once.
    const labels = new Set<string>()
    for (const device of devices) {
      labels.add(typeof device.label === 'string' ? device.label : t('device'))
    }
    for (const label of labels) {
      const row = element('div', 'dsh-mobile-control__device')
      const labelNode = element('span', 'dsh-mobile-control__device-label'); labelNode.textContent = label
      row.append(labelNode)
      devicePanel.append(row)
    }
  }
  const loadDevices = (): void => {
    void controlRequestJson('/api/mobile-access/lan/devices').then(renderDevices, error => {
      status.textContent = t('requestFailed', { error: String(error) })
      devicePanel.replaceChildren()
      const note = element('p', 'dsh-mobile-control__device-empty'); note.textContent = t('noDevices')
      devicePanel.append(note)
    })
  }
  manageDevices.addEventListener('click', () => {
    selectView('devices')
    loadDevices()
  })
  let directoryRenameBusy = false
  const setDirectoryFeedback = (text: string, isError = false): void => {
    directoryFeedback.textContent = text
    directoryFeedback.hidden = false
    directoryFeedback.classList.toggle('is-error', isError)
  }
  const renderDirectoryApprovals = (entries: readonly DirectoryApprovalEntry[]): void => {
    directoryApprovalsList.replaceChildren()
    if (entries.length === 0) {
      const empty = element('p', 'dsh-mobile-control__device-empty'); empty.textContent = t('directoryApprovalsEmpty')
      directoryApprovalsList.append(empty)
      return
    }
    for (const entry of entries) {
      const row = element('div', 'dsh-mobile-control__device is-approval')
      const label = element('span', 'dsh-mobile-control__device-label'); label.textContent = entry.phoneName === '' ? entry.phoneDeviceId : entry.phoneName
      const meta = element('span', 'dsh-mobile-control__device-meta'); meta.textContent = t('directoryApprovalMeta', { created: formatTime(entry.createdAt), expires: formatTime(entry.expiresAt) })
      const allow = element('button', 'dsh-mobile-control__primary'); allow.type = 'button'; allow.textContent = t('directoryAllow')
      const deny = element('button', 'dsh-mobile-control__device-revoke'); deny.type = 'button'; deny.textContent = t('directoryDeny')
      const decide = (value: boolean): void => {
        allow.disabled = true; deny.disabled = true
        void controlRequestJson(`/api/mobile-access/directory/approvals/${encodeURIComponent(entry.id)}`, { method: 'POST', body: JSON.stringify({ allow: value }) })
          .then(result => {
            if (result.result === 'failed') setDirectoryFeedback(t('directoryApprovalFailed'), true)
            else setDirectoryFeedback(value ? t('directoryAllowed') : t('directoryDenied'))
            loadDirectory()
          }, error => {
            setDirectoryFeedback(error instanceof Error && error.message === 'not_found' ? t('directoryApprovalGone') : t('requestFailed', { error: String(error) }), true)
            loadDirectory()
          })
      }
      allow.addEventListener('click', () => { decide(true) })
      deny.addEventListener('click', () => { decide(false) })
      row.append(label, meta, allow, deny)
      directoryApprovalsList.append(row)
    }
  }
  const renderDirectory = (page: DirectoryStatusPage): void => {
    directoryPhase.textContent = t(directoryPhaseMessageKey(page.phase), { time: formatTime(page.retryAt) })
    directoryHint.hidden = !page.requireApproval
    directoryReason.hidden = page.reason === null
    directoryReason.textContent = page.reason === null ? '' : t('directoryReason', { reason: page.reason })
    directoryNameValue.textContent = page.deviceName === '' ? '—' : page.deviceName
    directorySubdomainValue.textContent = page.subdomain === '' ? '—' : page.subdomain
    directoryPublicValue.textContent = page.publicUrl === '' ? '—' : page.publicUrl
    directoryRelayValue.textContent = page.relayConnected ? t('directoryRelayConnected') : t('directoryRelayDisconnected')
    directoryOriginsValue.textContent = page.origins.length === 0 ? '—' : page.origins.map(origin => origin.url).join(', ')
    directoryFingerprintValue.textContent = page.tlsFingerprint === '' ? '—' : page.tlsFingerprint
    directoryHeartbeatValue.textContent = page.lastHeartbeatAt === null ? '—' : formatTime(page.lastHeartbeatAt)
    if (page.deviceName !== '' && directoryRenameInput.value === '') directoryRenameInput.placeholder = page.deviceName
    directoryReAddButton.hidden = page.phase !== 'removed'
    directoryLeaveButton.hidden = page.phase === 'disabled' || page.phase === 'removed' || page.deviceId === ''
    renderDirectoryApprovals(page.approvals)
  }
  const loadDirectory = (): void => {
    void controlRequestJson('/api/mobile-access/directory/status').then(data => {
      renderDirectory(parseDirectoryStatus(data))
    }, error => {
      const message = error instanceof Error ? error.message : String(error)
      directoryPhase.textContent = message === 'directory_unavailable' ? t('directoryUnavailable') : t('requestFailed', { error: message })
      directoryHint.hidden = true
      directoryReason.hidden = true
      directoryReAddButton.hidden = true
      directoryLeaveButton.hidden = true
      directoryApprovalsList.replaceChildren()
    })
  }
  directoryRefreshButton.addEventListener('click', () => { loadDirectory() })
  /** Pending approvals outside the open panel; the oldest request wins the prompt. */
  const hideApprovalPrompt = (): void => {
    approvalPrompt.hidden = true
  }
  const decideApprovalPrompt = (id: string, allow: boolean): void => {
    approvalPromptAllow.disabled = true; approvalPromptDeny.disabled = true
    const settle = (): void => {
      approvalPromptAllow.disabled = false; approvalPromptDeny.disabled = false
      hideApprovalPrompt()
      if (!panel.hidden && !directoryView.hidden) loadDirectory()
    }
    void controlRequestJson(`/api/mobile-access/directory/approvals/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ allow }) })
      .then(settle, settle)
  }
  const renderApprovalPrompt = (entries: readonly DirectoryApprovalEntry[]): void => {
    if (!panel.hidden || entries.length === 0) { hideApprovalPrompt(); return }
    const entry = entries[0]
    if (entry === undefined) { hideApprovalPrompt(); return }
    approvalPromptAllow.onclick = () => { decideApprovalPrompt(entry.id, true) }
    approvalPromptDeny.onclick = () => { decideApprovalPrompt(entry.id, false) }
    const name = entry.phoneName === '' ? entry.phoneDeviceId : entry.phoneName
    approvalPromptMeta.textContent = `${name} · ${t('directoryApprovalMeta', { created: formatTime(entry.createdAt), expires: formatTime(entry.expiresAt) })}`
    approvalPrompt.hidden = false
  }
  const loadApprovalPrompt = (): void => {
    if (!panel.hidden) { hideApprovalPrompt(); return }
    void controlRequestJson('/api/mobile-access/directory/status').then(data => {
      renderApprovalPrompt(parseDirectoryStatus(data).approvals)
    }, () => { hideApprovalPrompt() })
  }
  // This panel is mounted on the body, outside the shell seat the login gate
  // covers, so it must close itself when the account leaves the signed-in state.
  const accountLifetime = new AbortController()
  const closeOnSignOut = (stream: AsyncIterable<unknown>): void => {
    void (async () => {
      try {
        for await (const view of stream) {
          const status = view !== null && typeof view === 'object' ? (view as { status?: unknown }).status : undefined
          if (status === 'signed-in') continue
          setOpen(false)
          hideApprovalPrompt()
        }
      } catch { /* a lost account stream is not evidence of sign-out */ }
    })()
  }
  const accountWatch = ctx.inject?.(['remote', 'remote.mioAccount'], ({ remote }) => {
    const account = remote.mioAccount
    if (account?.watch === undefined) return undefined
    closeOnSignOut(account.watch(accountLifetime.signal))
    if (account.watchExpiry !== undefined) closeOnSignOut(account.watchExpiry(accountLifetime.signal))
    return () => { accountLifetime.abort() }
  })
  const submitDirectoryRename = (): void => {
    if (directoryRenameBusy) return
    const name = directoryRenameInput.value.trim()
    if (name === '' || name.length > 64 || /[\u0000-\u001f\u007f]/u.test(name)) {
      setDirectoryFeedback(t('directoryRenameInvalid'), true)
      return
    }
    directoryRenameBusy = true; directoryRename.disabled = true
    void controlRequestJson('/api/mobile-access/directory/rename', { method: 'POST', body: JSON.stringify({ name }) })
      .then(() => {
        directoryRenameInput.value = ''
        setDirectoryFeedback(t('directoryRenameDone'))
        loadDirectory()
      }, error => { setDirectoryFeedback(t('requestFailed', { error: String(error) }), true) })
      .finally(() => { directoryRenameBusy = false; directoryRename.disabled = false })
  }
  directoryRename.addEventListener('click', submitDirectoryRename)
  directoryRenameInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    submitDirectoryRename()
  })
  directoryReAddButton.addEventListener('click', () => {
    if (!window.confirm(t('directoryReAddConfirm'))) return
    void controlRequestJson('/api/mobile-access/directory/re-add', { method: 'POST', body: '{}' })
      .then(() => { setDirectoryFeedback(t('directoryReAdded')); loadDirectory() }, error => { setDirectoryFeedback(t('requestFailed', { error: String(error) }), true) })
  })
  directoryLeaveButton.addEventListener('click', () => {
    if (!window.confirm(t('directoryLeaveConfirm'))) return
    void controlRequestJson('/api/mobile-access/directory/leave-account', { method: 'POST', body: JSON.stringify({ confirm: true }) })
      .then(() => { setDirectoryFeedback(t('directoryLeft')); loadDirectory() }, error => { setDirectoryFeedback(t('requestFailed', { error: String(error) }), true) })
  })
  const renderDiagnostics = (data: Record<string, unknown>): void => {
    const scopeCopy = DIAGNOSTIC_SCOPE_MESSAGES[locale]
    const scopeOf = (entry: Record<string, unknown>): string => entry.scope === 'configuration' || entry.id === 'versions' ? scopeCopy.configuration : entry.scope === 'phone' || entry.id === 'phone-network' ? scopeCopy.phone : scopeCopy.computer
    const entries = [...diagnosticEntriesForRender(data)]
    const overall = diagnosticOverallForChecks(data.overall, entries.map(entry => entry.status))
    diagnosticsSummary.className = `dsh-mobile-control__diagnostic-summary is-${overall}`
    diagnosticsSummaryTitle.textContent = `${scopeCopy.computer} · ${overall === 'ok' ? t('diagnosticsComplete') : overall === 'attention' ? t('diagnosticsAttention') : t('diagnosticsProblem')}`
    diagnosticsSummaryText.textContent = scopeCopy.coverage
    diagnosticsChecks.replaceChildren()
    const statusLabels: Record<string, string> = { ok: t('diagnosticStatusOk'), warning: t('diagnosticStatusWarning'), error: t('diagnosticStatusError'), info: t('diagnosticStatusInfo') }
    const diagnosticLabelKeys: Record<string, string> = {
      versions: 'diagnosticLabelVersions', network: 'diagnosticLabelNetwork', lan: 'diagnosticLabelLan',
      firewall: 'diagnosticLabelFirewall', 'phone-network': 'diagnosticLabelPhone',
    }
    const statusOf = (entry: Record<string, unknown>): 'ok' | 'warning' | 'error' | 'info' => normalizeDiagnosticStatus(entry.status)
    const localizedEntryCopy = (entry: Record<string, unknown>): { readonly detail: string; readonly action: string } =>
      localizedDiagnosticEntryCopy(entry, locale, data.versions)
    const appendGroup = (label: string, groupEntries: Record<string, unknown>[]): void => {
      if (groupEntries.length === 0) return
      const group = element('section', 'dsh-mobile-control__diagnostic-group')
      const groupHeader = element('header', 'dsh-mobile-control__diagnostic-group-header')
      const groupTitle = element('h3'); groupTitle.textContent = label
      const groupCount = element('span'); groupCount.textContent = t('diagnosticItems', { count: groupEntries.length })
      const list = element('div', 'dsh-mobile-control__diagnostic-list'); list.setAttribute('role', 'list')
      groupHeader.append(groupTitle, groupCount)
      for (const entry of groupEntries) {
        const state = statusOf(entry)
        const row = element('section', `dsh-mobile-control__diagnostic-check is-${state}`); row.setAttribute('role', 'listitem')
        const marker = element('span', 'dsh-mobile-control__diagnostic-marker'); marker.setAttribute('aria-hidden', 'true')
        const rowBody = element('div', 'dsh-mobile-control__diagnostic-check-body')
        const rowHeader = element('div', 'dsh-mobile-control__diagnostic-check-header')
        const labelKey = typeof entry.id === 'string' ? diagnosticLabelKeys[entry.id] : undefined
        const rowTitle = element('strong'); rowTitle.textContent = locale !== 'zh' && labelKey !== undefined ? t(labelKey) : typeof entry.label === 'string' ? entry.label : t('diagnosticCheck')
        const badge = element('span', 'dsh-mobile-control__diagnostic-badge'); badge.textContent = statusLabels[state]!
        const localizedCopy = localizedEntryCopy(entry)
        const detail = element('p'); detail.textContent = localizedCopy.detail
        if (entry.id === 'versions') rowTitle.textContent = scopeCopy.versions
        else if (entry.id === 'plugin-inspection') rowTitle.textContent = scopeCopy.scripts
        const scope = element('small', 'dsh-mobile-control__diagnostic-scope'); scope.textContent = scopeOf(entry)
        rowHeader.append(rowTitle, badge); rowBody.append(rowHeader, scope, detail)
        if (localizedCopy.action !== '') {
          const action = element('p', 'dsh-mobile-control__diagnostic-action')
          const actionLabel = element('span'); actionLabel.textContent = t('diagnosticAction')
          action.append(actionLabel, document.createTextNode(localizedCopy.action)); rowBody.append(action)
        }
        row.append(marker, rowBody); list.append(row)
      }
      group.append(groupHeader, list); diagnosticsChecks.append(group)
    }
    const issues = entries.filter(entry => statusOf(entry) === 'error' || statusOf(entry) === 'warning')
    const otherChecks = entries.filter(entry => statusOf(entry) !== 'error' && statusOf(entry) !== 'warning')
    appendGroup(t('diagnosticNeedsAction'), issues)
    appendGroup(issues.length === 0 ? t('diagnosticDetails') : t('diagnosticOther'), otherChecks)
    diagnosticsSummaryMeta.textContent = issues.length === 0
      ? t('diagnosticNoBlockers', { count: entries.length })
      : t('diagnosticNeedsCount', { count: entries.length, issues: issues.length })
    diagnosticsChecks.hidden = entries.length === 0
    const reportCopy = LOCALIZED_DIAGNOSTIC_COPY[locale]
    const generatedAt = typeof data.generatedAt === 'number' ? new Date(data.generatedAt).toLocaleString(localeTag) : new Date().toLocaleString(localeTag)
    const lines = entries.map(entry => {
      const state = statusOf(entry)
      const labelKey = typeof entry.id === 'string' ? diagnosticLabelKeys[entry.id] : undefined
      const label = labelKey === undefined && typeof entry.label === 'string' ? entry.label : labelKey === undefined ? t('diagnosticCheck') : t(labelKey)
      const localizedCopy = localizedEntryCopy(entry)
      const scopedLabel = entry.id === 'versions' ? scopeCopy.versions : entry.id === 'plugin-inspection' ? scopeCopy.scripts : label
      return `[${statusLabels[state]!}][${scopeOf(entry)}] ${scopedLabel}: ${localizedCopy.detail}${localizedCopy.action === '' ? '' : ` ${localizedCopy.action}`}`
    })
    copiedDiagnosticReport = [reportCopy.reportTitle, `${reportCopy.generated}: ${generatedAt}`, scopeCopy.coverage, ...lines].join('\n')
    diagnosticsReport.textContent = copiedDiagnosticReport
    diagnosticsDetails.hidden = copiedDiagnosticReport === ''
    diagnosticsCopy.disabled = copiedDiagnosticReport === ''
    diagnosticsCopy.hidden = copiedDiagnosticReport === ''
    diagnosticsToolbar.classList.toggle('has-report', copiedDiagnosticReport !== '')
  }
  const showDiagnosticsFailure = (error: unknown): void => {
    diagnosticsSummary.className = 'dsh-mobile-control__diagnostic-summary is-error'
    diagnosticsSummaryTitle.textContent = t('diagnosticsIncomplete')
    diagnosticsSummaryText.textContent = t('diagnosticsReadFailed', { error: String(error) })
    diagnosticsSummaryMeta.textContent = t('diagnosticsUnavailable')
    diagnosticsChecks.replaceChildren()
    diagnosticsChecks.hidden = true
    copiedDiagnosticReport = ''
    diagnosticsReport.textContent = ''
    diagnosticsDetails.hidden = true
    diagnosticsCopy.disabled = true
    diagnosticsCopy.hidden = true
    diagnosticsToolbar.classList.remove('has-report')
  }
  const loadDiagnostics = (): void => {
    if (diagnosticsBusy) return
    diagnosticsBusy = true
    diagnosticsRun.disabled = true
    diagnosticsRun.setAttribute('aria-busy', 'true')
    diagnosticsRun.textContent = t('diagnosticsChecking')
    diagnosticsSummary.className = 'dsh-mobile-control__diagnostic-summary is-running'
    diagnosticsSummaryTitle.textContent = t('diagnosticsCheckingTitle')
    diagnosticsSummaryText.textContent = t('diagnosticsCheckingText')
    diagnosticsSummaryMeta.textContent = t('diagnosticsRunningMeta')
    diagnosticsFeedback.hidden = true
    diagnosticsChecks.classList.add('is-refreshing')
    diagnosticsChecks.setAttribute('aria-busy', 'true')
    void controlRequestJson('/api/mobile-access/diagnostics').then(
      data => { renderDiagnosticPayloadSafely(data, renderDiagnostics, showDiagnosticsFailure) },
      showDiagnosticsFailure,
    ).finally(() => {
      diagnosticsBusy = false
      diagnosticsRun.disabled = false
      diagnosticsRun.setAttribute('aria-busy', 'false')
      diagnosticsRun.textContent = t('diagnosticsRetry')
      diagnosticsChecks.classList.remove('is-refreshing')
      diagnosticsChecks.setAttribute('aria-busy', 'false')
    })
  }
  diagnosticsEntry.addEventListener('click', () => {
    if (!diagnosticsView.hidden) { selectView('lan'); return }
    selectView('diagnostics'); loadDiagnostics()
  })
  devicesEntry.addEventListener('click', () => {
    if (!devicesView.hidden) { selectView('lan'); return }
    selectView('devices'); loadDevices()
  })
  phoneEntry.addEventListener('click', () => {
    if (!directoryView.hidden) { selectView('lan'); return }
    selectView('directory')
  })
  diagnosticsRun.addEventListener('click', loadDiagnostics)
  const closeUpdateCard = (): void => {
    updateCard.hidden = true
    if (pluginUpdateAvailable && pluginLatestVersion !== '') updatePlugin.hidden = !diagnosticsView.hidden
  }
  const runPluginUpdate = (): void => {
    if (!pluginUpdateAvailable || pluginLatestVersion === '' || updateInFlight) return
    updateInFlight = true
    updateNow.disabled = true
    updateLater.disabled = true
    updateCardTitle.textContent = t('updatingPlugin')
    releaseNotice.hidden = true
    releaseNotice.classList.remove('is-error')
    void controlRequestJson('/api/mobile-access/release/update', { method: 'POST', body: '{}' }, LONG_CONTROL_REQUEST_TIMEOUT_MS).then(data => {
      const installedVersion = releaseVersion(data.installedVersion) ?? pluginLatestVersion
      pluginUpdateAvailable = false
      updateCard.hidden = true
      updatePlugin.hidden = true
      releaseNotice.textContent = t('pluginUpdatedRestart', { version: installedVersion })
      releaseNotice.hidden = false
    }, error => {
      updateCard.hidden = true
      updatePlugin.hidden = false
      releaseNotice.textContent = t('pluginUpdateFailed', { error: String(error) })
      releaseNotice.classList.add('is-error')
      releaseNotice.hidden = false
    }).finally(() => {
      updateInFlight = false
      updateNow.disabled = false
      updateLater.disabled = false
    })
  }
  updatePlugin.addEventListener('click', () => {
    if (!pluginUpdateAvailable || pluginLatestVersion === '' || updateInFlight) return
    updatePlugin.hidden = true
    updateCardTitle.textContent = t('updateTo', { version: pluginLatestVersion })
    updateCardNotes.textContent = pluginReleaseNotes === '' ? t('updateNotesEmpty') : pluginReleaseNotes
    updateCardNotes.hidden = pluginReleaseNotes === ''
    updateCard.hidden = false
  })
  updateNow.addEventListener('click', runPluginUpdate)
  updateLater.addEventListener('click', closeUpdateCard)
  diagnosticsCopy.addEventListener('click', () => {
    if (copiedDiagnosticReport === '') return
    void navigator.clipboard.writeText(copiedDiagnosticReport).then(() => {
      diagnosticsFeedback.textContent = t('diagnosticsCopied')
      diagnosticsFeedback.hidden = false
    }, () => {
      diagnosticsDetails.open = true
      diagnosticsFeedback.textContent = t('diagnosticsCopyManual')
      diagnosticsFeedback.hidden = false
    })
  })
  pair.addEventListener('click', () => { openPairing('key') })
  linkPair.addEventListener('click', () => { openPairing('link') })
  loopbackPair.addEventListener('click', () => {
    // The token is the same one the LAN link carries, so the button follows its expiry.
    const value = activeLanLoopbackPairUrl
    if (value === '' || activeLanPairExpiresAt <= Date.now()) { loopbackPair.hidden = true; return }
    void navigator.clipboard.writeText(value).then(() => {
      status.textContent = t('linkCopied')
    }, () => {
      status.textContent = t('copySecret', { kind: t('pairingLink'), value })
      status.classList.add('is-key')
    })
  })
  close.addEventListener('click', () => { setOpen(false) })
  const dismiss = (event: PointerEvent): void => {
    if (panel.hidden || !(event.target instanceof Node)) return
    if (!panel.contains(event.target) && !document.querySelector('.dsh-mobile-control__trigger')?.contains(event.target)) setOpen(false)
  }
  document.addEventListener('pointerdown', dismiss)
  void controlRequestJson('/api/mobile-access/release').then(renderRelease, () => {})
  // A reinstall briefly unregisters the admin routes; retry once before reporting
  // that the plugin needs a DSH restart and a page reload.
  const loadLanControl = (retryOnMissing: boolean): void => {
    void controlRequestJson('/api/mobile-access/lan/control').then(render, error => {
      if (lifecycle.signal.aborted) return
      if (retryOnMissing && controlRouteMissing(error)) {
        window.setTimeout(() => { if (!lifecycle.signal.aborted) loadLanControl(false) }, 2_500)
        return
      }
      status.textContent = controlRouteMissing(error) ? t('pluginNotActive') : t('requestFailed', { error: String(error) })
    })
  }
  loadLanControl(true)
  const lanPoll = window.setInterval(() => { if (!panel.hidden) renderLanPairingExpiry() }, 1_500)
  const directoryPoll = window.setInterval(() => { if (!panel.hidden && !directoryView.hidden) loadDirectory() }, 3_000)
  const approvalPoll = window.setInterval(loadApprovalPrompt, 5_000)
  const pollWsBlocked = (): void => {
    void controlRequestJson('/api/mobile-access/remote/websocket-paths/blocked').then(blocked => {
      const raw = Array.isArray(blocked.blocked) ? blocked.blocked : []
      wsPathsBlocked = raw.filter((entry): entry is { path: string; attempts: number } =>
        typeof entry === 'object' && entry !== null
        && typeof (entry as { path?: unknown }).path === 'string'
        && typeof (entry as { attempts?: unknown }).attempts === 'number')
      renderWsDot()
      if (!diagnosticsView.hidden) renderWsBlocked(wsPathsBlocked)
    }, () => { /* gateway unreachable; dot keeps its last state */ })
  }
  const wsBlockedPoll = window.setInterval(pollWsBlocked, 20_000)
  return { remove: () => { lifecycle.abort(); accountWatch?.dispose(); window.clearInterval(lanPoll); window.clearInterval(directoryPoll); window.clearInterval(approvalPoll); window.clearInterval(wsBlockedPoll); document.removeEventListener('pointerdown', dismiss); root.remove() }, toggle: () => { setOpen(panel.hidden !== false) }, isOpen: () => !panel.hidden }
}

function mobileRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const target = new URL(path, location.href)
  if (target.origin !== location.origin) throw new TypeError('mobile extension requests must stay on the DSH origin')
  const headers = new Headers(init.headers)
  const method = (init.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    const csrf = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith('dsh_ma_csrf='))?.slice(12)
    if (csrf !== undefined) headers.set('x-dsh-mobile-csrf', csrf)
  }
  return fetch(target, { ...init, headers, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
}

export interface CombinedClientSignal {
  readonly signal: AbortSignal
  readonly cleanup: () => void
}

/** Combine extension and caller abort lifetimes and expose deterministic listener cleanup. */
export function combineClientSignalLifetime(first: AbortSignal, second: AbortSignal): CombinedClientSignal {
  if (first.aborted || second.aborted) {
    const aborted = new AbortController()
    aborted.abort(first.aborted ? first.reason : second.reason)
    return { signal: aborted.signal, cleanup: () => undefined }
  }
  const controller = new AbortController()
  const cleanup = (): void => {
    first.removeEventListener('abort', abortFirst)
    second.removeEventListener('abort', abortSecond)
  }
  const abortFirst = (): void => { cleanup(); controller.abort(first.reason) }
  const abortSecond = (): void => { cleanup(); controller.abort(second.reason) }
  first.addEventListener('abort', abortFirst, { once: true })
  second.addEventListener('abort', abortSecond, { once: true })
  return { signal: controller.signal, cleanup }
}

/** Combine extension and caller abort lifetimes on WebViews without AbortSignal.any. */
export function combineClientSignals(first: AbortSignal, second: AbortSignal): AbortSignal {
  return combineClientSignalLifetime(first, second).signal
}

/** Keep a combined request lifetime until a streamed response is consumed or cancelled. */
export function bindClientResponseLifetime(response: Response, cleanup: () => void): Response {
  if (response.body === null) {
    cleanup()
    return response
  }
  const reader = response.body.getReader()
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    cleanup()
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read()
        if (result.done) {
          release()
          controller.close()
        } else controller.enqueue(result.value)
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason) } finally { release() }
    },
  })
  try {
    const retained = new Response(body, { headers: response.headers, status: response.status, statusText: response.statusText })
    Object.defineProperties(retained, {
      redirected: { configurable: true, value: response.redirected },
      type: { configurable: true, value: response.type },
      url: { configurable: true, value: response.url },
    })
    return retained
  } catch (error) {
    void reader.cancel(error)
    release()
    throw error
  }
}

/** Dispose an old UI when its replacement Host generation cannot be activated. */
export function failClosedExtensionGenerationReplacement(
  hasActive: boolean,
  activeGeneration: string | undefined,
  replacementGeneration: string | undefined,
  dispose: () => void,
): boolean {
  if (!hasActive || activeGeneration === replacementGeneration) return false
  dispose()
  return true
}

/** Resolve one SDK route and prove its normalized path remains in the current extension namespace. */
export function extensionRouteUrl(id: string, path: string, baseUrl: string): URL {
  const rawPathname = path.split(/[?#]/u, 1)[0] ?? ''
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(id) || !path.startsWith('/') || path.startsWith('//')
    || rawPathname.includes('\\') || rawPathname.includes('\0') || /%(?:2f|5c)/iu.test(rawPathname)) {
    throw new TypeError('extension routes must be relative')
  }
  const origin = new URL(baseUrl).origin
  const prefix = `/mobile-access/extensions/${id}/routes`
  let target: URL
  try { target = new URL(`${prefix}${path}`, origin) } catch { throw new TypeError('extension routes must be relative') }
  let decodedPathname: string
  try { decodedPathname = decodeURIComponent(target.pathname) } catch { throw new TypeError('extension routes must be relative') }
  if (target.origin !== origin || target.hash !== '' || decodedPathname.includes('\\')
    || decodedPathname !== prefix && !decodedPathname.startsWith(`${prefix}/`)) {
    throw new TypeError('extension routes must be relative')
  }
  const relative = decodedPathname.slice(prefix.length)
  if (relative.split('/').some(part => part === '.' || part === '..')) throw new TypeError('extension routes must be relative')
  return target
}

/** Resolve one generation-pinned static asset URL in the current extension namespace. */
export function extensionAssetUrl(id: string, generation: string | undefined, path: string, baseUrl: string): URL {
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(id) || generation !== undefined && !/^[a-f\d]{64}$/u.test(generation)) {
    throw new TypeError('extension asset path is invalid')
  }
  const normalized = path.replaceAll('\\', '/')
  if (normalized.length === 0 || normalized.startsWith('/') || normalized.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new TypeError('extension asset path is invalid')
  }
  const target = new URL(`/mobile-access/extensions/${id}/assets/${normalized.split('/').map(encodeURIComponent).join('/')}`, new URL(baseUrl).origin)
  if (generation !== undefined) target.searchParams.set('generation', generation)
  return target
}

/** Add the immutable Host generation selected for one activated mobile UI. */
export function extensionGenerationHeaders(generation: string | undefined, headers?: HeadersInit): Headers {
  const result = new Headers(headers)
  if (generation !== undefined) result.set('x-dsh-mobile-extension-generation', generation)
  return result
}

/** Build the JSON request used by a mobile extension to invoke a Host action. */
export function extensionActionRequestInit(generation: string | undefined, input: unknown, signal: AbortSignal): RequestInit {
  return {
    method: 'POST',
    headers: extensionGenerationHeaders(generation, { 'content-type': 'application/json' }),
    body: JSON.stringify(input ?? {}),
    signal,
  }
}

export function registerUniqueDisposable<T extends { readonly dispose: () => void }>(
  entries: Map<string, T>,
  claimedIds: Set<string>,
  id: string,
  mount: () => T,
): () => void {
  if (claimedIds.has(id)) throw new Error(`duplicate lifecycle id: ${id}`)
  claimedIds.add(id)
  let mounted: T
  try { mounted = mount() } catch (error) { claimedIds.delete(id); throw error }
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    mounted.dispose()
  }
  const entry = { ...mounted, dispose } as T
  entries.set(id, entry)
  return () => {
    if (entries.get(id) === entry) { entries.delete(id); claimedIds.delete(id) }
    dispose()
  }
}

/** Dispose resources omitted by a successfully fetched authoritative manifest. */
export function reconcileRemovedExtensions(currentIds: Iterable<string>, seen: ReadonlySet<string>, dispose: (id: string) => void): void {
  for (const id of new Set(currentIds)) if (!seen.has(id)) dispose(id)
}

/** Reconcile managed resources against one validated authoritative id set. */
export function publishAuthoritativeExtensionIds(
  authoritativeIds: Set<string>,
  seen: ReadonlySet<string>,
  managedIdSources: readonly Iterable<string>[],
  dispose: (id: string) => void,
): void {
  const current = new Set(authoritativeIds)
  for (const source of managedIdSources) for (const id of source) current.add(id)
  reconcileRemovedExtensions(current, seen, dispose)
  authoritativeIds.clear()
  for (const id of seen) authoritativeIds.add(id)
}

interface MobileExtensionManifestEntry {
  readonly id: string
  readonly generation?: string
  readonly scriptUrl?: string
  readonly styleUrl?: string
  readonly assetsUrl?: string
}
interface MobileExtensionManifest {
  readonly extensions: readonly MobileExtensionManifestEntry[]
  readonly legacy: { readonly scriptRevision: string; readonly styleRevision: string }
}

function validManifestResourceUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.includes('://')
    && !value.split('/').some(part => part === '..' || part === '.')
}

/** Validate the manifest before treating it as authoritative state. */
export function parseMobileExtensionManifest(payload: unknown): MobileExtensionManifest | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const candidate = payload as { protocol?: unknown; extensions?: unknown; legacy?: unknown }
  if (candidate.protocol !== 1 || !Array.isArray(candidate.extensions) || typeof candidate.legacy !== 'object' || candidate.legacy === null) return undefined
  const legacy = candidate.legacy as { scriptRevision?: unknown; styleRevision?: unknown }
  if (typeof legacy.scriptRevision !== 'string' || typeof legacy.styleRevision !== 'string') return undefined
  const ids = new Set<string>()
  const extensions: MobileExtensionManifestEntry[] = []
  for (const value of candidate.extensions) {
    if (typeof value !== 'object' || value === null) return undefined
    const entry = value as { id?: unknown; generation?: unknown; scriptUrl?: unknown; styleUrl?: unknown; assetsUrl?: unknown }
    if (typeof entry.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(entry.id) || ids.has(entry.id)) return undefined
    if (entry.generation !== undefined && (typeof entry.generation !== 'string' || !/^[a-f\d]{64}$/u.test(entry.generation))) return undefined
    if (entry.scriptUrl !== undefined && !validManifestResourceUrl(entry.scriptUrl)) return undefined
    if (entry.styleUrl !== undefined && !validManifestResourceUrl(entry.styleUrl)) return undefined
    if (entry.assetsUrl !== undefined && !validManifestResourceUrl(entry.assetsUrl)) return undefined
    ids.add(entry.id)
    extensions.push({
      id: entry.id,
      ...(entry.generation === undefined ? {} : { generation: entry.generation }),
      ...(entry.scriptUrl === undefined ? {} : { scriptUrl: entry.scriptUrl }),
      ...(entry.styleUrl === undefined ? {} : { styleUrl: entry.styleUrl }),
      ...(entry.assetsUrl === undefined ? {} : { assetsUrl: entry.assetsUrl }),
    })
  }
  return { extensions, legacy: { scriptRevision: legacy.scriptRevision, styleRevision: legacy.styleRevision } }
}

/** A missing manifest is authoritative before optional legacy resources finish refreshing. */
export async function handleMissingExtensionManifest(
  clearManifestResources: () => void,
  refreshLegacyResources: () => Promise<readonly boolean[]>,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false
  clearManifestResources()
  const results = await refreshLegacyResources()
  return !signal.aborted && results.every(Boolean)
}

interface LifecycleSchedulerRuntime {
  readonly document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>
}

export interface LifecycleRefreshController {
  (): void
  refresh(): void
}

function refreshAborted(signal: AbortSignal): boolean { return signal.aborted }

/** Run one coalesced refresh cycle, slowing down when the page is hidden. */
export function startLifecycleRefreshScheduler(
  refresh: (signal: AbortSignal) => void | Promise<void>,
  options: { readonly visibleIntervalMs?: number; readonly hiddenIntervalMs?: number; readonly cycleTimeoutMs?: number } = {},
  runtime: LifecycleSchedulerRuntime = { document, window },
): LifecycleRefreshController {
  const visibleIntervalMs = options.visibleIntervalMs ?? 45_000
  const hiddenIntervalMs = options.hiddenIntervalMs ?? 300_000
  const cycleTimeoutMs = options.cycleTimeoutMs ?? 30_000
  let timer: number | undefined
  let cycleTimer: number | undefined
  let running = false
  let queued = false
  let disposed = false
  let controller: AbortController | undefined
  const clearTimer = (): void => {
    if (timer === undefined) return
    runtime.window.clearTimeout(timer)
    timer = undefined
  }
  const clearCycleTimer = (): void => {
    if (cycleTimer === undefined) return
    runtime.window.clearTimeout(cycleTimer)
    cycleTimer = undefined
  }
  const schedule = (): void => {
    if (disposed) return
    clearTimer()
    const delay = runtime.document.visibilityState === 'hidden' ? hiddenIntervalMs : visibleIntervalMs
    timer = runtime.window.setTimeout(run, delay)
  }
  const run = (): void => {
    if (disposed) return
    clearTimer()
    if (running) { queued = true; return }
    running = true
    const current = new AbortController()
    controller = current
    const refreshPromise = Promise.resolve().then(() => refresh(current.signal))
    const timeoutPromise = new Promise<void>(resolve => {
      cycleTimer = runtime.window.setTimeout(() => {
        cycleTimer = undefined
        current.abort(new DOMException('mobile extension refresh timed out', 'TimeoutError'))
        resolve()
      }, cycleTimeoutMs)
    })
    void Promise.race([refreshPromise, timeoutPromise]).catch(() => { /* Keep the last good resources during reconnects. */ }).finally(() => {
      clearCycleTimer()
      if (controller === current) controller = undefined
      running = false
      if (disposed) return
      if (queued) { queued = false; run() } else schedule()
    })
    void refreshPromise.catch(() => { /* A timed-out refresh may reject after the scheduler has moved on. */ })
  }
  const onVisibilityChange = (): void => {
    if (runtime.document.visibilityState === 'hidden') schedule()
    else run()
  }
  runtime.document.addEventListener('visibilitychange', onVisibilityChange)
  runtime.window.addEventListener('focus', run)
  runtime.window.addEventListener('online', run)
  run()
  const stop = (): void => {
    disposed = true
    queued = false
    controller?.abort()
    controller = undefined
    clearCycleTimer()
    clearTimer()
    runtime.document.removeEventListener('visibilitychange', onVisibilityChange)
    runtime.window.removeEventListener('focus', run)
    runtime.window.removeEventListener('online', run)
  }
  return Object.assign(stop, { refresh: run })
}

interface ExtensionEventRuntime {
  readonly window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>
  readonly create: (url: string) => Pick<EventSource, 'close' | 'onopen' | 'onerror' | 'addEventListener'>
}

/** Maintain one authenticated same-origin extension event stream with bounded reconnect backoff. */
export function startExtensionChangeStream(
  changed: () => void,
  runtime: ExtensionEventRuntime = {
    window,
    create: url => new EventSource(url, { withCredentials: true }),
  },
  onTaskEvent?: (payload: unknown) => void,
  onDeviceRevoked?: () => void,
  initiallyEnabled = true,
  onReopened?: () => void,
): (() => void) & { setEnabled(enabled: boolean): void } {
  let source: ReturnType<ExtensionEventRuntime['create']> | undefined
  let timer: number | undefined
  let disposed = false
  let enabled = initiallyEnabled
  let interrupted = false
  let retryMs = 1_000
  const clearTimer = (): void => {
    if (timer === undefined) return
    runtime.window.clearTimeout(timer)
    timer = undefined
  }
  const connect = (): void => {
    if (disposed || !enabled || source !== undefined) return
    clearTimer()
    const next = runtime.create('/mobile-access/extensions/events')
    source = next
    const current = (): boolean => !disposed && enabled && source === next
    next.onopen = () => {
      if (!current()) return
      retryMs = 1_000
      if (!interrupted) return
      interrupted = false
      onReopened?.()
    }
    next.addEventListener('extensions-changed', () => { if (current()) changed() })
    if (onTaskEvent !== undefined) {
      next.addEventListener('task-notify', (message: Event) => {
        if (!current()) return
        const data = (message as MessageEvent).data
        onTaskEvent(data)
      })
    }
    if (onDeviceRevoked !== undefined) {
      next.addEventListener('device-revoked', (message: Event) => {
        if (!current()) return
        const data = (message as MessageEvent).data
        if (isDeviceRevokedPayload(data)) onDeviceRevoked()
      })
    }
    next.onerror = () => {
      if (!current()) return
      interrupted = true
      next.close()
      source = undefined
      if (disposed || !enabled) return
      const delay = retryMs
      retryMs = Math.min(30_000, retryMs * 2)
      timer = runtime.window.setTimeout(connect, delay)
    }
  }
  const reconnectNow = (): void => {
    if (disposed || !enabled) return
    source?.close()
    source = undefined
    retryMs = 1_000
    connect()
  }
  runtime.window.addEventListener('online', reconnectNow)
  connect()
  const stop = (): void => {
    disposed = true
    clearTimer()
    source?.close()
    source = undefined
    runtime.window.removeEventListener('online', reconnectNow)
  }
  return Object.assign(stop, { setEnabled(value: boolean): void {
    if (disposed || value === enabled) return
    enabled = value
    if (value) connect()
    else { interrupted = false; clearTimer(); source?.close(); source = undefined }
  } })
}

export interface ActivationWork<T> {
  readonly result: Promise<T>
  readonly cancel: () => void
  readonly commit?: (value: T) => void
  readonly dispose: (value: T) => void
}

interface PendingActivation<T> {
  readonly key: object
  readonly generation: number
  readonly controller: AbortController
  readonly cancel: () => void
  readonly completion: Promise<boolean>
}

/** Keep at most one activation in flight per id and commit only its latest generation. */
export class PerIdActivationLifecycle<T> {
  private readonly active = new Map<string, { readonly value: T; readonly dispose: () => void }>()
  private readonly pending = new Map<string, PendingActivation<T>>()
  private readonly generations = new Map<string, number>()
  private disposed = false

  hasActive(id: string): boolean { return this.active.has(id) }
  getActive(id: string): T | undefined { return this.active.get(id)?.value }
  pendingCount(): number { return this.pending.size }

  async activate(
    id: string,
    key: object,
    cycleSignal: AbortSignal | undefined,
    create: (controller: AbortController, generation: number) => ActivationWork<T>,
  ): Promise<boolean> {
    if (this.disposed || cycleSignal?.aborted === true) return false
    const existing = this.pending.get(id)
    if (existing !== undefined) {
      if (existing.key === key && !existing.controller.signal.aborted) return this.waitFor(existing, cycleSignal)
      existing.cancel()
    }
    const generation = (this.generations.get(id) ?? 0) + 1
    this.generations.set(id, generation)
    const controller = new AbortController()
    let work: ActivationWork<T>
    try { work = create(controller, generation) } catch {
      controller.abort(new DOMException('mobile extension activation failed to start', 'AbortError'))
      return false
    }
    let cancelled = false
    let pending = {} as PendingActivation<T>
    const cancel = (): void => {
      if (cancelled) return
      cancelled = true
      if (this.pending.get(id) === pending) this.pending.delete(id)
      if (this.generations.get(id) === generation) this.generations.set(id, generation + 1)
      controller.abort(new DOMException('mobile extension activation cancelled', 'AbortError'))
      work.cancel()
    }
    const completion = Promise.resolve(work.result).then(value => {
      const current = this.pending.get(id)
      const canCommit = !this.disposed && current === pending && current.generation === this.generations.get(id)
        && !controller.signal.aborted
      if (!canCommit) {
        try { work.dispose(value) } catch { /* A stale extension disposer must not break lifecycle cleanup. */ }
        return false
      }
      try { work.commit?.(value) } catch {
        try { work.dispose(value) } catch { /* Keep the previous active extension intact. */ }
        return false
      }
      const previous = this.active.get(id)
      let valueDisposed = false
      const dispose = (): void => {
        if (valueDisposed) return
        valueDisposed = true
        controller.abort(new DOMException('mobile extension deactivated', 'AbortError'))
        try { work.dispose(value) } catch { /* Disposers are isolated per extension. */ }
      }
      this.active.set(id, { value, dispose })
      previous?.dispose()
      return true
    }, () => {
      cancel()
      return false
    }).finally(() => {
      if (this.pending.get(id) === pending) this.pending.delete(id)
    })
    Object.assign(pending, { key, generation, controller, cancel, completion })
    this.pending.set(id, pending)
    return this.waitFor(pending, cycleSignal)
  }

  remove(id: string): void {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1)
    this.active.get(id)?.dispose()
    this.active.delete(id)
    this.pending.get(id)?.cancel()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const current of this.active.values()) current.dispose()
    this.active.clear()
    for (const current of this.pending.values()) current.cancel()
  }

  private waitFor(pending: PendingActivation<T>, signal: AbortSignal | undefined): Promise<boolean> {
    if (signal === undefined) return pending.completion
    if (signal.aborted) { pending.cancel(); return Promise.resolve(false) }
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = (): void => { pending.cancel(); finish(false) }
      signal.addEventListener('abort', onAbort, { once: true })
      void pending.completion.then(finish)
    })
  }
}

/**
 * Install authenticated customization refresh, retaining assets through temporary failures.
 * @param recovery - optional instance-owned authentication feedback and refresh registration.
 * @returns synchronous teardown for the customization UI and refresh admission.
 */
export function installCustomAssets(recovery?: {
  readonly rejected: (status: number) => void
  readonly retry: () => boolean
  readonly registerRefresh: (refresh: () => void) => () => void
}): () => void {
  const reporter = createMobileAssetLoadReporter(selectedMobileControlLocale)
  let refreshNow = (): void => { /* Assigned before the first resource result. */ }
  const customizationOwner = ownsMobileCustomization(document.querySelector('meta[name="dsh-mobile-gateway"][content="authenticated"]') !== null, window.__DSH_MOBILE_FRONTEND__)
  // A silent failure leaves the user thinking a third-party plugin broke, so the
  // channel that failed is also shown on screen (issue #298). The action only
  // claims a recovery when this page can actually request one.
  const removeNotice = customizationOwner
    ? installCustomizationNotice(document, {
      locale: () => {
        const locale = selectedMobileControlLocale()
        return locale === 'zh' || locale === 'it' ? locale : 'en'
      },
      reconnect: () => {
        // With a native bridge the recovery owner renews and reconnects; without
        // one there is nothing this page can do, so do not promise it.
        const attempted = recovery?.retry() ?? false
        refreshNow()
        return attempted
      },
      subscribe: listener => reporter.subscribe(listener),
      message: reason => reporter.message(reason),
    })
    : () => {}
  const legacyStyle = element('style'); legacyStyle.dataset.plugin = 'dsh-mobile-custom'; document.head.append(legacyStyle)
  const legacyCssState = { etag: '', modified: '' }
  const previous = window.dshMobile
  let legacyMount: MobileExtensionMount | undefined = queuedLegacyMount
  let legacySource = ''
  let legacyRoot: HTMLElement | undefined
  let legacyDispose: (() => void) | undefined
  const definitions = new Map<string, MobileClientDefinition>()
  type ExtensionSurfaceEntry = { readonly dispose: () => void; readonly container: HTMLElement; readonly host: () => HTMLElement }
  type ActiveExtension = { readonly controller: AbortController; readonly surfaces: Map<string, ExtensionSurfaceEntry>; readonly cleanup?: () => void }
  const activations = new PerIdActivationLifecycle<ActiveExtension>()
  const styleNodes = new Map<string, HTMLStyleElement>()
  const styleEtags = new Map<string, string>()
  // Keep the HTTP validator separate from the content digest used to decide
  // whether the script needs evaluating. The Gateway emits quoted ETags while
  // the local digest is an unquoted SHA-256 value.
  const scriptEtags = new Map<string, string>()
  const scriptDigests = new Map<string, string>()
  const activeHostGenerations = new Map<string, string | undefined>()
  const activationKeys = new Map<string, { readonly definition: MobileClientDefinition; readonly generation?: string }>()
  const manifestExtensionIds = new Set<string>()
  const managedDefinitionIds = new Set<string>()
  let manifestEtag = ''
  let disposed = false
  let events: ReturnType<typeof startExtensionChangeStream> | undefined
  const failed = (reason: MobileAssetLoadFailure, signal: AbortSignal): void => {
    if (disposed || signal.aborted) return
    reporter.fail(reason, signal)
    if (reason === 'authentication_required') events?.setEnabled(false)
  }
  const unavailable = (response: Response, signal: AbortSignal, fallback: MobileAssetLoadFailure): void => {
    const rejectedAuth = response.status === 401 || response.status === 403
    failed(rejectedAuth ? 'authentication_required' : fallback, signal)
    // Issue #298: a rejected authenticated request means the Session is gone even
    // if the live transport still reports `connected`. Ask the single recovery
    // owner for one renewal instead of waiting for a disconnect that may not come.
    if (rejectedAuth && !disposed && !signal.aborted) recovery?.rejected(response.status)
    void response.body?.cancel().catch((error: unknown) => {
      // Unread rejected bodies are disposed without replacing the reported HTTP failure.
      void error
    })
  }
  let expectedDefinitionId: string | undefined
  const SURFACE_HOST_STYLES: Readonly<Record<string, string>> = {
    'sidebar-action': 'position:fixed;z-index:1100;top:calc(env(safe-area-inset-top) + 8px);left:8px;display:flex;flex-direction:column;gap:6px;pointer-events:none',
    'header-action': 'position:fixed;z-index:1100;top:calc(env(safe-area-inset-top) + 8px);right:8px;display:flex;flex-direction:column;gap:6px;pointer-events:none',
    'composer-dock': 'position:fixed;z-index:1100;bottom:calc(env(safe-area-inset-bottom) + 8px);left:50%;transform:translateX(-50%);display:flex;flex-direction:column;gap:6px;pointer-events:none',
    'settings-section': 'position:fixed;z-index:1100;inset:auto 8px calc(env(safe-area-inset-bottom) + 72px) 8px;max-height:40vh;overflow:auto;pointer-events:none',
  }
  const surfaceHost = (placement: string): HTMLElement | undefined => {
    const existing = document.querySelector<HTMLElement>(`[data-dsh-mobile-surface-host="${placement}"]`)
    if (existing !== null) return existing
    const style = SURFACE_HOST_STYLES[placement]
    if (style === undefined) return undefined
    const host = element('div'); host.dataset.dshMobileSurfaceHost = placement; host.style.cssText = style
    document.body.append(host); return host
  }
  const shellLayer = (): HTMLElement => {
    const existing = document.querySelector<HTMLElement>('[data-dsh-mobile-extension-layer]')
    if (existing !== null) return existing
    const layer = element('div'); layer.dataset.dshMobileExtensionLayer = 'true'; layer.style.cssText = 'position:fixed;inset:0;z-index:1200;pointer-events:none;overflow:hidden'
    document.body.append(layer); return layer
  }
  const toast = (message: string): void => {
    const node = element('div'); node.textContent = message; node.style.cssText = 'position:absolute;top:16px;left:50%;transform:translateX(-50%);padding:9px 14px;border-radius:999px;background:#1f2937;color:white;font:14px system-ui;pointer-events:auto;box-shadow:0 8px 24px #0003'
    shellLayer().append(node); window.setTimeout(() => node.remove(), 2600)
  }
  const stopNativeBack = installMobileNativeBack(window, document, () => { toast(mobileBackBlockedMessage(selectedMobileControlLocale())) })
  if (!customizationOwner) {
    reporter.fail('gateway_required')
    return () => {
      disposed = true
      reporter.dispose()
      stopNativeBack()
      legacyStyle.remove()
      document.querySelector('[data-dsh-mobile-extension-layer]')?.remove()
    }
  }
  const materializeNativeFile = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null || !('base64' in value) || !('name' in value)) return value
    const candidate = value as { base64?: unknown; name?: unknown; type?: unknown }
    if (typeof candidate.base64 !== 'string' || typeof candidate.name !== 'string') return value
    try {
      const encoded = atob(candidate.base64)
      const bytes = Uint8Array.from(encoded, character => character.charCodeAt(0))
      return new File([bytes], candidate.name, { type: typeof candidate.type === 'string' ? candidate.type : 'application/octet-stream' })
    } catch {
      return value
    }
  }
  const invokeNative = async (action: string, input: unknown, signal: AbortSignal): Promise<unknown> => {
    const abortReason = (): unknown => signal.reason ?? new DOMException('mobile extension disposed', 'AbortError')
    if (signal.aborted) throw abortReason()
    const bridge = window.__DSH_MOBILE_NATIVE__
    if (bridge !== undefined) {
      return invokeBoundNativeCapability(bridge, () => window.__DSH_MOBILE_NATIVE__, action, input, signal).then(materializeNativeFile)
    }
    if (action === 'share' && typeof navigator.share === 'function') { await navigator.share((input ?? {}) as ShareData); return { ok: true } }
    if (action === 'clipboard.read' && navigator.clipboard !== undefined) return { text: await navigator.clipboard.readText() }
    if (action === 'clipboard.write' && navigator.clipboard !== undefined) { await navigator.clipboard.writeText(typeof input === 'object' && input !== null && 'text' in input ? String((input as { text: unknown }).text) : ''); return { ok: true } }
    if (action === 'files.pick' || action === 'camera.capture') {
      return pickBrowserFiles({ signal, accept: action === 'camera.capture' ? 'image/*' : '*/*',
        ...(action === 'camera.capture' ? { capture: 'environment' } : {}), abortReason }).then(files => files?.[0])
    }
    throw new Error('native capability is unavailable')
  }
  const makeApi = (id: string, hostGeneration: string | undefined, controller: AbortController, surfaces: Map<string, ExtensionSurfaceEntry>, surfaceIds: Set<string>): MobileClientApi => {
    const ensureCurrent = (): void => { if (controller.signal.aborted) throw controller.signal.reason }
    const requestSignal = (signal?: AbortSignal | null): CombinedClientSignal => signal === undefined || signal === null
      ? { signal: controller.signal, cleanup: () => undefined }
      : combineClientSignalLifetime(controller.signal, signal)
    const mountSurface = (surface: MobileSurface): (() => void) => {
      ensureCurrent()
      if (!/^[a-z][a-z0-9-]{0,63}$/u.test(surface.id) || surface.label.length > 120) throw new Error('invalid mobile surface')
      return registerUniqueDisposable(surfaces, surfaceIds, surface.id, () => {
        const container = element('section'); container.dataset.dshMobileSurface = surface.id; container.dataset.dshMobileSurfacePlacement = surface.placement; container.hidden = surface.placement === 'page' || surface.placement === 'overlay'; container.style.cssText = surface.placement === 'page' || surface.placement === 'overlay' ? 'position:absolute;inset:0;overflow:auto;background:var(--dsw-alias-bg-layer-1,#fff);padding:16px;pointer-events:auto' : 'pointer-events:auto'
        const host = (): HTMLElement => surface.placement === 'page' || surface.placement === 'overlay' ? shellLayer() : surfaceHost(surface.placement) ?? shellLayer()
        const mounted = surface.mount(container)
        const dispose = (): void => { try { if (typeof mounted === 'function') mounted() } finally { container.remove() } }
        return { dispose, container, host }
      })
    }
    return {
      host: {
        invoke: (action: string, input: unknown) => {
          ensureCurrent()
          return mobileRequest(`/mobile-access/extensions/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`, extensionActionRequestInit(hostGeneration, input, controller.signal)).then(async response => { const value = await response.json() as unknown; if (!response.ok) throw new Error(typeof value === 'object' && value !== null && 'error' in value ? String((value as { error: unknown }).error) : `HTTP ${String(response.status)}`); return value })
        },
        fetch: (path: string, init?: RequestInit) => {
          ensureCurrent()
          const target = extensionRouteUrl(id, path, location.href)
          const headers = extensionGenerationHeaders(hostGeneration, init?.headers)
          const lifetime = requestSignal(init?.signal)
          return mobileRequest(target.href, { ...init, headers, signal: lifetime.signal }).then(
            response => bindClientResponseLifetime(response, lifetime.cleanup),
            error => { lifetime.cleanup(); throw error },
          )
        },
        assetUrl: path => { ensureCurrent(); return extensionAssetUrl(id, hostGeneration, path, location.href).href },
      },
      ui: {
        registerSurface: mountSurface,
        open: surfaceId => { ensureCurrent(); const entry = surfaces.get(surfaceId); if (entry !== undefined) setMobileSurfaceOpen(entry.container, true) },
        close: surfaceId => { ensureCurrent(); const entry = surfaces.get(surfaceId); if (entry !== undefined) setMobileSurfaceOpen(entry.container, false) },
        toast: message => { ensureCurrent(); toast(message) },
      },
      native: {
        capabilities: async () => { ensureCurrent(); const bridge = window.__DSH_MOBILE_NATIVE__; return bridge === undefined ? ['files.pick', 'camera.capture', 'share', 'clipboard.read', 'clipboard.write'] : bridge.capabilities() },
        invoke: (action, input) => invokeNative(action, input, controller.signal),
      },
      signal: controller.signal, document, window,
    }
  }
  const activateDefinition = (definition: MobileClientDefinition, cycleSignal?: AbortSignal, commitGeneration?: () => void, hostGeneration?: string): Promise<boolean> => {
    const previousKey = activationKeys.get(definition.id)
    const key = previousKey?.definition === definition && previousKey.generation === hostGeneration
      ? previousKey
      : { definition, ...(hostGeneration === undefined ? {} : { generation: hostGeneration }) }
    activationKeys.set(definition.id, key)
    return activations.activate(
    definition.id,
    key,
    cycleSignal,
    controller => {
      const surfaces = new Map<string, ExtensionSurfaceEntry>()
      const surfaceIds = new Set<string>()
      let pendingDisposed = false
      const disposePending = (): void => {
        if (pendingDisposed) return
        pendingDisposed = true
        for (const surface of surfaces.values()) {
          try { surface.dispose() } catch { /* Dispose every staged surface independently. */ }
        }
        surfaces.clear()
        surfaceIds.clear()
      }
      const result = Promise.resolve().then(() => definition.activate(makeApi(definition.id, hostGeneration, controller, surfaces, surfaceIds))).then(cleanup => ({
        controller,
        surfaces,
        ...(typeof cleanup === 'function' ? { cleanup } : {}),
      }))
      return {
        result,
        cancel: disposePending,
        commit: value => {
          if (definitions.get(definition.id) !== definition || controller.signal.aborted) throw new Error('stale mobile extension activation')
          for (const surface of value.surfaces.values()) surface.host().append(surface.container)
          activeHostGenerations.set(definition.id, hostGeneration)
          commitGeneration?.()
        },
        dispose: value => {
          controller.abort(new DOMException('mobile extension disposed', 'AbortError'))
          try { value.cleanup?.() } finally { disposePending() }
        },
      }
    },
    )
  }
  const define = (definition: MobileClientDefinition): void => {
    if (disposed || definition.apiVersion !== 1 || !/^[a-z][a-z0-9-]{0,63}$/u.test(definition.id) || typeof definition.activate !== 'function') return
    if (expectedDefinitionId !== undefined && definition.id !== expectedDefinitionId) return
    definitions.set(definition.id, definition)
    if (started && expectedDefinitionId === undefined) void activateDefinition(definition)
  }
  let started = false
  window.dshMobile = Object.freeze({ register: mount => { legacyMount = mount }, define })
  for (const definition of queuedDefinitions.splice(0)) define(definition)
  let legacyJsEtag = ''
  let legacyJsModified = ''
  const refreshLegacy = async (signal: AbortSignal): Promise<boolean> => {
    const previousMount = legacyMount
    let pendingRoot: HTMLElement | undefined
    try {
      const headers: Record<string, string> = {}
      if (legacyJsEtag !== '') headers['if-none-match'] = legacyJsEtag
      if (legacyJsModified !== '') headers['if-modified-since'] = legacyJsModified
      const response = await fetch('/mobile-access/custom.js', { credentials: 'same-origin', cache: 'no-store', headers, signal })
      if (response.status === 304) return true
      if (!response.ok) { unavailable(response, signal, 'resource_unavailable'); return false }
      const nextEtag = response.headers.get('etag') ?? ''
      const nextModified = response.headers.get('last-modified') ?? ''
      const next = await readMobileAssetText(response, signal, LEGACY_CUSTOM_ASSET_LIMIT)
      if (refreshAborted(signal)) return false
      if (next === legacySource) { legacyJsEtag = nextEtag; legacyJsModified = nextModified; return true }
      legacyMount = undefined
      const script = element('script'); script.textContent = `${next}\n//# sourceURL=dsh-mobile-custom.js`; document.head.append(script); script.remove()
      if (refreshAborted(signal)) { legacyMount = previousMount; return false }
      const mount = legacyMount as MobileExtensionMount | undefined
      if (mount === undefined) {
        legacyDispose?.(); legacyDispose = undefined
        legacyRoot?.remove(); legacyRoot = undefined
        legacySource = next; legacyJsEtag = nextEtag; legacyJsModified = nextModified
        return true
      }
      const nextRoot = element('div'); pendingRoot = nextRoot; nextRoot.dataset.dshMobileExtension = 'true'; document.body.append(nextRoot)
      const nextDispose = mount({ document, request: mobileRequest, root: nextRoot, window })
      if (refreshAborted(signal)) { if (typeof nextDispose === 'function') nextDispose(); pendingRoot.remove(); pendingRoot = undefined; legacyMount = previousMount; return false }
      legacyDispose?.(); legacyRoot?.remove(); legacyRoot = nextRoot; pendingRoot = undefined; legacyDispose = typeof nextDispose === 'function' ? nextDispose : undefined; legacySource = next
      legacyJsEtag = nextEtag; legacyJsModified = nextModified
      return true
    } catch { pendingRoot?.remove(); legacyMount = previousMount; failed('resource_unavailable', signal); return false }
  }
  let legacyScriptRevision = ''
  let legacyStyleRevision = ''
  const disposeManifestExtension = (id: string): void => {
    activations.remove(id)
    styleNodes.get(id)?.remove(); styleNodes.delete(id); styleEtags.delete(id); scriptEtags.delete(id); scriptDigests.delete(id); activeHostGenerations.delete(id); activationKeys.delete(id)
    if (managedDefinitionIds.delete(id)) definitions.delete(id)
  }
  const managedManifestIdSources = (): readonly Iterable<string>[] => [styleNodes.keys(), styleEtags.keys(), scriptEtags.keys(), scriptDigests.keys(), managedDefinitionIds]
  const clearManifestExtensions = (): void => {
    publishAuthoritativeExtensionIds(manifestExtensionIds, new Set(), managedManifestIdSources(), disposeManifestExtension)
    manifestEtag = ''
  }
  const refreshExtensions = async (signal: AbortSignal): Promise<boolean> => {
    let failureStage: MobileAssetLoadFailure = 'manifest_unavailable'
    try {
      const headers: Record<string, string> = {}
      if (manifestEtag !== '') headers['if-none-match'] = manifestEtag
      const response = await fetchMobileExtensionManifest(headers, signal)
      if (disposed || signal.aborted) {
        void response.body?.cancel().catch((error: unknown) => {
          // A withdrawn refresh must not apply a response or replace its cancellation with cleanup failure.
          void error
        })
        return false
      }
      if (response.status === 404) {
        unavailable(response, signal, 'manifest_unavailable')
        legacyScriptRevision = ''
        legacyStyleRevision = ''
        const legacyLoaded = await handleMissingExtensionManifest(
          clearManifestExtensions,
          () => Promise.all([refreshLegacy(signal), refreshCssLegacy(legacyStyle, signal, legacyCssState, unavailable)]),
          signal,
        )
        if (!legacyLoaded) failed('resource_unavailable', signal)
        return false
      }
      if (response.status === 304) { if (!signal.aborted) events?.setEnabled(true); return true }
      if (!response.ok) { unavailable(response, signal, 'manifest_unavailable'); return false }
      const nextManifestEtag = response.headers.get('etag') ?? ''
      const manifestSource = await readMobileAssetText(response, signal, undefined)
      let payload: ReturnType<typeof parseMobileExtensionManifest>
      try { payload = parseMobileExtensionManifest(JSON.parse(manifestSource)) }
      catch { failed('manifest_invalid', signal); return false }
      if (refreshAborted(signal)) return false
      if (payload === undefined) { failed('manifest_invalid', signal); return false }
      failureStage = 'resource_unavailable'
      events?.setEnabled(true)
      const entries = payload.extensions
      const seen = new Set(entries.map(entry => entry.id))
      const scriptRevision = payload.legacy.scriptRevision
      const styleRevision = payload.legacy.styleRevision
      let refreshComplete = true
      if (scriptRevision === '' || scriptRevision !== legacyScriptRevision) {
        if (await refreshLegacy(signal)) legacyScriptRevision = scriptRevision
        else refreshComplete = false
      }
      if (styleRevision === '' || styleRevision !== legacyStyleRevision) {
        if (await refreshCssLegacy(legacyStyle, signal, legacyCssState, unavailable)) legacyStyleRevision = styleRevision
        else { failed('resource_unavailable', signal); refreshComplete = false }
      }
      const commitStyle = (id: string, change: 'retain' | 'remove' | 'replace', css?: string, etag?: string): void => {
        if (change === 'retain') return
        const oldStyle = styleNodes.get(id)
        if (change === 'remove') {
          oldStyle?.remove()
          styleNodes.delete(id)
          styleEtags.delete(id)
          return
        }
        if (oldStyle?.textContent !== css) {
          const node = element('style'); node.dataset.dshMobileExtensionStyle = id; node.textContent = css ?? ''; document.head.append(node); styleNodes.set(id, node); oldStyle?.remove()
        }
        if (etag !== undefined && etag !== '') styleEtags.set(id, etag)
      }
      for (const entry of entries) {
        const hadActiveGeneration = activations.hasActive(entry.id)
        const previousHostGeneration = activeHostGenerations.get(entry.id)
        let previousDefinition: MobileClientDefinition | undefined
        let evaluatedDefinition = false
        try {
          let styleChange: 'retain' | 'remove' | 'replace' = entry.styleUrl === undefined ? 'remove' : 'retain'
          let pendingCss: string | undefined
          let pendingStyleEtag: string | undefined
          const cssUrl = typeof entry.styleUrl === 'string' ? entry.styleUrl : undefined
          if (cssUrl !== undefined) {
            const cssHeaders: Record<string, string> = {}
            const storedEtag = styleEtags.get(entry.id)
            if (storedEtag !== undefined) cssHeaders['if-none-match'] = storedEtag
            const cssResponse = await fetch(cssUrl, { credentials: 'same-origin', cache: 'no-store', headers: cssHeaders, signal })
            if (cssResponse.status !== 304) {
              if (!cssResponse.ok) { unavailable(cssResponse, signal, 'resource_unavailable'); throw new Error('mobile extension style failed to load') }
              pendingStyleEtag = cssResponse.headers.get('etag') ?? undefined
              pendingCss = await readMobileAssetText(cssResponse, signal, CUSTOM_ASSET_LIMITS.css)
              styleChange = 'replace'
              if (refreshAborted(signal)) return false
            }
          }

          const scriptUrl = typeof entry.scriptUrl === 'string' ? entry.scriptUrl : undefined
          if (scriptUrl === undefined) {
            if (refreshAborted(signal)) return false
            commitStyle(entry.id, styleChange, pendingCss, pendingStyleEtag)
            activations.remove(entry.id)
            activeHostGenerations.delete(entry.id)
            scriptEtags.delete(entry.id)
            scriptDigests.delete(entry.id)
            if (managedDefinitionIds.delete(entry.id)) definitions.delete(entry.id)
          } else {
            const scriptHeaders: Record<string, string> = {}
            const storedEtag = scriptEtags.get(entry.id)
            if (storedEtag !== undefined) scriptHeaders['if-none-match'] = storedEtag
            const scriptResponse = await fetch(scriptUrl, { credentials: 'same-origin', cache: 'no-store', headers: scriptHeaders, signal })
            let nextDigest: string | undefined
            let nextEtag: string | undefined
            if (scriptResponse.status !== 304) {
              if (!scriptResponse.ok) { unavailable(scriptResponse, signal, 'resource_unavailable'); throw new Error('mobile extension script failed to load') }
              nextEtag = scriptResponse.headers.get('etag') ?? undefined
              const source = await readMobileAssetText(scriptResponse, signal, CUSTOM_ASSET_LIMITS.script)
              if (refreshAborted(signal)) return false
              const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
              if (refreshAborted(signal)) return false
              const key = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
              if (scriptDigests.get(entry.id) !== key) {
                previousDefinition = definitions.get(entry.id)
                try {
                  expectedDefinitionId = entry.id
                  try {
                    const script = element('script'); script.textContent = `${source}\n//# sourceURL=dsh-mobile-extension-${entry.id}.js`; document.head.append(script); script.remove()
                  } finally { expectedDefinitionId = undefined }
                  const nextDefinition = definitions.get(entry.id)
                  if (nextDefinition === undefined || nextDefinition === previousDefinition) throw new Error('mobile extension did not define its manifest id')
                  evaluatedDefinition = true
                  nextDigest = key
                } catch (error) {
                  if (previousDefinition === undefined) definitions.delete(entry.id)
                  else definitions.set(entry.id, previousDefinition)
                  throw error
                }
              }
            }
            const definition = definitions.get(entry.id)
            const commitGeneration = (): void => { commitStyle(entry.id, styleChange, pendingCss, pendingStyleEtag) }
            if (definition === undefined) throw new Error('mobile extension definition is unavailable')
            if (evaluatedDefinition || !activations.hasActive(entry.id) || activeHostGenerations.get(entry.id) !== entry.generation) {
              if (!await activateDefinition(definition, signal, commitGeneration, entry.generation)) throw new Error('mobile extension activation failed')
            } else {
              if (refreshAborted(signal)) return false
              commitGeneration()
            }
            managedDefinitionIds.add(entry.id)
            if (nextDigest !== undefined) scriptDigests.set(entry.id, nextDigest)
            // A 304 has no new representation metadata to commit. Keep the
            // validator that produced it; only a fresh 200 may replace or
            // clear the stored HTTP ETag.
            if (scriptResponse.status !== 304) {
              if (nextEtag === undefined || nextEtag === '') scriptEtags.delete(entry.id)
              else scriptEtags.set(entry.id, nextEtag)
            }
          }
        } catch {
          if (evaluatedDefinition) {
            if (previousDefinition === undefined) definitions.delete(entry.id)
            else definitions.set(entry.id, previousDefinition)
          }
          failClosedExtensionGenerationReplacement(
            hadActiveGeneration,
            previousHostGeneration,
            entry.generation,
            () => { disposeManifestExtension(entry.id) },
          )
          failed('resource_unavailable', signal)
          refreshComplete = false
        }
      }
      if (refreshAborted(signal)) return false
      if (refreshComplete) {
        publishAuthoritativeExtensionIds(manifestExtensionIds, seen, managedManifestIdSources(), disposeManifestExtension)
        manifestEtag = nextManifestEtag
      } else manifestEtag = ''
      return refreshComplete
    } catch { failed(failureStage, signal); return false }
  }
  started = true
  for (const definition of definitions.values()) void activateDefinition(definition)
  const stopRefresh = startLifecycleRefreshScheduler(async signal => {
    if (await refreshExtensions(signal) && !disposed && !signal.aborted) {
      reporter.recover(signal)
      events?.setEnabled(true)
    }
  })
  refreshNow = () => { stopRefresh.refresh() }
  const unregisterRefresh = recovery?.registerRefresh(refreshNow)
  const stopEvents = startExtensionChangeStream(
    () => { stopRefresh.refresh() },
    undefined,
    payload => {
      // Host-pushed task completion: exact, no guessing. Each completed turn
      // keeps its own notification, and generic text avoids attributing a
      // background task to whichever session happens to be open on the phone.
      if (document.hidden !== true) return
      const parsed = parseTaskNotifyPayload(payload)
      if (parsed === undefined) return
      const language = resolveNativeMobileLanguage(
        document.documentElement.lang,
        navigator.languages.length > 0 ? [...navigator.languages] : [navigator.language],
      )
      const label = (italian: string, english: string, chinese: string): string =>
        language === 'it' ? italian : language === 'zh' ? chinese : english
      fireTaskNotifyEvent({
        kind: 'done',
        title: label('Attività completata', 'Task finished', '任务已完成'),
        body: label('Il tuo task DSH è terminato', 'Your DSH task finished', '你的 DSH 任务已完成'),
        tag: taskCompletionTag(parsed.sessionId, parsed.turn),
        navigate: taskNotificationNavigate(parsed.sessionId),
      })
    },
    () => { fireDeviceRevoked() },
    false,
    () => {
      // A ready DSH connection does not prove the customization HTTP lane is
      // ready. Revalidate when its own stream recovers; no frames are replayed.
      if (document.visibilityState === 'visible') stopRefresh.refresh()
    },
  )
  events = stopEvents
return () => { disposed = true; unregisterRefresh?.(); removeNotice(); reporter.dispose(); stopNativeBack(); stopEvents(); stopRefresh(); started = false; legacyDispose?.(); legacyDispose = undefined; legacyRoot?.remove(); legacyRoot = undefined; legacyStyle.remove(); activations.dispose(); for (const node of styleNodes.values()) node.remove(); styleNodes.clear(); const layer = document.querySelector('[data-dsh-mobile-extension-layer]'); layer?.remove(); for (const host of document.querySelectorAll('[data-dsh-mobile-surface-host]')) host.remove(); if (previous === undefined) delete window.dshMobile; else window.dshMobile = previous }
}

interface LegacyCssState { etag: string; modified: string }
async function refreshCssLegacy(style: HTMLStyleElement, signal: AbortSignal, state: LegacyCssState, unavailable: (response: Response, signal: AbortSignal, reason: MobileAssetLoadFailure) => void): Promise<boolean> {
  try {
    const headers: Record<string, string> = {}
    if (state.etag !== '') headers['if-none-match'] = state.etag
    if (state.modified !== '') headers['if-modified-since'] = state.modified
    let response = await fetch('/mobile-access/custom.css', { credentials: 'same-origin', cache: 'no-store', headers, signal })
    if (response.status === 304 && style.textContent === '') {
      state.etag = ''
      state.modified = ''
      response = await fetch('/mobile-access/custom.css', { credentials: 'same-origin', cache: 'no-store', signal })
    }
    if (response.status === 304) return true
    if (response.ok) {
      const nextEtag = response.headers.get('etag') ?? ''
      const nextModified = response.headers.get('last-modified') ?? ''
      const css = await readMobileAssetText(response, signal, LEGACY_CUSTOM_ASSET_LIMIT)
      if (refreshAborted(signal)) return false
      style.textContent = css
      state.etag = nextEtag
      state.modified = nextModified
      return true
    }
    unavailable(response, signal, 'resource_unavailable')
    return false
  } catch { return false }
}

/** The seat helpers below only need the control's public handle. */
type MobileControlHandle = { remove: () => void; toggle: () => void; isOpen: () => boolean }

/** Translator surface `controlTranslator` returns. */
type ControlMessageTranslator = (key: string, values?: Readonly<Record<string, string | number>>) => string

/** Teardown for an observed footer seat, keyed by the button it belongs to. */
const footerSeatTeardown = new WeakMap<Element, () => void>()

function setFooterSeatClass(button: Element, name: string, enabled: boolean): void {
  const classes = button.classList
  if (classes === undefined) return
  if (classes.contains(name) === enabled) return
  classes.toggle(name, enabled)
}

function releaseFooterSeat(button: Element): void {
  const teardown = footerSeatTeardown.get(button)
  if (teardown === undefined) return
  footerSeatTeardown.delete(button)
  teardown()
}

/**
 * Observe the host footer row and keep this seat's form in sync with the
 * capacity contract (`src/footer-form.ts`).
 *
 * The host passes only `wide`, so the occupant count and row width are measured
 * here. Nothing in the host row is mutated: the seat only toggles its own
 * classes, so several plugins resolving the same rule independently converge.
 */
function attachFooterSeat(button: HTMLButtonElement, wide: boolean): void {
  releaseFooterSeat(button)
  if (!wide) {
    setFooterSeatClass(button, 'is-icon', true)
    setFooterSeatClass(button, 'is-shared', false)
    return
  }
  let observed: Element | null = null
  let resize: ResizeObserver | undefined
  let mutations: MutationObserver | undefined
  let applying = false
  const check = (): void => {
    if (applying) return
    applying = true
    try {
      const facts = measureFooterSeat(button)
      const form = footerFormFor(facts, wide)
      setFooterSeatClass(button, 'is-icon', form === 'icon')
      setFooterSeatClass(button, 'is-shared', form === 'label' && facts.count > 1)
      if (facts.row === observed) return
      if (resize !== undefined) resize.disconnect()
      if (mutations !== undefined) mutations.disconnect()
      resize = undefined
      mutations = undefined
      observed = facts.row
      if (observed === null) return
      if (typeof ResizeObserver === 'function') {
        resize = new ResizeObserver(check)
        resize.observe(observed)
        resize.observe(button)
      }
      if (typeof MutationObserver === 'function') {
        mutations = new MutationObserver(check)
        mutations.observe(observed, { childList: true, subtree: true, attributeFilter: ['style', 'class', 'hidden'] })
      }
    } finally {
      applying = false
    }
  }
  check()
  window.addEventListener('resize', check)
  footerSeatTeardown.set(button, () => {
    window.removeEventListener('resize', check)
    if (resize !== undefined) resize.disconnect()
    if (mutations !== undefined) mutations.disconnect()
  })
}

/**
 * The Mobile Access seat in the sidebar footer.
 *
 * Geometry follows the shared footer contract (capacity contract v1): a 42px
 * label row that matches the host settings entry, or a 36x36 icon target with
 * the same 12px radius as the host's own rail controls. The form is decided by
 * `footerFormFor`, not by `:only-child`, so three occupants cannot end up with
 * one labelled button and two bare icons.
 */
function renderMobileFooterAction(props: {
  wide: boolean
  control: MobileControlHandle
  locale: MobileControlLocale
  t: ControlMessageTranslator
}): ReactElement {
  const { wide, control, locale, t } = props
  // The ref callback is re-created on every render, so a rail/wide switch
  // re-runs the seat probe against the new row shape instead of waiting for the
  // next resize; React also calls it with null while detaching.
  let seat: Element | null = null
  const attachSeat = (node: HTMLButtonElement | null): void => {
    if (node === null) {
      if (seat !== null) releaseFooterSeat(seat)
      seat = null
      return
    }
    seat = node
    attachFooterSeat(node, wide)
  }
  return createElement('button', {
    ref: attachSeat,
    'aria-expanded': control.isOpen(),
    'aria-controls': CONTROL_PANEL_ID,
    'aria-label': t('mobileAccess'),
    className: `dsh-mobile-control__trigger${wide ? '' : ' is-icon'}`,
    lang: locale,
    title: t('mobileAccess'),
    type: 'button',
    onClick: control.toggle,
  }, createElement('svg', {
    'aria-hidden': true,
    className: 'dsh-mobile-control__trigger-icon',
    focusable: false,
    width: 18,
    height: 18,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  }, createElement('rect', { x: 4, y: 1, width: 8, height: 14, rx: 2 }), createElement('path', { d: 'M7 12h2' })),
  createElement('span', { className: 'dsh-mobile-control__trigger-label' }, t('mobileAccess')))
}

/** Theme-aware desktop Mobile Access panel styles. */
export const CONTROL_STYLES = `
.dsh-mobile-control{position:fixed;z-index:1000;left:16px;bottom:112px;font:14px/1.45 system-ui;color:var(--dsw-alias-label-primary,#16181d)}
.dsh-mobile-control__panel{box-sizing:border-box;width:min(704px,calc(100vw - 32px));max-height:calc(100vh - 140px);overflow-y:auto;padding:16px;border:0;border-radius:16px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 12px 34px rgb(15 23 42 / 13%)}
/* Floating panel with dense, borderless content. */
.dsh-mobile-control{inset:auto;left:16px;bottom:112px;pointer-events:none}
.dsh-mobile-control__panel{position:relative;inset:auto;width:min(704px,calc(100vw - 32px));height:auto;max-height:calc(100vh - 140px);border:0;border-radius:16px;box-shadow:0 12px 34px rgb(15 23 42 / 13%);display:flex;flex-direction:column;overflow:hidden;pointer-events:auto;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__panel[hidden]{display:none}
.dsh-mobile-control__approval-prompt{position:fixed;z-index:1200;right:16px;bottom:16px;width:min(360px,calc(100vw - 32px));display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:14px 16px;border-radius:14px;box-shadow:0 12px 34px rgb(15 23 42 / 18%);pointer-events:auto;background:var(--dsw-alias-bg-layer-2,#fff)}
.dsh-mobile-control__approval-prompt[hidden]{display:none}
.dsh-mobile-control__approval-prompt-title{flex:1 1 100%;margin:0;font-weight:600}
.dsh-mobile-control__approval-prompt-meta{flex:1 1 100%;margin:0;font-size:12px;opacity:.72;white-space:normal}
.dsh-mobile-control__header{flex:none;margin:0;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l2,#e1e5eb)}
.dsh-mobile-control__app-downloads{flex:none;padding:8px 16px;border-bottom:1px solid var(--dsw-alias-border-l2,#e1e5eb);margin:0}
.dsh-mobile-control__btn,.dsh-mobile-control__primary,.dsh-mobile-control__secondary{min-height:32px;padding:6px 12px;border-radius:8px;font-size:12px}
.dsh-mobile-control__header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}.dsh-mobile-control__panel h2{margin:0;font-size:17px;line-height:24px}.dsh-mobile-control__header-actions{display:flex;align-items:center;gap:2px}.dsh-mobile-control__update-plugin,.dsh-mobile-control__diagnostic-entry,.dsh-mobile-control__close{display:inline-flex;align-items:center;justify-content:center;min-width:44px;height:44px;padding:0;border:0;border-radius:10px;background:transparent;color:inherit;cursor:pointer}.dsh-mobile-control__update-plugin,.dsh-mobile-control__diagnostic-entry{padding:0 8px;color:var(--dsw-alias-label-primary-bluish,#2563eb);font:650 12px/1 system-ui;white-space:nowrap}.dsh-mobile-control__update-plugin[hidden]{display:none}.dsh-mobile-control__update-plugin:disabled{cursor:wait;opacity:.55}.dsh-mobile-control__close{font-size:24px;line-height:1}.dsh-mobile-control__update-plugin:hover:not(:disabled),.dsh-mobile-control__diagnostic-entry:hover,.dsh-mobile-control__close:hover{background:var(--dsw-alias-interactive-bg-hover,#f1f3f6)}
.dsh-mobile-control__release-notice{margin:-2px 0 10px;padding:8px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-1,#eff6ff);color:var(--dsw-alias-label-primary,#1d4ed8);font-size:11px;line-height:1.45}.dsh-mobile-control__release-notice.is-error{color:var(--dsw-alias-label-primary,#dc2626);border-left:3px solid var(--dsw-alias-state-error-primary,#dc2626)}.dsh-mobile-control__release-notice[hidden]{display:none}.dsh-mobile-control__update-card{margin:0 0 10px;padding:11px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:12px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__update-card[hidden]{display:none}.dsh-mobile-control__update-card-title{margin:0 0 7px;color:var(--dsw-alias-label-primary,#16181d);font:650 13px/1.4 system-ui}.dsh-mobile-control__update-notes{display:block;box-sizing:border-box;max-height:150px;overflow-y:auto;margin:0 0 8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#e1e5eb);border-radius:9px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-secondary,#475569);white-space:pre-wrap;word-break:break-word;font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.dsh-mobile-control__update-notes[hidden]{display:none}.dsh-mobile-control__update-notice{margin:0 0 9px;padding:7px 9px;border-radius:8px;background:var(--dsw-alias-state-warn-tertiary,#fff4d6);color:var(--dsw-alias-state-warn-label,#92400e);font-size:11px;line-height:1.5}.dsh-mobile-control__update-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}.dsh-mobile-control__primary{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:40px;padding:9px 14px;border:1px solid var(--dsw-alias-label-primary-bluish,#2563eb);border-radius:10px;background:var(--dsw-alias-label-primary-bluish,#2563eb);color:#fff;font:600 12px/1.3 system-ui;cursor:pointer;touch-action:manipulation}.dsh-mobile-control__primary:hover:not(:disabled){border-color:#1d4ed8;background:#1d4ed8}.dsh-mobile-control__primary:active:not(:disabled){border-color:#1e40af;background:#1e40af}.dsh-mobile-control__primary:disabled{cursor:wait;opacity:.55}.dsh-mobile-control__primary[hidden]{display:none}.dsh-mobile-control__update-actions .dsh-mobile-control__primary,.dsh-mobile-control__update-actions .dsh-mobile-control__secondary{min-height:36px;padding:0 12px}.dsh-mobile-control__app-download{display:flex;align-items:center;justify-content:space-between;box-sizing:border-box;min-height:44px;margin:0 0 10px;padding:8px 11px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:11px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);color:var(--dsw-alias-label-primary,#16181d);font:600 12px/1.3 system-ui;text-decoration:none}.dsh-mobile-control__app-downloads{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}.dsh-mobile-control__app-downloads .dsh-mobile-control__app-download{flex:1 1 240px;margin:0}.dsh-mobile-control__app-download[hidden]{display:none}.dsh-mobile-control__app-download::after{color:var(--dsw-alias-label-primary-bluish,#2563eb);font-size:14px;content:"↗"}.dsh-mobile-control__app-download:hover{border-color:#9fb9e8;background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-layer-2,#f5f8ff));color:var(--dsw-alias-label-primary,#1d4ed8)}.dsh-mobile-control__view[hidden]{display:none}.dsh-mobile-control__intro{margin:0 0 12px;color:var(--dsw-alias-label-secondary,#606873);font-size:12px;line-height:1.55}.dsh-mobile-control__section-title{margin:0 0 8px;color:var(--dsw-alias-label-primary,#16181d);font:650 13px/1.4 system-ui}.dsh-mobile-control__details[hidden]{display:none}.dsh-mobile-control__component-status,.dsh-mobile-control__component-note{margin:0 0 10px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.55}.dsh-mobile-control__details{margin:10px 0 0;border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb);padding-top:9px}.dsh-mobile-control__details>summary{min-height:36px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:30px;cursor:pointer}.dsh-mobile-control__details-body{display:flex;flex-wrap:wrap;align-items:center;gap:7px 12px;padding:4px 0}.dsh-mobile-control__details-body p{flex:1 0 100%;margin:0;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}.dsh-mobile-control__storage{display:block;flex:1 0 100%;max-width:100%;overflow:hidden;padding:7px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f3f5f8);color:var(--dsw-alias-label-secondary,#475569);font:11px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__device-revoke:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgb(220 38 38 / 8%))}.dsh-mobile-control__field{display:flex;min-width:0;flex-direction:column;gap:5px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px}.dsh-mobile-control__field:nth-child(3),.dsh-mobile-control__field:nth-child(4){grid-column:1/-1}.dsh-mobile-control__field input{box-sizing:border-box;width:100%;min-height:44px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:16px/1.4 system-ui}
.dsh-mobile-control__lan-setup{box-sizing:border-box;margin:0 0 12px;padding:14px;border:1px solid #6f96db;border-radius:15px;background:var(--dsw-alias-bg-layer-1,#f5f8ff)}.dsh-mobile-control__lan-setup[hidden],.dsh-mobile-control__lan-setup-form[hidden]{display:none}.dsh-mobile-control__lan-setup>.dsh-mobile-control__section-title{margin-bottom:5px}.dsh-mobile-control__lan-setup>.dsh-mobile-control__intro{margin-bottom:12px}.dsh-mobile-control__lan-setup-form{display:grid;gap:9px}.dsh-mobile-control__lan-setup .dsh-mobile-control__field select{box-sizing:border-box;width:100%;min-height:44px;padding:9px 32px 9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:14px/1.4 system-ui}.dsh-mobile-control__lan-setup .dsh-mobile-control__component-note{margin:0}.dsh-mobile-control__lan-setup-actions{display:grid;grid-template-columns:1fr 1.35fr;gap:8px}.dsh-mobile-control__lan-setup-actions button{box-sizing:border-box;min-width:0;min-height:44px;padding:9px 10px;border-radius:10px;font:650 12px/1.3 system-ui;cursor:pointer}.dsh-mobile-control__lan-setup-actions button:disabled{cursor:wait;opacity:.55}.dsh-mobile-control__lan-setup>.dsh-mobile-control__status{margin:10px 0 0;line-height:1.5}.dsh-mobile-control__lan-setup>.dsh-mobile-control__status:empty{display:none}
.dsh-mobile-control__access{display:flex;align-items:baseline;gap:6px;min-width:0;margin:0 0 12px}.dsh-mobile-control__access[hidden]{display:none}.dsh-mobile-control__access-label{flex:none;color:var(--dsw-alias-label-secondary,#606873);white-space:nowrap}.dsh-mobile-control__access-label::after{content:"："}.dsh-mobile-control__access-link{min-width:0;overflow:hidden;color:var(--dsw-alias-label-primary-bluish,#2563eb);text-decoration:none;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__access-link:hover{text-decoration:underline}.dsh-mobile-control__qr{display:flex;justify-content:center;margin:0 0 12px}.dsh-mobile-control__qr[hidden]{display:none}.dsh-mobile-control__qr img{border-radius:12px;background:#fff;padding:8px}.dsh-mobile-control__qr.is-expandable{cursor:zoom-in}.dsh-mobile-control__qr.is-expandable:focus-visible{outline:3px solid var(--dsw-alias-state-business-primary,#2563eb);outline-offset:2px;border-radius:12px}
.dsh-mobile-control__status{margin:0 0 14px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#606873)}.dsh-mobile-control__status::before{display:inline-block;width:8px;height:8px;margin-right:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#98a1ad);content:""}.dsh-mobile-control__status.is-running::before{background:var(--dsw-alias-state-success-primary,#16a36a)}.dsh-mobile-control__status.is-key{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;word-break:break-all}
.dsh-mobile-control__guide{margin:0 0 14px;padding:12px;border:1px solid #6f96db;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#eff6ff)}.dsh-mobile-control__guide[hidden]{display:none}.dsh-mobile-control__guide-title{margin:0;color:var(--dsw-alias-label-primary,#172554);font:650 13px/1.45 system-ui}.dsh-mobile-control__guide-summary,.dsh-mobile-control__guide-note{margin:4px 0 0;color:var(--dsw-alias-label-secondary,#475569);font-size:12px;line-height:1.5}.dsh-mobile-control__guide-steps{margin:8px 0 0;padding-left:20px;color:var(--dsw-alias-label-primary,#1e293b);font-size:12px;line-height:1.6}.dsh-mobile-control__guide-note{color:var(--dsw-alias-label-secondary,#64748b)}.dsh-mobile-control__guide-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}.dsh-mobile-control__guide-actions button{min-width:0;min-height:44px;padding:8px;border-radius:10px;font:12px/1.25 system-ui;cursor:pointer}.dsh-mobile-control__guide-actions button:disabled{cursor:not-allowed;opacity:.45}
.dsh-mobile-control__extensions{margin:0 0 12px;color:var(--dsw-alias-label-secondary,#606873);font-size:12px}
.dsh-mobile-control__view.is-diagnostics{--dsh-diagnostic-ok:var(--dsw-alias-state-success-primary,#087454);--dsh-diagnostic-warning:var(--dsw-alias-state-warn-primary,#a35b00);--dsh-diagnostic-error:var(--dsw-alias-state-error-primary,#c62828);--dsh-diagnostic-info:var(--dsw-alias-label-secondary,#526071)}.dsh-mobile-control__diagnostic-summary{box-sizing:border-box;margin:0;padding:13px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:16px;background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__diagnostic-summary-main{display:grid;grid-template-columns:36px minmax(0,1fr);align-items:center;gap:11px}.dsh-mobile-control__diagnostic-summary-icon{position:relative;display:block;width:36px;height:36px;border-radius:50%;background:var(--dsw-alias-bg-layer-1,#e8edf3);color:var(--dsh-diagnostic-info)}.dsh-mobile-control__diagnostic-summary-icon::before,.dsh-mobile-control__diagnostic-summary-icon::after{position:absolute;content:""}.dsh-mobile-control__diagnostic-summary-body{display:flex;min-width:0;flex-direction:column;gap:2px}.dsh-mobile-control__diagnostic-summary-body strong{font-size:13px;line-height:1.35}.dsh-mobile-control__diagnostic-summary-body span{color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}.dsh-mobile-control__diagnostic-summary-meta{display:block;margin-top:11px;padding-top:9px;border-top:1px solid var(--dsw-alias-border-l2,#dbe1e8);color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.45}.dsh-mobile-control__diagnostic-summary.is-ok .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-success-tertiary,#e6f7f0);color:var(--dsh-diagnostic-ok)}.dsh-mobile-control__diagnostic-summary.is-ok .dsh-mobile-control__diagnostic-summary-icon::before{top:10px;left:10px;width:13px;height:7px;border-bottom:2px solid currentColor;border-left:2px solid currentColor;transform:rotate(-45deg)}.dsh-mobile-control__diagnostic-summary.is-attention .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-warn-tertiary,#fff4dc);color:var(--dsh-diagnostic-warning)}.dsh-mobile-control__diagnostic-summary.is-error .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-error-secondary,#fdecec);color:var(--dsh-diagnostic-error)}.dsh-mobile-control__diagnostic-summary.is-attention .dsh-mobile-control__diagnostic-summary-icon::before,.dsh-mobile-control__diagnostic-summary.is-error .dsh-mobile-control__diagnostic-summary-icon::before{top:8px;left:17px;width:2px;height:13px;border-radius:2px;background:currentColor}.dsh-mobile-control__diagnostic-summary.is-attention .dsh-mobile-control__diagnostic-summary-icon::after,.dsh-mobile-control__diagnostic-summary.is-error .dsh-mobile-control__diagnostic-summary-icon::after{bottom:8px;left:17px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-summary.is-running .dsh-mobile-control__diagnostic-summary-icon{background:var(--dsw-alias-state-business-tertiary,#e8f0ff);color:var(--dsw-alias-label-primary-bluish,#2563eb)}.dsh-mobile-control__diagnostic-summary.is-running .dsh-mobile-control__diagnostic-summary-icon::before{inset:9px;border:2px solid rgb(37 99 235 / 24%);border-top-color:currentColor;border-radius:50%;animation:dsh-diagnostic-spin .8s linear infinite}
.dsh-mobile-control__diagnostic-summary.is-idle .dsh-mobile-control__diagnostic-summary-icon::before{top:8px;left:17px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-summary.is-idle .dsh-mobile-control__diagnostic-summary-icon::after{top:13px;left:17px;width:2px;height:11px;border-radius:2px;background:currentColor}
.dsh-mobile-control__diagnostic-toolbar{display:grid;grid-template-columns:1fr;gap:8px;margin-top:10px}.dsh-mobile-control__diagnostic-toolbar.has-report{grid-template-columns:1fr 1fr}.dsh-mobile-control__diagnostic-run,.dsh-mobile-control__diagnostic-copy{box-sizing:border-box;width:100%;min-height:44px;padding:9px 10px;border-radius:11px;font:650 12px/1.3 system-ui;cursor:pointer;touch-action:manipulation}.dsh-mobile-control__diagnostic-copy[hidden]{display:none}.dsh-mobile-control__diagnostic-run:disabled{cursor:wait;opacity:.58}.dsh-mobile-control__diagnostic-feedback{margin:8px 0 0;padding:8px 10px;border-radius:9px;background:var(--dsw-alias-state-business-tertiary,#eff6ff);color:var(--dsw-alias-label-primary,#1d4ed8);font-size:11px;line-height:1.45}.dsh-mobile-control__diagnostic-feedback[hidden]{display:none}
.dsh-mobile-control__diagnostic-checks{display:grid;gap:12px;margin-top:12px;animation:dsh-diagnostic-reveal 160ms ease-out both}.dsh-mobile-control__diagnostic-checks[hidden]{display:none}.dsh-mobile-control__diagnostic-group{overflow:hidden;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__diagnostic-group-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 11px;border-bottom:1px solid var(--dsw-alias-border-l2,#e1e5eb);background:var(--dsw-alias-bg-layer-1,#f8fafc)}.dsh-mobile-control__diagnostic-group-header h3{margin:0;font:650 11px/1.4 system-ui}.dsh-mobile-control__diagnostic-group-header span{color:var(--dsw-alias-label-secondary,#606873);font-size:11px}.dsh-mobile-control__diagnostic-list{display:flex;flex-direction:column}.dsh-mobile-control__diagnostic-check{display:grid;grid-template-columns:26px minmax(0,1fr);gap:9px;padding:11px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__diagnostic-check + .dsh-mobile-control__diagnostic-check{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__diagnostic-marker{position:relative;width:26px;height:26px;border-radius:50%;background:var(--dsw-alias-bg-layer-1,#edf1f5);color:var(--dsh-diagnostic-info)}.dsh-mobile-control__diagnostic-marker::before,.dsh-mobile-control__diagnostic-marker::after{position:absolute;content:""}.dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-marker{background:var(--dsw-alias-state-success-tertiary,#e6f7f0);color:var(--dsh-diagnostic-ok)}.dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-marker::before{top:7px;left:7px;width:9px;height:5px;border-bottom:1.8px solid currentColor;border-left:1.8px solid currentColor;transform:rotate(-45deg)}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-marker{background:var(--dsw-alias-state-warn-tertiary,#fff4dc);color:var(--dsh-diagnostic-warning)}.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-marker{background:var(--dsw-alias-state-error-secondary,#fdecec);color:var(--dsh-diagnostic-error)}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-marker::before,.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-marker::before{top:6px;left:12px;width:2px;height:9px;border-radius:2px;background:currentColor}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-marker::after,.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-marker::after{bottom:6px;left:12px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-check.is-info .dsh-mobile-control__diagnostic-marker::before{top:6px;left:12px;width:2px;height:2px;border-radius:50%;background:currentColor}.dsh-mobile-control__diagnostic-check.is-info .dsh-mobile-control__diagnostic-marker::after{top:10px;left:12px;width:2px;height:9px;border-radius:2px;background:currentColor}.dsh-mobile-control__diagnostic-check-body{min-width:0}.dsh-mobile-control__diagnostic-check-header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}.dsh-mobile-control__diagnostic-check-header strong{min-width:0;font-size:12px;line-height:1.4}.dsh-mobile-control__diagnostic-badge{flex:none;padding:2px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-1,#edf1f5);color:var(--dsh-diagnostic-info);font:650 11px/1.3 system-ui}.dsh-mobile-control__diagnostic-check.is-ok .dsh-mobile-control__diagnostic-badge{background:var(--dsw-alias-state-success-tertiary,#e6f7f0);color:var(--dsh-diagnostic-ok)}.dsh-mobile-control__diagnostic-check.is-warning .dsh-mobile-control__diagnostic-badge{background:var(--dsw-alias-state-warn-tertiary,#fff4dc);color:var(--dsh-diagnostic-warning)}.dsh-mobile-control__diagnostic-check.is-error .dsh-mobile-control__diagnostic-badge{background:var(--dsw-alias-state-error-secondary,#fdecec);color:var(--dsh-diagnostic-error)}.dsh-mobile-control__diagnostic-check p{margin:4px 0 0;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5;overflow-wrap:anywhere}.dsh-mobile-control__diagnostic-check .dsh-mobile-control__diagnostic-action{margin-top:7px;padding:7px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f8fafc);color:var(--dsw-alias-label-primary,#16181d)}.dsh-mobile-control__diagnostic-action span{display:inline-block;margin-right:6px;color:var(--dsw-alias-label-primary-bluish,#2563eb);font-weight:700}.dsh-mobile-control__diagnostic-details{margin-top:12px}.dsh-mobile-control__diagnostic-details[hidden]{display:none}.dsh-mobile-control__diagnostic-details>summary{box-sizing:border-box;min-height:44px;line-height:44px}.dsh-mobile-control__diagnostic-report{box-sizing:border-box;max-height:220px;margin:4px 0 0;overflow:auto;padding:10px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#f3f5f8);color:var(--dsw-alias-label-secondary,#606873);font:11px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.dsh-mobile-control__diagnostic-checks{transition:opacity 150ms ease}.dsh-mobile-control__diagnostic-checks.is-refreshing{opacity:.52}
@keyframes dsh-diagnostic-spin{to{transform:rotate(360deg)}}@keyframes dsh-diagnostic-reveal{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
.dsh-mobile-control__actions{display:flex;flex-wrap:nowrap;gap:6px}.dsh-mobile-control__actions[hidden],.dsh-mobile-control__manage-row[hidden]{display:none}.dsh-mobile-control__actions button{flex:1 1 0;min-width:0;min-height:44px;padding:8px 4px;border-radius:10px;font:12px/1.2 system-ui;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dsh-mobile-control__secondary{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-height:40px;padding:9px 14px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:transparent;color:inherit;font:600 12px/1.3 system-ui;cursor:pointer;touch-action:manipulation}.dsh-mobile-control__secondary:hover:not(:disabled){border-color:#6f96db;background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-layer-1,#f8fbff))}.dsh-mobile-control__secondary:disabled{cursor:wait;opacity:.55}.dsh-mobile-control__secondary[hidden]{display:none}.dsh-mobile-control__primary{border:1px solid #2563eb;background:#2563eb;color:#fff}.dsh-mobile-control__actions button:disabled{cursor:not-allowed;opacity:.45}
.dsh-mobile-control button:focus-visible,.dsh-mobile-control a:focus-visible,.dsh-mobile-control input:focus-visible,.dsh-mobile-control select:focus-visible,.dsh-mobile-control summary:focus-visible{outline:3px solid rgb(37 99 235 / 28%);outline-offset:2px}
/* Footer seat, capacity contract v1 (src/footer-form.ts): a 42px label row that
   matches the DSH settings entry, or a 36x36 icon target with the same 12px
   radius as the host's rail controls. The seat counts its peers rather than
   relying on :only-child, and neighbours keep a symmetric 4px 2px margin because
   the host .footerActions row provides no gap and no inline padding. */
.dsh-mobile-control__trigger{box-sizing:border-box;flex:1 1 auto;display:flex;align-items:center;justify-content:flex-start;gap:var(--dsh-sidebar-label-gap,6px);width:100%;height:42px;margin:4px 2px;padding:0 calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));border:0;border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-md,12px);background-color:transparent;color:var(--dsw-alias-label-primary,#16181d);font-family:inherit;font-size:14px;line-height:22px;cursor:pointer;overflow:hidden}.dsh-mobile-control__trigger.is-shared{flex:0 0 auto;width:auto;max-width:100%}.dsh-mobile-control__trigger:hover{background-color:var(--dsw-alias-interactive-bg-hover,#f1f3f6)}.dsh-mobile-control__trigger:active,.dsh-mobile-control__trigger[aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-active,#e8ebf0)}.dsh-mobile-control .dsh-mobile-control__trigger:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,currentColor));outline-offset:-2px}.dsh-mobile-control__trigger.is-icon{flex:0 0 auto;width:36px;min-width:36px;height:36px;margin:4px 2px;padding:0;justify-content:center;gap:0;border-inline:0;border-radius:var(--dsw-radius-md,12px)}.dsh-mobile-control__trigger.is-icon>.dsh-mobile-control__trigger-label{display:none}.dsh-mobile-control__trigger-icon{display:block;flex:none;width:16px;height:16px}.dsh-mobile-control__trigger.is-icon>.dsh-mobile-control__trigger-icon{width:18px;height:18px}.dsh-mobile-control__trigger-label{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.dsh-mobile-control__manage.is-danger{border-color:var(--dsw-alias-state-error-primary,#dc2626);color:var(--dsw-alias-label-primary,#dc2626)}
.dsh-mobile-control__directory-status{margin:0 0 12px;padding:12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}
.dsh-mobile-control__directory-phase,.dsh-mobile-control__directory-hint,.dsh-mobile-control__directory-reason{display:block}
.dsh-mobile-control__directory-phase{font:650 13px/1.4 system-ui}
.dsh-mobile-control__directory-hint{margin-top:2px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.45}
.dsh-mobile-control__directory-reason{margin-top:2px;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.45;overflow-wrap:anywhere}
.dsh-mobile-control__directory-hint[hidden],.dsh-mobile-control__directory-reason[hidden]{display:none}
.dsh-mobile-control__directory-fields{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:8px 0 0}
.dsh-mobile-control__directory-fields dt{color:var(--dsw-alias-label-secondary,#606873);font-size:11px;line-height:1.5}
.dsh-mobile-control__directory-fields dd{margin:0;font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.dsh-mobile-control__directory-rename{display:flex;gap:8px;margin:0 0 8px}
.dsh-mobile-control__directory-rename-input{flex:1 1 0;min-width:0;box-sizing:border-box;min-height:40px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:13px/1.4 system-ui}
.dsh-mobile-control__directory-rename .dsh-mobile-control__secondary{flex:none;min-height:40px}
.dsh-mobile-control__view.is-directory .dsh-mobile-control__manage-row{margin:0 0 14px}
.dsh-mobile-control__device.is-approval{flex-wrap:wrap}
.dsh-mobile-control__device.is-approval .dsh-mobile-control__device-label{flex:1 1 100%;white-space:normal;font-weight:600}
.dsh-mobile-control__device.is-approval .dsh-mobile-control__device-meta{flex:1 1 0;white-space:normal}
.dsh-mobile-control__device.is-approval button{flex:none;min-width:56px;min-height:36px}
.dsh-mobile-control__diagnostic-feedback.is-error{background:var(--dsw-alias-interactive-bg-hover-danger,rgb(220 38 38 / 8%));color:var(--dsw-alias-state-error-primary,#b91c1c)}
.dsh-mobile-control__manage-row{display:flex;justify-content:space-between;gap:8px;margin-top:10px}.dsh-mobile-control__manage{flex:1 1 0;min-width:0;min-height:36px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:transparent;color:inherit;font:12px/1.3 system-ui;cursor:pointer}.dsh-mobile-control__devices{margin-top:10px;border:1px solid var(--dsw-alias-border-l2,#e1e5eb);border-radius:10px;padding:8px;max-height:220px;overflow-y:auto}.dsh-mobile-control__device-empty{color:var(--dsw-alias-label-secondary,#606873);font-size:12px;margin:0}.dsh-mobile-control__device{display:flex;align-items:center;gap:8px;padding:6px 2px}.dsh-mobile-control__device + .dsh-mobile-control__device{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__device-label{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.dsh-mobile-control__device-meta{flex:none;color:var(--dsw-alias-label-secondary,#606873);font-size:11px;white-space:nowrap}.dsh-mobile-control__device-revoke{flex:none;min-height:36px;padding:4px 8px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#dc2626);font:12px/1.2 system-ui;cursor:pointer}.dsh-mobile-control__ws-paths{margin:10px 0 0;padding:12px;border:1px solid var(--dsw-alias-border-l2,#dbe1e8);border-radius:13px;background:var(--dsw-alias-bg-layer-2,#fff)}.dsh-mobile-control__ws-paths-list{margin:0 0 8px;padding:0;list-style:none}.dsh-mobile-control__ws-paths-empty{color:var(--dsw-alias-label-secondary,#606873);font-size:12px}.dsh-mobile-control__ws-paths-item{display:flex;align-items:center;gap:8px;padding:6px 0}.dsh-mobile-control__ws-paths-item + .dsh-mobile-control__ws-paths-item{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__ws-paths-item code{flex:1 1 0;min-width:0;overflow:hidden;font:11px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;text-overflow:ellipsis;white-space:nowrap}.dsh-mobile-control__ws-paths-remove{flex:none;min-height:36px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:8px;background:transparent;color:inherit;font:12px/1.2 system-ui;cursor:pointer}.dsh-mobile-control__trigger,.dsh-mobile-control__diagnostic-entry{position:relative}.dsh-mobile-control__ws-dot{position:absolute;top:2px;right:2px;z-index:1;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:var(--dsw-alias-state-error-primary,#dc2626);color:#fff;font:650 11px/16px system-ui;text-align:center;cursor:pointer}.dsh-mobile-control__ws-dot::after{content:'';position:absolute;inset:-5px}.dsh-mobile-control__ws-sr-status{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}.dsh-mobile-control__ws-paths-row{display:flex;gap:8px}.dsh-mobile-control__ws-paths-row .dsh-mobile-control__primary{width:auto;flex:none;padding:9px 14px;border-radius:10px}.dsh-mobile-control__ws-paths-group{padding:6px 0}.dsh-mobile-control__ws-paths-group + .dsh-mobile-control__ws-paths-group{border-top:1px solid var(--dsw-alias-border-l2,#e1e5eb)}.dsh-mobile-control__ws-paths-group-head{display:flex;align-items:center;gap:8px}.dsh-mobile-control__ws-count{flex:none;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-state-business-tertiary,#e8f0ff);color:var(--dsw-alias-label-primary,#1d4ed8);font:650 11px/1.6 system-ui}.dsh-mobile-control__ws-paths-item.is-child{padding-left:12px}.dsh-mobile-control__ws-paths-group-head .dsh-mobile-control__primary,.dsh-mobile-control__ws-paths-item .dsh-mobile-control__primary{width:auto;flex:none;min-height:36px;padding:6px 12px;border-radius:10px}.dsh-mobile-control__ws-paths-row input{flex:1 1 0;min-width:0;box-sizing:border-box;min-height:44px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font:16px/1.4 system-ui}.dsh-mobile-control__ws-paths-row button{flex:none}.dsh-mobile-control__ws-paths-detected-title{margin:0 0 2px;font:600 12px/1.4 system-ui}.dsh-mobile-control__ws-paths-advanced{margin-top:8px}.dsh-mobile-control__ws-paths-advanced summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#606873);font:12px/1.4 system-ui;user-select:none}.dsh-mobile-control__ws-paths-advanced summary:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,currentColor);outline-offset:2px;border-radius:4px}.dsh-mobile-control__ws-paths-advanced[open] summary{margin-bottom:6px}.dsh-mobile-control__ws-paths-advanced .dsh-mobile-control__status{margin:6px 0 0}@media (prefers-reduced-motion:reduce){.dsh-mobile-control__diagnostic-summary.is-running .dsh-mobile-control__diagnostic-summary-icon::before,.dsh-mobile-control__diagnostic-checks{animation:none}}
.dsh-mobile-control__view{flex:1;min-height:0;overflow-y:auto}
.dsh-mobile-control__view.is-diagnostics,.dsh-mobile-control__view.is-devices{padding:14px 20px}
.dsh-mobile-control__view.is-devices .dsh-mobile-control__devices{max-height:none;margin-top:0}
.dsh-mobile-control__actions button{white-space:normal;overflow:visible;text-overflow:clip;line-height:1.25;height:auto;padding-top:8px;padding-bottom:8px;word-break:break-word}
.dsh-mobile-control__qr-placeholder{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:192px;height:192px;padding:12px;border:1px dashed var(--dsw-alias-border-l2,#dbe1e8);border-radius:12px;color:var(--dsw-alias-label-secondary,#606873);font-size:12px;line-height:1.5;text-align:center}.dsh-mobile-control__lan-setup .dsh-mobile-control__actions{margin-top:12px}
.dsh-mobile-control__lan-setup{border:0;border-radius:0;background:transparent;padding:0;margin:0 0 12px}
.dsh-mobile-control__ws-paths{border:0;border-radius:0;background:transparent;padding:0;margin:10px 0 0}
.dsh-mobile-control__app-downloads{display:flex;gap:8px;padding:6px 16px;border-bottom:1px solid var(--dsw-alias-border-l2,#e1e5eb)}
.dsh-mobile-control__app-download{flex:1 1 0;display:flex;align-items:center;justify-content:space-between;gap:6px;box-sizing:border-box;min-height:34px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l3,#cfd5dd);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#16181d);font-size:12px;text-decoration:none;white-space:normal}
.dsh-mobile-control__devices{border:0;border-radius:0;padding:0;margin:0;background:transparent;max-height:none}
`

interface MobilePushEntryRuntime {
  readonly page: Document
  readonly view: Window
  readonly api?: MobilePushBrowserApi
  readonly environment?: MobilePushEnvironment
  /** Optional notice sink for isolated tests; production uses the accessible page notice. */
  readonly notify?: (key: 'session-unavailable' | 'session-resolved') => void
}

/** Resolve safe, locale-owned copy for tap-navigation results. */
export function mobilePushNavigationNotice(locale: MobileControlLocale, key: 'session-unavailable' | 'session-resolved'): string {
  const messages: Record<MobileControlLocale, Record<typeof key, string>> = {
    en: { 'session-unavailable': 'This conversation is no longer available.', 'session-resolved': 'Opened the conversation.' },
    it: { 'session-unavailable': 'Questa conversazione non è più disponibile.', 'session-resolved': 'Conversazione aperta.' },
    zh: { 'session-unavailable': '此会话已不可用。', 'session-resolved': '已打开会话。' },
  }
  return messages[locale][key]
}

function showMobilePushNavigationNotice(page: Document, view: Window, key: 'session-unavailable' | 'session-resolved'): void {
  const node = page.createElement('div')
  node.className = 'dsh-mobile-push-navigation-notice'
  node.setAttribute('role', 'status')
  node.setAttribute('aria-live', 'polite')
  node.lang = selectedMobileControlLocale()
  node.textContent = mobilePushNavigationNotice(selectedMobileControlLocale(), key)
  node.style.cssText = 'position:fixed;z-index:1201;left:50%;bottom:max(24px,env(safe-area-inset-bottom));transform:translateX(-50%);max-width:calc(100vw - 32px);padding:10px 16px;border-radius:12px;background:var(--dsw-alias-bg-layer-3,#20242b);color:var(--dsw-alias-label-primary,#fff);font:14px/1.45 system-ui,sans-serif;box-shadow:0 8px 24px #0003;pointer-events:none'
  page.body.append(node)
  view.setTimeout(() => node.remove(), 3_000)
}

/** Consume the Android background service's opaque Session route on cold or warm launch. */
export function installTaskNotificationNavigation(ctx: ClientContext, page: Document, view: Window): () => void {
  if (view.__DSH_MOBILE_FRONTEND__ !== 'dedicated' || ctx.inject === undefined) return () => undefined
  const pending = new URLSearchParams(view.location.search).get('dsh-session')
  if (pending === null) return () => undefined
  let closed = false
  let removeNavigation: (() => void) | undefined
  const fiber = ctx.inject(mobilePushNavigationServices, navigationContext => {
    if (closed) return () => undefined
    const reference = new URLSearchParams(view.location.search).get('dsh-session')
    if (reference === null) return () => undefined
    const remove = installPushNavigation(navigationContext as unknown as Parameters<typeof installPushNavigation>[0], {
      parameter: 'dsh-session',
      resolve: async value => {
        const sessionId = decodeTaskNotificationNavigate(value)
        return sessionId === undefined ? undefined : { sessionId, interaction: 'current' }
      },
      notify: key => {
        if (key === 'session-unavailable' || key === 'session-resolved') {
          showMobilePushNavigationNotice(page, view, key)
        }
      },
      browser: { location: view.location, history: view.history },
    })
    removeNavigation = remove
    return () => {
      if (removeNavigation === remove) removeNavigation = undefined
      remove()
    }
  })
  return () => {
    if (closed) return
    closed = true
    removeNavigation?.()
    removeNavigation = undefined
    void fiber.dispose()
  }
}

/**
 * Open a Session in the live page from an Android notification tap. The App calls this through
 * `window.__dshMobileOpenSession` instead of reloading the document; returning false asks the App
 * to fall back to a route navigation (for example while the page is still booting).
 */
export function installNativeNotificationNavigation(ctx: ClientContext, view: Window): () => void {
  if (view.__DSH_MOBILE_FRONTEND__ !== 'dedicated' || ctx.inject === undefined) return () => undefined
  let closed = false
  const target = view as unknown as { __dshMobileOpenSession?: (route: unknown) => boolean }
  const fiber = ctx.inject(mobilePushNavigationServices, navigationContext => {
    if (closed) return () => undefined
    const context = navigationContext as unknown as {
      readonly uiWorkspace?: { openSession(sessionId: string): void }
      readonly sessions?: { readonly list: { getSnapshot(): { readonly phase: string; readonly ids: readonly string[] } } }
    }
    const open = (route: unknown): boolean => {
      if (closed || typeof route !== 'string') return false
      const sessionId = sessionIdFromNotificationRoute(route)
      if (sessionId === undefined) return false
      const workspace = context.uiWorkspace
      if (workspace === undefined || typeof workspace.openSession !== 'function') return false
      const sessions = context.sessions?.list.getSnapshot()
      if (sessions !== undefined && sessions.phase === 'ready' && !sessions.ids.includes(sessionId)) return false
      try {
        workspace.openSession(sessionId)
        return true
      } catch {
        return false
      }
    }
    target.__dshMobileOpenSession = open
    return () => {
      if (target.__dshMobileOpenSession === open) delete target.__dshMobileOpenSession
    }
  })
  return () => {
    if (closed) return
    closed = true
    delete target.__dshMobileOpenSession
    void fiber.dispose()
  }
}

/** Own the browser-only push controller, settings row, and optional authenticated tap navigation. */
export function installMobilePushBrowserClient(ctx: ClientContext, runtime: MobilePushEntryRuntime): () => void {
  const { page, view } = runtime
  if (view.__DSH_MOBILE_FRONTEND__ !== 'dedicated' || view.__DSH_MOBILE_NATIVE__ !== undefined
    || page.querySelector('meta[name="dsh-mobile-gateway"][content="authenticated"]') === null) return () => undefined

  const api = runtime.api ?? createMobilePushBrowserApi(mobileRequest)
  const controller = createMobilePushController(api, runtime.environment ?? browserPushEnvironment(view))
  controller.start()
  const removeSettings = ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'dsh-mobile-push-browser', order: 120,
  }, () => createElement(MobilePushSettings, { controller, locale: selectedMobileControlLocale() })))

  const refresh = (): void => { controller.refresh() }
  const onVisible = (): void => { if (page.visibilityState === 'visible') refresh() }
  view.addEventListener('focus', refresh)
  page.addEventListener('visibilitychange', onVisible)
  const connection = ctx.get('connection')
  const unbindConnection = connection?.state?.subscribe(() => {
    if (connection.state?.getSnapshot() === 'connected') refresh()
  }) ?? (() => undefined)

  // The tap consumer follows the public navigation services through a scoped
  // child lifecycle: on a cold load the plugin activates with `slots` before
  // sessions/workspaces/uiWorkspace are provided, and a plain effect never
  // re-runs, so a one-shot availability check would silently drop every
  // reference-carrying cold load. The child activates once all three services
  // are active, disposes on provider loss or plugin teardown, and re-runs on
  // re-provision; each activation re-checks the one-time reference so a
  // consumed URL can never resolve or notify twice.
  let removeNavigation: () => void = () => undefined
  let disposeNavigationLifecycle: () => void = () => undefined
  const reference = new URLSearchParams(view.location.search).get('mobile-push')
  if (reference !== null && reference !== '' && ctx.inject !== undefined) {
    let navigationClosed = false
    const navigationFiber = ctx.inject(mobilePushNavigationServices, navigationContext => {
      if (navigationClosed) return () => undefined
      const pending = new URLSearchParams(view.location.search).get('mobile-push')
      if (pending === null || pending === '') return () => undefined
      const remove = installPushNavigation(navigationContext as unknown as Parameters<typeof installPushNavigation>[0], {
        resolve: value => api.resolve(value),
        notify: key => {
          if (key !== 'session-unavailable' && key !== 'session-resolved') return
          if (runtime.notify) runtime.notify(key)
          else showMobilePushNavigationNotice(page, view, key)
        },
        browser: { location: view.location, history: view.history },
      })
      removeNavigation = remove
      return () => {
        if (removeNavigation === remove) removeNavigation = () => undefined
        remove()
      }
    })
    disposeNavigationLifecycle = () => {
      if (navigationClosed) return
      navigationClosed = true
      removeNavigation()
      void navigationFiber.dispose()
    }
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    view.removeEventListener('focus', refresh)
    page.removeEventListener('visibilitychange', onVisible)
    unbindConnection()
    disposeNavigationLifecycle()
    removeSettings()
    controller.stop()
  }
}

/**
 * Register the session-prefetch opt-in on every dedicated Mobile page, including the Android
 * App webview. The row used to live inside the browser-push installer, which returns early when
 * the native bridge exists, so App users never saw the switch for a layout-side feature they use.
 */
export function installSessionPrefetchSettings(ctx: ClientContext, view: Window): () => void {
  if (view.__DSH_MOBILE_FRONTEND__ !== 'dedicated') return () => undefined
  return ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'dsh-mobile-session-prefetch', order: SESSION_PREFETCH_SETTINGS_ORDER,
  }, () => createElement(SessionPrefetchSettings, { locale: selectedMobileControlLocale() })))
}

/** Mount the desktop control or mobile feature enhancements. */
export function apply(ctx: ClientContext): void {
  let gatewayRejectionSink: ((status: number) => void) | undefined
  let retryRecovery: (() => boolean) | undefined
  let refreshCustomization: (() => void) | undefined
  ctx.effect(() => installMobileUiLocalePersistence(document, window), 'dsh-mobile: browser UI locale persistence')

  ctx.effect(() => {
    if (window.__DSH_MOBILE_FRONTEND__ !== 'dedicated') return
    const connection = ctx.get('connection')
    if (connection !== undefined) return trustAuthenticatedGatewayConnection(connection)
  }, 'dsh-mobile: authenticated gateway client trust')

  ctx.effect(() => {
    const gatewayPage = document.querySelector('meta[name="dsh-mobile-gateway"][content="authenticated"]') !== null
    if (!ownsMobileCustomization(gatewayPage, window.__DSH_MOBILE_FRONTEND__)) return
    let ownedRejection: ((status: number) => void) | undefined
    const recovery = installMobileConnectionRecovery(
      () => ctx.get('connection'), window, document,
      (rejected, retry) => { ownedRejection = rejected; gatewayRejectionSink = rejected; retryRecovery = retry },
      () => { refreshCustomization?.() },
      // Visibility can start a refresh before the live transport has reconnected.
      () => { refreshCustomization?.() },
    )
    if (recovery === undefined) { gatewayRejectionSink = undefined; retryRecovery = undefined; return }
    return () => {
      if (gatewayRejectionSink === ownedRejection) { gatewayRejectionSink = undefined; retryRecovery = undefined }
      return recovery()
    }
  }, 'dsh-mobile: connection recovery')

  ctx.effect(() => installMobilePushBrowserClient(ctx, { page: document, view: window }), 'dsh-mobile: authenticated browser push lifecycle')
  ctx.effect(() => installTaskNotificationNavigation(ctx, document, window), 'dsh-mobile: native task notification navigation')
  ctx.effect(() => installNativeNotificationNavigation(ctx, window), 'dsh-mobile: in-page notification navigation')
  ctx.effect(() => installSessionPrefetchSettings(ctx, window), 'dsh-mobile: session prefetch settings')

  ctx.effect(() => {
    const desktopAdmin = isDesktopAdminSurface(location.hostname, location.search, window.__DSH_MOBILE_FRONTEND__, location.protocol)
    const gatewayCustomization = ownsMobileCustomization(document.querySelector('meta[name="dsh-mobile-gateway"][content="authenticated"]') !== null, window.__DSH_MOBILE_FRONTEND__)
    const style = element('style'); style.dataset.plugin = 'dsh-mobile'; style.textContent = desktopAdmin
      ? CONTROL_STYLES
      : NATIVE_MOBILE_STYLES
    style.textContent += CLIENT_MODULE_STYLES
    document.head.append(style)
    const removeCustom = !desktopAdmin || gatewayCustomization ? installCustomAssets({
      rejected: status => { gatewayRejectionSink?.(status) },
      retry: () => retryRecovery?.() ?? false,
      registerRefresh: refresh => {
        refreshCustomization = refresh
        return () => { if (refreshCustomization === refresh) refreshCustomization = undefined }
      },
    }) : () => undefined
    const removeVoiceSession = installVoiceSession(!desktopAdmin)
    const removeDraftTransfer = !desktopAdmin && document.querySelector('meta[name="dsh-mobile-gateway"][content="authenticated"]') !== null
      ? installDraftTransfer(ctx, window, document) : () => undefined
    const removeModuleSettings = ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item', id: 'dsh-mobile-client-modules', order: 120,
    }, () => createElement(ClientModuleSettingsRow, { scope: desktopAdmin ? 'computer' : 'device', locale: selectedMobileControlLocale() })))
    if (!desktopAdmin) {
      const localFont = installMobileFontPreference()
      const removeSettingsAction = ctx.slots.inject('settings.general.item', () => {
        const removeFontSize = ctx.slots.register({
          name: 'settings.general.item', id: 'font-size', order: 11, priority: -1,
        }, () => createElement(MobileFontSizeRow, { preference: localFont.preference, locale: selectedMobileControlLocale() }))
        const removeComposerCollapse = ctx.slots.register({
          name: 'settings.general.item', id: 'dsh-mobile-composer-collapse', order: COMPOSER_COLLAPSE_SETTINGS_ORDER,
        }, () => createElement(ComposerCollapseSettings, { locale: selectedMobileControlLocale() }))
        const removeDisplayScale = ctx.slots.register({
          name: 'settings.general.item', id: 'dsh-mobile-display-scale', order: 12,
        }, () => createElement(MobileDisplayScaleRow, { locale: selectedMobileControlLocale() }))
        const removeSwitchComputer = ctx.slots.register({
          name: 'settings.general.item',
          id: 'dsh-mobile-switch-computer',
          order: 100,
        }, MobileSwitchComputerRow)
        const removeTaskNotifications = ctx.slots.register({
          name: 'settings.general.item',
          id: 'dsh-mobile-task-notifications',
          order: 110,
        }, MobileTaskNotificationRow)
        const removeBackgroundNotifications = ctx.slots.register({
          name: 'settings.general.item',
          id: 'dsh-mobile-background-notifications',
          order: 111,
        }, MobileBackgroundNotificationRow)
        return () => {
          removeBackgroundNotifications()
          removeTaskNotifications()
          removeSwitchComputer()
          removeDisplayScale()
          removeComposerCollapse()
          removeFontSize()
        }
      })
      let viewerServices: ViewerServices | undefined
      const viewerFiber = window.__DSH_MOBILE_FRONTEND__ === 'dedicated' && gatewayCustomization
        ? ctx.inject?.(['sidebarRight', 'remote', 'remote.workspaceFiles', 'connection'] as const, services => {
          viewerServices = services
          return () => { if (viewerServices === services) viewerServices = undefined }
        }) : undefined
      const removeSurface = installDshLanguageBoundSurface(() => installNativeMobileSurface({
        getLayout: () => ctx.get('layout'),
        getSidebarRight: () => ctx.get('sidebarRight'),
        getViewerServices: () => viewerServices,
      }))
      // The dedicated page owns its directory flow only when DSH's own picker
      // cannot serve a remote browser: the desktop composition keeps DSH's
      // adaptive picker (a native OS chooser there), which no remote browser
      // can reach. When DSH resolved the browse interaction, its own web
      // implementation already fills these slots, and shadowing it would take
      // away the upstream folder creation.
      const removeDirectoryPicker = window.__DSH_MOBILE_FRONTEND__ === 'dedicated'
        && !hasUpstreamBrowsePicker(window)
        ? installMobileDirectoryPicker(ctx, document) : () => Promise.resolve()
      return async () => {
        // Start the picker removal synchronously so no new flow can open, but run
        // the existing teardown in the tick it always used. Awaiting the picker
        // first would defer composer and queued native-call cancellation to a later
        // microtask, letting an already-disposed owner reach the device
        // (smoke:voice-session asserts a cancelled call must not).
        const removal = removeDirectoryPicker()
        try {
          disposeClientModuleDialogs(); removeModuleSettings(); removeSettingsAction(); removeCustom(); removeSurface(); viewerFiber?.dispose(); removeVoiceSession(); removeDraftTransfer(); localFont.dispose(); style.remove()
        } finally { await removal }
      }
    }
    const removeControl = installDshLanguageBoundSurface(() => {
      const control = installControl(ctx)
      const triggerLocale = selectedMobileControlLocale()
      const t = controlTranslator(triggerLocale)
      const disposeSlot = ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register<{ wide: boolean }>(
        { name: 'sidebar.footer.action', id: 'dsh-mobile', order: 40 },
        ({ wide }) => renderMobileFooterAction({ wide, control, locale: triggerLocale, t }),
      ))
      return () => { disposeSlot(); control.remove() }
    })
    return () => { disposeClientModuleDialogs(); removeModuleSettings(); removeControl(); removeCustom(); removeVoiceSession(); removeDraftTransfer(); style.remove() }
  }, 'dsh-mobile: stock mobile adaptation and local control')
}

/** Client services required by the mobile adaptation. */
export const inject: readonly string[] = ['slots']
