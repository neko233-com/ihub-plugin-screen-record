# iHub Screen Recorder

一个可从 GitHub 直接导入的 iHub 官方 TypeScript 插件。它在用户点击后通过浏览器原生 `getDisplayMedia()` 请求屏幕、窗口或标签页共享，并用 `MediaRecorder` 仅在当前 WebView 内存中生成 WebM。

## 真实能力边界

- 只有点击 **开始录制** 后才会请求显示器共享；在 iHub 桌面宿主内，插件会在系统共享选择器显示期间申请一个短时、按插件归属的前台焦点租约，并在 `getDisplayMedia()` 返回或失败后释放。勾选麦克风时，才会在同一次用户操作中调用 `getUserMedia({ audio: true })` 请求麦克风权限。
- `screenCapture` 与 `microphone` 是两个彼此独立、只向当前可见插件 Surface 委派的浏览器权限：前者允许该 Surface 请求 `getDisplayMedia()` 并使用上述短时焦点租约，后者只允许它请求麦克风。两者都不授权隐藏 Surface、后台任务或原生进程静默采集。
- 可选系统音频取决于 WebView 和系统共享选择器；麦克风与系统音频会尽力混成一个录音轨。
- 停止、结束系统共享或录制轨道结束都会收尾。浏览器会在 WebView 内存中收集片段，因此单次录制受 **30 分钟或 512 MB** 的硬上限保护；达到任一上限会自动停止并保留本地预览，随后由用户决定下载或丢弃。
- 录制数据不上传，不使用网络、主机文件系统、剪贴板、全局快捷键或后台服务。显式声明的宿主权限只有上述独立的 `screenCapture` 与 `microphone`；它们不能提供原生捕获、文件写入或后台录制。

本插件 **不包含** FFmpeg、MP4/H.264 转码、GIF 导出、原生屏幕捕获二进制、后台录制、系统级快捷键或自动上传。输出始终是浏览器生成的 WebM；兼容性取决于宿主 WebView 的 `getDisplayMedia` 和 `MediaRecorder` 实现。

## 包结构

```text
plugin.json           # v1 清单；没有 backend，只声明独立的 screenCapture 与 microphone 权限
src/index.html        # 审阅友好的静态离线界面源
src/main.ts           # TypeScript 录制逻辑
scripts/build.mjs     # 从 src/ 重建提交的 dist/ 发布物
scripts/verify-dist.mjs
tsconfig.build.json   # TypeScript 生成浏览器 main.js（无 bundler 安装钩子）
dist/index.html       # 已提交、可被 iHub 直接加载的离线界面
dist/main.js          # 已提交、无运行时依赖的浏览器 bundle
README.md
```

Git 导入和日常运行只读取 `plugin.json` 与已提交的 `dist/`，**不会**执行 `npm install`、`pnpm install`、构建脚本、CDN 加载或安装钩子。

## 本地开发与可复现验证

要求 Node.js 22+ 与 pnpm 11。依赖只在插件开发者本机安装；构建不访问网络。

```sh
pnpm install --frozen-lockfile
pnpm run verify
```

`pnpm run build` 会先做严格 TypeScript 检查，再从 `src/` 重建 `dist/index.html` 和 `dist/main.js`。`pnpm run verify` 还会检查清单权限、离线 HTML 以及浏览器录制 API 是否都在发布物中。

## 使用

1. 在 iHub 的插件中心中打开此插件，或通过 “Open Screen Recorder” 命令进入。
2. 选择帧率和可选音频，再点击 **开始录制**。
3. 在系统共享选择器中明确选择要录制的内容；取消选择不会启动录制。
4. 点击 **停止**，或直接停止系统共享。
5. 录制结束后点击 **下载 WebM**，或丢弃内存中的文件。

从插件中心导入 `neko233-com/ihub-plugin-screen-record@v1.0.4`，对应待发布的 [`v1.0.4`](https://github.com/neko233-com/ihub-plugin-screen-record/tree/v1.0.4) 源码标签。标签发布后，分发锁必须记录该标签解析出的提交和 SHA-256 值；不要将本插件描述为包含 FFmpeg、MP4 转码或原生录屏能力。
