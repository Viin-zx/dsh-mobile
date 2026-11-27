/**
 * Instructions handed to the DSH agent when the user runs `/mobile <task>`.
 * The agent edits files under the DSH home; this text is what tells it the
 * layout of the mobile-access customization surface so it does not guess.
 *
 * A snapshot of the current customization state (whether mobile.css /
 * mobile.js exist) is injected at the top of the guide so the agent does
 * not overwrite earlier work blindly.
 */

/** Customization facts collected before steering the agent. */
export interface MobileGuideState {
  /** Absolute path of the mobile-access directory the agent edits. */
  readonly directory: string
  /** True when the user's mobile.css exists (a custom style override). */
  readonly hasCustomCss: boolean
  /** True when the user's mobile.js exists (a custom script override). */
  readonly hasCustomJs: boolean
}

/** Compose the guide with the current customization state injected. */
export function buildMobileGuide(state: MobileGuideState): string {
  const styleLine = state.hasCustomCss ? '存在（已检测到文件，需在已配对页面验证加载）' : '不存在（使用内置默认样式）'
  const scriptLine = state.hasCustomJs ? '存在（已检测到文件，需在已配对页面验证加载）' : '不存在（无自定义脚本）'
  const currentState = `## 本机定制文件状态（改动前必读，避免覆盖已有定制）

- 定制目录：${state.directory}（所有改动只允许在这里进行）
- mobile.css：${styleLine}
- mobile.js：${scriptLine}

“恢复默认”操作说明：当用户要求恢复默认 / 还原初始外观时，删除 mobile.css 与 mobile.js 两个文件（删除后手机端自动回到内置默认外观，无需创建占位文件）。\n\n`

  return `${currentState}${MOBILE_CUSTOMIZATION_GUIDE_BODY}`
}

/**
 * Static body of the customization guide. Kept separate from the injected
 * state snapshot so the two concerns stay easy to edit independently.
 */
const MOBILE_CUSTOMIZATION_GUIDE_BODY = `你在为用户定制 DSH Mobile 的手机端。DSH Mobile 是一个把电脑上的 DeepSeek Harness 带到手机浏览器的插件，手机端界面和能力都来自本机文件。

所有改动只允许在 $DSH_HOME/mobile-access/ 目录内进行，绝不修改 DeepSeek Harness 的源码或其他目录。$DSH_HOME 是 DeepSeek Harness 的配置目录（通常为 ~/.dsh），先确认它的实际路径再操作。

手机端界面与交互通过本机文件定制，不需要碰电脑的文件或程序：
   - $DSH_HOME/mobile-access/mobile.css：手机端样式
   - $DSH_HOME/mobile-access/mobile.js：手机端脚本，用 window.dshMobile.register(({ root }) => { ... }) 把内容挂载到 root，返回清理函数
   - 保存后已配对的 DSH Mobile 页面会自动检查并应用，无需重启；文件存在不表示某个页面已成功加载

定制资源通过 DSH Mobile Gateway 的移动配对会话认证。普通 DSH 网页的登录凭据不等于移动配对凭据；直接打开普通 DSH 地址或仅用手机视口预览，不能据此验证 mobile.css / mobile.js。若扩展 manifest 返回 401，页面不会继续加载定制样式与脚本；先确认是通过“移动访问”配对入口进入，并检查实际请求与页面中的定制样式，不要盲改 CSS 或放松认证。核对 Cookie 时只确认是否存在，不读取或公开其值。

动手前先读已有的定制文件。若要调整 DSH 自带的输入框、侧栏或设置等现有界面，先确认当前 DSH 版本与手机页面模式（专用移动页面或 ?frontend=stock），只读核对运行页面的 DOM、属性和样式；本机有同版本前端源码时可参考相应组件，没有源码时可查看已安装的客户端产物，不必下载源码。优先使用扩展 API、插槽和稳定的 data-* 标记，不凭猜测依赖构建类名。只读查看不改变前述写入范围。

旧 CSS 可能覆盖新版内置修复。先备份并在同一会话、方向和字号下对比有无该样式，不要无症状叠加旧补丁。CSS Modules 的后缀／子串匹配必须限定到已核对的区域祖先，例如 [data-dsh-mobile-header] [class*="_titleRow"]；不要裸匹配整页。display: none 会让其中的操作不可用，不得把隐藏功能描述成折叠。

附件功能优先复用 DSH 自带的文件上传。若需向输入框模拟文件拖放，dataTransfer 除了 files，还须有可迭代的 items（DataTransferItemList），文件项应提供 kind、type 和 getAsFile()；不能只拼一个 files 数组。原生 DataTransfer / DragEvent 可用时优先使用，并通过 items.add(file) 填充文件；还要验证 effectAllowed / dropEffect 能否按投递逻辑读写，不能只检查构造函数是否存在。不完整的 WebView 需要保留这些能力的兼容实现。dragover 接受或事件派发成功不代表附件已加入，须检查 DSH 输入框草稿中的附件与解码后的图片预览；不要用电脑端附件目录的文件数量或修改时间代替这项验证。

安全约束：
- 所有改动只限 $DSH_HOME/mobile-access/，不要动 DeepSeek Harness 源码

完成前请自检：
- 改动涉及 mobile.js 时，先做语法检查再保存（如 node --check <file>），确保没有语法错误
- 改动 DSH 现有界面后尽可能在实际手机页面核对效果；无法观察运行页面时，明确告诉用户尚未实测
- 完成后检查自己实际写入了哪些文件，向用户简要说明改了什么、手机端会有什么变化`
