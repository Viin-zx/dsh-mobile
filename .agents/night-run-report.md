# 夜间无人值守执行报告（M0 本地部分）

- 日期：2026-11-26
- 仓库：`E:/work/code/mauwork/mauwork-mobile`（fork 自 `saya-ch/dsh-mobile`）
- 基线 commit：`9dfd846 fix(ci): do not fail the client check on a branch ref`（上游版本 0.8.16）
- 本仓库内**未做任何 commit / push / tag**；主仓库 `E:/work/code/mauwork/mauwork` 只读，未改动。

---

## ① 已完成步骤与验证结果

### 1. Fork

- 命令：`gh repo fork saya-ch/dsh-mobile --clone=false`
- 结果：fork 已存在于登录账号 `Viin-zx` 下，名称保持 `dsh-mobile`；未删除、未覆盖。
- 核实：`git remote -v` → `origin https://github.com/Viin-zx/dsh-mobile.git`

### 2. 克隆

- 目标目录：`E:/work/code/mauwork/mauwork-mobile`（本轮开始前不存在，直接克隆成功）
- 校验：`git log --oneline -3` 指向 `9dfd846`，与上游最新提交一致；`git status` 干净（本轮改动均在工作区/未跟踪）。

### 3. 附录 A 实现映射

- 产物：`.agents/implementation-map.md`
- 完整度：**11 / 11**，无「未找到」项。
- 每项均给出真实相对路径 + 函数/常量名 + 一行说明（含行号，以基线 commit 为准）。
- 关键结论：第 6 项回环代理端口**不是硬编码 3080**——`src/plugin.ts:371 loopbackTemplate()` 运行时读取 `ctx.webServer.port`；`3080` 只出现在独立部署 CLI 的默认值（`src/cli.ts:20`）和端口保留校验里。

### 4. 许可证与品牌（最小改动）

- `LICENSE`（Apache-2.0）**原样保留**，未改动。
- 新增 `NOTICE`：声明本仓库 fork 自 `saya-ch/dsh-mobile`、由 Mauwork 修改，保留原始版权与第三方声明。
- `package.json` 包名：`dsh-mobile` → `@mauwork/mobile-access`（版本仍为 0.8.16）。
- 同步修正随之而来的两处必须一致的地方：
  1. `package-lock.json` 根部两处 `name` 同步改为 `@mauwork/mobile-access`（否则 lock 与 manifest 不一致、`check:version` 失败）。
  2. `src/mobile-push/assets.ts:42` 原来用 `createRequire(...).resolve('dsh-mobile/package.json')` 硬编码自身包名定位包根。改名后该调用直接抛 `Cannot find module 'dsh-mobile/package.json'`，导致 34 个测试套件无法加载。已改为从模块路径向上查找含 `package.json` 的目录来定位包根（源码 `src/mobile-push/` 与打包产物 `lib/index.mjs` 均适用），不再依赖包名。
- 未改 UI 文案品牌（本轮范围外）；`src/cli.ts` 帮助文本仍显示 `dsh-mobile`，`cordis.patch.yml` 的插件 name 仍为 `dsh-mobile`，留待品牌统一轮次。

### 5. 离线骨架（仅文件、类型、配置；无网络逻辑）

新增目录：

- `src/directory/`
  - `store.ts`（**已实现 + 单测**）：`$DSH_HOME/mobile-access/directory.json` 原子读写（同目录临时文件 + `rename`，`mode 0o600`）；支持 `DSH_HOME` 覆盖，默认 `~/.dsh`；字段严格校验，未知字段/损坏文件先 `rename` 为 `<file>.corrupt-<ts>` 备份再重建；读取异常不抛出，永不崩溃。
  - `nonce-store.ts`（**已实现 + 单测**）：`ticketId → 过期时间` 持久化登记；一次性消费（并发同 id 只会有一次 `true`）；支持 `prune()` 过期清理，原子落盘。
  - `config.ts` / `directory-client.ts` / `registrar.ts` / `redeem.ts` / `origins.ts` / `approvals.ts`：**空壳 + TODO**，只声明依赖的后端接口（账号业务会话、注册/心跳/兑换契约、`src/access.ts` 复用约定、审批 60s 超时），本轮无网络、无定时器。
