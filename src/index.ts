/**
 * Authenticated LAN gateway for the existing DSH Web application. The ordinary
 * Web listener remains loopback-only; this package owns pairing and the only
 * listener intended for phones.
 */
export { AccessController, AccessError, BoundedRateLimiter } from './access.js'
export type {
  AccessControllerOptions,
  DeviceProbeResult,
  DeviceSummary,
  PairingResult,
  RenewalResult,
  SessionAuthorization,
  SessionEndReason,
} from './access.js'
export { Config, parseControlFile, parseGatewayConfig } from './config.js'
export { ClientModulePreferenceStore } from './client-module-preferences.js'
export type { ClientModuleEntry, ClientModulePreferenceView, ClientModulePreferenceSelection } from './client-module-preferences.js'
export type {
  DisabledTlsConfig,
  PluginConfig,
  ProvidedTlsConfig,
  ResolvedGatewayConfig,
  TlsConfig,
} from './config.js'
export {
  JsonMobileAccessControlStore,
  MobileAccessGatewayController,
  parseMobileAccessControlState,
} from './control.js'
export type {
  MobileAccessControlState,
  MobileAccessControlStore,
  MobileAccessRuntime,
} from './control.js'
export { ClientModuleConflictError, MobileAccessGateway, rewriteMobileIndex } from './gateway.js'
export {
  HOST_OPERATION_TIMEOUT_MAX_MS,
  HOST_OPERATION_TIMEOUT_MS,
  MobileAccessService,
  MobileExtensionError,
  combineSignals,
  createMobileAccessService,
  disposeLateExtensionResponse,
} from './extensions.js'
export type {
  MobileAccessService as MobileAccessRegistry,
  MobileActionContext,
  MobileExtensionDefinition,
  MobileExtensionManifest,
  MobileHostAction,
  MobileHostRoute,
  MobileRouteRequest,
  MobileRouteResponse,
} from './extensions.js'
export {
  AUTH_PREFIX,
  CSRF_COOKIE,
  CSRF_HEADER,
  DEVICE_COOKIE,
  LOCAL_ADMIN_PREFIX,
  SESSION_COOKIE,
  WS_PATHS,
} from './http-security.js'
export {
  addressAllowed,
  isGloballyRoutableIpv4,
  isLoopbackAddress,
  parseAuthority,
  parseCidr,
  RequestTrustPolicy,
  resolveAuthority,
} from './network.js'
export type { AuthoritySpec, ParsedCidr } from './network.js'
export {
  JsonDeviceStore,
  MemoryDeviceStore,
  parseDeviceSnapshot,
} from './storage.js'
export type { DeviceSnapshot, DeviceStore, StoredDevice } from './storage.js'
export { MobilePushService } from './mobile-push/service.js'
export type { SendCustomPush } from './mobile-push/service.js'
export type { PushCustomNotification, PushCustomNotificationResult } from './mobile-push/contracts.js'
export {
  BlockedUpgradePathLog,
  MAX_BLOCKED_UPGRADE_PATHS,
  MAX_EXTRA_WEBSOCKET_PATHS,
  MAX_WEBSOCKET_PATH_LENGTH,
  normalizeWebSocketPaths,
  validateWebSocketPath,
  WebSocketPathStore,
} from './websocket-paths.js'
export type { BlockedUpgradePathEntry } from './websocket-paths.js'
export { issueServerCertificate } from './managed-setup.js'
export type { ServerCertificateAuthority, ServerCertificateFiles, ServerCertificateTarget } from './managed-setup.js'
export {
  TASK_EVENT_DEBOUNCE_MS,
  TaskEventHub,
  watchTaskCompletions,
} from './task-events.js'
export type {
  TaskCompletionEvent,
  TaskEventContext,
  TaskEventSession,
  TaskEventSink,
  TaskEventWatcherOptions,
  TaskTurnEvent,
} from './task-events.js'
export { apply, inject, name } from './plugin.js'
