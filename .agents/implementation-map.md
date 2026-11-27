# 上游实现映射（附录 A 回填）

- 仓库：`E:/work/code/mauwork/mauwork-mobile`（fork 自 `saya-ch/dsh-mobile`，基线 commit `9dfd846`，版本 0.8.16）
- 本文只记录“哪里实现了什么”，不评价好坏；行号以基线 commit 为准。
- 检索方式：按关键词在 `src/`、`apps/mobile/android/app/src/main/java/`、`cordis.patch.yml` 中 grep，再读函数体确认。

| # | 附录 A 条目 | 真实路径 | 函数 / 常量 | 说明 |
|---|---|---|---|---|
| 1 | 配对码生成与兑换处理 | `src/access.ts` | `openPairing()`（L299）、`pair()`（L320）、`opaqueToken()` | 生成一次性配对窗口（只存 digest、默认 TTL 见 `pairingTtlMs`），兑换时消费窗口并写入设备 |
| 1 | 配对 HTTP 路由 / 二维码 | `src/gateway.ts` | `POST {LOCAL_ADMIN_PREFIX}/pairing/open`（L4661）；`POST ${AUTH_PREFIX}/auth/pair`（L2330）；`GET ${AUTH_PREFIX}/pair`（L2301） | 开窗后拼 `pairUrl = <origin>/mobile-access/pair#...`（L4672），用 `QRCode.toString(...,{type:'svg'})` 出二维码（L4681）；`#` 里只放一次性 token/instanceId，不进服务器日志 |
| 1 | Android 侧二维码解析 | `apps/mobile/.../GatewayUrlPolicy.kt` | `PAIR_PATH = "/mobile-access/pair"`（L80） | App 只接受该路径的配对链接 |
| 2 | 设备记录持久化 | `src/storage.ts` | `StoredDevice`（L7）、`DeviceSnapshot`（L21）、`parseDeviceSnapshot()`（L74）、`JsonDeviceStore`（L95）、`MemoryDeviceStore`（L146） | 设备列表落盘为 `devices.json`（路径来自 `cordis.patch.yml` 的 `dshHomePath('mobile-access/devices.json')`），只存 `tokenDigest` 不存明文 token；上限 `maximumDevices=256` |
| 3 | 设备 token 签发 | `src/access.ts` | `pair()` 内 `opaqueToken()` + `digestHex()`（L146/L150）；`createSession()`（L272） | 设备 token 明文只返回给兑换调用方一次；`deviceToken` 与短会话 token、CSRF token 同批签发 |
| 3 | 设备 token 校验 / 中间件 | `src/access.ts` | `requireDevice()`（L410）、`authorizeDevice()`（L404）、`renew()`（L372）、`probe()`（L388）、`authorizeSession()`（L421）、`assertCsrf()`（L437） | `requireDevice` 用 `timingSafeEqual` 比对 digest，区分 `authentication_failed` / `device_revoked` / `device_expired`；会话失效统一报 `authentication_failed`，不泄露具体原因 |
| 3 | Cookie 注入位置 | `src/gateway.ts` | `DEVICE_COOKIE`（L69/L1998）、`SESSION_COOKIE`（L76/L1936）、`HOST_SESSION_COOKIE`（L85/L1920） | 设备长期凭据与短会话分别落在 HttpOnly Cookie；TLS 下用 `HOST_*` 变体 |
| 4 | 「移动访问」桌面设置页（client 侧） | `src/client.ts` | `installControl()`（L1148）、`renderMobileFooterAction()`（L5717）、settings 行 `name:'settings.general.item'`（L6014/L6087/L6147…） | 入口是侧栏 footer 按钮（L6222 `sidebar.footer.action` id `dsh-mobile`），面板按 lan/remote/devices/diagnostics 分视图（L2257）；copy 集中在 `src/client-messages.ts`（中/英/意三语）；构建产物 `lib/client.js`（tsdown） |
| 4 | 桌面设置页服务端路由 | `src/gateway.ts` | `AUTH_PREFIX` 下 `/mobile-access/*` 路由族；插件注册 `src/plugin.ts`（`inject = ['webServer','commands','connection']` L134） | 设置页通过回环控制接口读写 provider/device 状态，非回环请求走认证网关 |
| 5 | 局域网 HTTPS 监听 | `src/lan-setup.ts` | `prepareManagedLanSetup()`（L190）、`windowsFirewallSetupScript()`（L164）、`configureWindowsFirewall()`（L174） | 生成 `ManagedSetup`（监听端口默认 3443、绑定的网卡、允许的 CIDR），并负责 Windows 防火墙放行 |
| 5 | 私有 CA 生成与证书签发 | `src/managed-setup.ts` | `ensureManagedCa()`（L501，内部 `selfsigned.generate()` L525）、`readManagedCa()`（L412）、`issueServerCertificate()`（L582）、`assertMatchingCa()`（L396） | CA 文件为 `ca.pem`/`ca-key.pem`，服务器证书 `server-cert.pem`/`server-key.pem`（`ManagedSetup.tls`）；证书与私钥用 `restrictPrivateFile` 收权 |
| 5 | TLS 终止 / 证书校验 | `src/gateway.ts` | TLS 校验块 L984–L1018（`checkIssued`/`verify`）；`pairingCaFile` 指纹比对 L1584–L1591 | 网关自己持有 CA 与叶证书，同时校验上游与客户端会话 |
| 6 | 回环代理目标端口读取方式 | `src/plugin.ts` | `loopbackTemplate()`（L371）取 `ctx.webServer.port`（L598、L614；CLI 注入 `dshPort: ctx.webServer.port` L1552） | **不是硬编码 3080**：运行时始终跟随 `ctx.webServer.port`（Desktop 可能 `--port 0`）；`3080` 只出现在独立部署 CLI 的默认值 `src/cli.ts`（L20）和端口保留校验里 |
| 6 | setup 文件里的 upstreamOrigin 快照 | `src/managed-setup.ts` | `refreshManagedUpstreamOrigin()`（L181） | 仅用于诊断快照的“保真”回写，标注 legacy；运行时以上面的 `ctx.webServer.port` 为准 |
| 7 | 隧道模块注册表 | `src/remote.ts` | `RemoteProvider`（L10）、`REMOTE_PROVIDERS`（L45）、`RemoteProviderCoordinator`（L94）、`prepareDisabledRemoteProviders()`（L64）、`JsonRemoteProviderStore` / `configuredRemoteProvider` | provider 取值：`tailscale / cpolar / cloudflared / frp / origin / iroh`；协调器负责当前 provider 切换、禁用时清理、状态持久化 |
| 7 | 各 provider 实现 | `src/{cloudflared,cloudflared-component,cloudflared-tunnel,cpolar,cpolar-component,caddy,caddy-component,caddy-config,caddy-files,iroh,iroh-component,iroh-files,iroh-manifest,iroh-origin,iroh-pairing,iroh-sidecar,iroh-tls,funnel,frp,frp-attach,frp-attach-plan,frp-component,frp-config,frp-form-validation,frp-ingress,frp-template,origin-proxy,origin-proxy-config,managed-origin,vps-deploy,component-download}.ts` | 各 `*Controller` / `*ComponentManager` | 下载、校验 SHA-256、落私有目录、启动子进程；`component-download.ts` 是共用下载器，`vps-deploy.ts` 通过 SSH 在 VPS 装 frps+Caddy |
| 8 | `host.mjs` 注册与执行入口 | `src/extensions.ts` | `MobileAccessService.registerExtension()`（L511，进程内 API）、`startLocal()`（L779）、`refreshLocal()`（L826）、`loadLocalExtension()`（L1097）、`optionalFile(root,'host.mjs')`（L277/L361/L1109） | 每个扩展目录里可放 `host.mjs`，按 `hostExecution` 决定 worker 还是进程内执行；`loadLocalExtension` 用 `import()` 以本机用户权限执行——这是配对手机可触达的 RCE 面 |
| 8 | `host.mjs` 执行后端 | `src/extension-worker.ts`、`src/extension-worker-runtime.ts`、`src/extension-worker-protocol.ts`、`src/extension-worker-config.ts` | `ExtensionWorkerBudget`、worker 协议镜像 | 子进程 / worker 隔离、堆限制、超时、消息协议 |
| 8 | `host.mjs` 装配与路由 | `src/plugin.ts` | `registerExtension` 内置扩展（L881）、`startLocal(template.extensionsDir, ctx, {hostExecution})`（L2140）、`/extensions/hosts`（L1506）、`/extensions/recover`（L1510→`recoverExtension` L1513） | 启动时扫描扩展目录；本地管理接口提供扩展恢复 |
| 8 | 扩展恢复 UI | `src/extension-recovery-ui.ts` | `ExtensionRecovery*` | 失败扩展的重试入口（client 侧） |
| 9 | Android token 注入 WebView | `apps/mobile/.../NativeAuthClient.kt` | `POST /mobile-access/auth/native-pair`（L106）、`native-renew`（L123）、`native-probe`（L140）、`/mobile-access/ca.cer`（L150） | 原生端先换设备凭据与短会话，再交给 WebView |
| 9 | Cookie 写入 WebView | `apps/mobile/.../NativeSessionCookieInstaller.kt`（L10）、`NativeSessionCookies.kt`（L7/L12） | `install()` / `clear()`；`nativeSessionCookies()` | 通过 `CookieManager` 逐条写入/清理会话 Cookie，不拼 JS 字符串注入 |
| 9 | 凭据存储 | `apps/mobile/.../DeviceCredentialStore.kt` | `DeviceCredential`（L8）、`load()/read()/save()/clear()`（L27–L73）、`deviceCredentialKeyAlias()`（L101） | Android Keystore 不可导出密钥加密的凭据槽；`MainActivity.kt` L3549/L3861 负责取会话并落库 |
| 10 | Android 设备列表存储 | `apps/mobile/.../PairedDeviceStore.kt` | `PairedDeviceRecord`（L19）、`PairedDeviceStore`（L41）、`read()/load()/upsert()/update()/remove()/moveUp()/moveToTop()`（L52–L193） | 以 `JSONArray` 存多台已配对电脑；配套 `PairedDeviceOrderPolicy.kt`、`PairedDeviceStatusPolicy.kt`、`PairedDeviceRecordPolicy.kt` |
| 11 | 证书 SHA-256 指纹导出 | `src/plugin.ts` | `stableInstanceId()`（L385） | `new X509Certificate(caPem).fingerprint256.replaceAll(':','').toLowerCase()`，作为稳定的 `instanceId`（网关比对见 `src/gateway.ts` L1584–L1591） |
| 11 | 证书下载给手机固定 | `src/gateway.ts` | `GET ${AUTH_PREFIX}/ca.cer`（L2288） | 手机首次配对拉 CA 证书并计算/固定指纹 |
| 11 | Android 侧指纹固定 | `apps/mobile/.../PairingTrust.kt`、`RemotePairingTrust.kt`、`SecureWebViewClient.kt` | 证书链校验 | 校验失败即拒绝连接，不提供“忽略证书”降级 |

## 未找到项

无。11 项均有对应实现。

## 与本轮相关的裁剪依赖（供 T12 使用）

- 隧道相关源码约 32 个模块，`src/plugin.ts` 内约 260 处、`src/client.ts` 内约 1167 处引用，涉及 88 个测试文件；整块删除属于计划里 T12（M4）的工作量。
- `host.mjs` 执行链集中在 `src/extensions.ts`（约 500 行本地加载/调度状态）+ 4 个 worker 文件 + `src/extension-recovery-ui.ts`，并与内容摘要、manifest、网关路由耦合。
- `cordis.patch.yml` 中插件 id 为 `mobile-access`、包名 `dsh-mobile`，配置文件全部落在 `dshHomePath('mobile-access/...')`，改名时必须同步 `pairingIdentity`/配置目录约定。