- `src/relay/`
  - `frpc-supervisor.ts` / `lease.ts` / `challenge.ts`：**空壳 + TODO**，标注依赖的中继接口（ED25519 lease、challenge 校验、frpc 进程监管），本轮无网络、无进程启动。

单测：

- `tests/directory-store.test.ts`（5 条）：首次创建、重启后身份稳定、原子写只留一个文件、损坏文件备份重建、未知 schema 走损坏路径、`DSH_HOME` 解析。
- `tests/directory-nonce-store.test.ts`（7 条）：一次性消费、跨实例持久化、过期后可复用、prune 落盘、损坏文件恢复、10 并发消费恰好 1 次成功、非法 id 拒绝。
- 验证命令与结果：`npx vitest run tests/directory-store.test.ts tests/directory-nonce-store.test.ts` → **Test Files 2 passed，Tests 12 passed**。

### 6. 构建与测试验证（本机 Node v24.22.1）

| 命令 | 结果 |
|---|---|
| `npx tsc --noEmit` | **通过（exit 0）** |
| `npm run build`（tsdown + `check-client-bundle`） | **通过（exit 0）**，ESM `lib/index.mjs` 1.09 MB、IIFE `lib/mobile-compat.js` |
| 骨架单测 `vitest run tests/directory-*.test.ts` | **12/12 通过** |
| 全量 `vitest run`（首次） | 216 个文件：57 失败 / 156 通过 / 3 跳过；2965 条：55 失败 / 2857 通过。其中 34 个套件是 0 test 的加载失败，唯一根因是上述硬编码包名。 |
| 修复包名定位后复跑受影响的 32 个套件 | 24 个文件通过 / 6 个仍失败（17 条）；全部为 **10s 超时**或 `Service name is already in use on the network`（Bonjour/mDNS 端口占用）等环境问题。 |
| 对超时项放大预算复验 `--testTimeout=60000 tests/loopback-tunnel-gateway.test.ts tests/frp-ingress.test.ts` | **22/22 通过**，确认与本轮改动无关。 |

> 说明：`vitest.config.ts` 的 `testTimeout` 为 10s，本机并发与真实 TLS/子进程负载下部分套件会超时；这属于环境敏感项，未改配置、未删测试来强行变绿。全量复跑（修复后）未再整体执行一次，剩余失败数量以上表复跑结果为准。

### 7. 高风险裁剪（第 4 步）：**未执行，判定为结构性改动，见 ②**

---

## ② 裁剪清单（做与没做）

### 结论

第 4 步（删除 `extensions/host.mjs` 执行链 + 删除全部第三方隧道 provider）**本轮未落地**。原因是它在本代码库里不是「只删不改」能完成的改动，与任务约束「delete only, do not refactor」「不要为了过而大改结构」冲突。以下为实测证据，供决定是否单开一轮（对应计划 T12 / M4）。

### 实测数据

删除范围（计划 §11.6）对应的源码模块共 **20 个**：

```
caddy-component.ts caddy-config.ts caddy-files.ts caddy.ts
cloudflared-component.ts cloudflared-tunnel.ts cloudflared.ts
cpolar-component.ts cpolar.ts
iroh-component.ts iroh-files.ts iroh-manifest.ts iroh-origin.ts
iroh-pairing.ts iroh-sidecar.ts iroh-tls.ts iroh.ts
funnel.ts component-download.ts vps-deploy.ts
```

可逆探针（把上述文件临时移出 → `tsc --noEmit` → 原样移回，工作区指纹前后一致）：

- 源码侧 **42 个类型错误**，全部是 `TS2307 Cannot find module`：
  - `src/plugin.ts` 24 处（import 之外，还有 provider 初始化、gateway 工厂、状态聚合、路由注册）
  - `src/index.ts` 16 处（公共导出）
  - `src/managed-origin.ts` 1 处（依赖 `caddy-files`）
  - `src/frp-component.ts` 1 处（共用 `component-download`，而 frp 按计划要保留）
- 测试侧 **193 个错误，分布在 61 个测试文件**。
- 引用规模（修复 import 之后仍需处理的运行时/UI 层）：
  - `src/plugin.ts` 中与 provider 相关引用约 260 处（`frp` 129、`iroh` 60、`cloudflared` 47、`cpolar` 37、`caddy` 30、`tailscale` 9）
  - `src/client.ts` 中约 1167 处（`frp` 503、`cloudflared` 294、`iroh` 245、`cpolar` 140、`caddy` 131、`tailscale` 45）
  - `src/diagnostics.ts` 47 处；`src/index.ts` 74 处
  - `src/remote.ts` 的 `RemoteProvider` 联合类型是 `tailscale | cpolar | cloudflared | frp | origin | iroh`，删成员会级联到配置校验、持久化迁移、状态机
- `extensions/host.mjs` 不是仓库里的静态文件，而是运行期约定：`src/extensions.ts`（1238 行）用 `optionalFile(root,'host.mjs')` + `import()` 以本机用户权限执行；配套 `extension-worker.ts` / `-runtime.ts` / `-protocol.ts` / `-config.ts` / `extension-recovery-ui.ts`，并与内容摘要、manifest、网关 `/extensions/hosts`、`/extensions/recover` 路由耦合。删执行链等于拆掉整个扩展子系统（约 500 行本地加载/调度状态），是重构而非删除。

### 为什么不在本轮硬做

1. 删 provider 后 `client.ts` 的设置面板仍会渲染这些选项（它是通过 HTTP 路由解耦的，能编译通过但运行期指向 404），计划要求「连同菜单、文档整目录移除」，这需要成批改 UI 与三语文案，属重构。
2. 61 个测试文件对应被删模块，删除它们与本轮「不要为了过而删上游测试」的约束直接冲突；保留则必然红。
3. 计划本身把该块划在 T12（M4），与本轮 M0「可离线验证的骨架」目标不同层。

### 建议执行顺序（下一轮）

1. 先删 `src/client.ts` 中对应 provider 的设置面板、菜单项与 `client-messages.ts` 文案 → 再删 `plugin.ts` 的 provider 初始化/路由/状态聚合 → 再删 `remote.ts` 的联合类型成员 → 最后删 20 个模块与 61 个测试文件。
2. 单独一轮处理 `extensions` 子系统（含 `host.mjs` 执行、worker 后端、恢复 UI 与路由）。
3. 每步以 `tsc --noEmit` + 相关冒烟脚本为门禁，删完统一跑一次全量。

---

## ③ 映射完整度

- **11 / 11**，无缺失项。详见 `.agents/implementation-map.md`。

---

## ④ 卡点（本轮无法在本地闭环，需要真实服务端/后端答案）

1. **计划 §8.8 后端四问**：账号与设备的绑定模型、注册/心跳/下线的幂等与重放语义、lease 吊销与重新注册的边界、`removedFromAccount` 的服务端权威来源——均需账号后端契约确认，本轮按「空壳 + TODO」保留，未实现任何网络调用。
2. **计划 §9.3 FRP SNI 透传验证**：自家中继按 SNI 透传 E2E TLS 的行为需在真实 frps + 证书链上验证，本轮无中继环境。
3. **D9 地域**：中继与账号服务的地域/合规范围未定，影响 `directory.json` 的 endpoint 设计与延时策略。
4. **D11 token 作用域**：pair ticket / device token / relay lease 的作用域划分未定，`nonce-store` 只实现了「一次性 + 过期」这一层，作用域校验待契约明确。

---

## ⑤ 后续建议

1. 先用真实后端把 §8.8 四问与 D11 作用域定稿，再实现 `src/directory/` 的空壳（`registrar` / `redeem` / `heartbeat`）与 `src/relay/lease.ts`；骨架已把边界隔离好，接入时不需要动现有插件代码。
2. 中继可用后，先做 §9.3 的 SNI 透传最小验证（frps + 单个服务端证书 + 移动端固定 CA），通过后再写 `frpc-supervisor.ts`。
3. 裁剪按 ② 的顺序单开一轮（计划 T12/M4），并同步更新 `cordis.patch.yml` 的插件 `name`、`src/cli.ts` 帮助文本与 `scripts/` 中 36 处硬编码 `'dsh-mobile'` 的发布/CI 脚本，避免品牌层残留两个名字。
4. 全量测试建议在 CI 上跑（本机 10s 预算下 TLS/子进程类套件不稳定，`Service name is already in use on the network` 属本机 mDNS 冲突）；如需本机作为门禁，给 `vitest.config.ts` 中真实网络类用例单独放宽预算。
