# Agent Note: Web 聊天中的授权本地视频预览

Status: implemented

[English](2026-08-23-web-authorized-local-video-previews.md) | 中文

## 问题

Assistant 可以把本地视频路径作为完整行内代码 token 回显，例如 `D:\videos\clip.mp4`，但 Markdown 渲染器此前会把所有这类 token 保留为代码。浏览器不能通过 `file:` 播放 Host 文件，现有原生路径打开器也只会启动其他应用，而不会提供可 seek 的字节。若把模型编写的文本直接当作文件系统选择器，Assistant 就能猜测任意 Host 路径；若通过图片附件 RPC 整体加载文件，则既失去 HTTP range seek，也会放大内存占用。

## 决策

Assistant 聊天只为已完成 Turn 中已定稿的收尾回答提供本地视频准备。更早的 Assistant step 正文、reasoning 展开内容以及工具调用与结果即使重复视频路径也保持不可执行。收尾回答中只有完整行内代码 token 才能申请预览；扩展名不区分大小写，支持 `.m4v`、`.mov`、`.mp4`、`.ogv` 与 `.webm`。HTTP(S) 行内代码 URL 保留现有外部链接行为。流式与中断内容、围栏代码、普通正文、锚点内 token、不受支持的后缀以及非文件 scheme 都不会准备本地媒体。Markdown primitive 接收由持有方提供的异步 resolver；授权等待中或被拒绝时继续渲染原代码，只有准备成功后才切换为有尺寸上限、带 `controls`、`playsInline` 与 `preload="metadata"` 的原生 `<video>`，媒体加载失败时恢复为代码。

浏览器调用 `session.prepareLocalVideo`，携带 Session id、Turn 编号、持久 Assistant 事件序号以及原文路径。Host 会验证被寻址的 `assistant/message` 属于该 Turn，并且把同一路径写成独立行，或完整的单反引号／双反引号行内代码 token。相对路径按 Session header 的 `cwd` 解析；Host 会在规范化前打开候选文件，要求它是扩展名受支持的普通文件，再独立打开规范目标并确认两个句柄指向同一文件。规范路径位于规范 Session workspace 内时可以授权。workspace 外文件只有在原文路径为绝对路径，且同一 Turn 中更早的用户来源 `user/message` 精确包含该路径时才能授权。这条显式用户规则覆盖用户主动提供的文件，但不会把 Assistant 猜出的路径变成读取权限。

准备成功后返回只包含不透明随机 token 的同源 URL；URL 绝不包含本地路径。token 只存在于 API Proxy 进程内，同一个 Session、Turn、Assistant 序号与路径会复用同一 token。准备阶段会在独立打开后再次规范化；每次媒体请求只打开文件一次，把该句柄的普通文件身份和元数据与准备时的指纹比较，再从同一句柄流式读取。因此，准备期间或交付前发生一次路径替换会被拒绝或使授权失效。这项可移植校验不声称能在恶意本地进程于每次文件系统观测之间反复执行 ABA 路径替换时提供形式化包含保证；Node 没有 Windows、macOS 与 Linux 通用的 `openat` 或从句柄取得规范路径的 API。

`GET` 与 `HEAD /api/session.video?token=…` 使用固定视频 MIME、`Accept-Ranges: bytes`、准确的 `Content-Length`、`private, no-store` 与 `nosniff` 提供已准备文件。一个有效字节范围返回 206 和 `Content-Range`；格式错误、多段或不可满足的范围返回带 `bytes */size` 的 416。现有 Fetch-to-Node bridge 以背压方式流式转发响应体，并传播响应取消。准备与字节交付都固定为环回同源请求；`trustedHosts` 只是可达性策略而非认证，因此不会扩展这项权限。

## 考虑过的替代方案

**直接提供 `?path=<绝对路径>`。** 这会在浏览器可见 URL 中暴露 Host 路径，并把 Assistant 文本变成任意文件系统选择器。经过准备的不透明 capability 把授权留在 Session 日志与文件系统校验处。

**把所有预览限制在 Session workspace 内。** 这是最安全的包含规则，但会拒绝用户从其他本地应用明确提供的绝对文件路径。同 Turn 用户消息中的精确路径校验是唯一的窄例外。

**由客户端插件扫描并替换已经渲染的 DOM 节点。** MutationObserver 会绕过 Markdown 渲染器的流式与嵌套规则，并可能与 React 更新竞态。持有方提供的 resolver 让解释仍发生在 mdast-to-React 渲染过程中。

**准备每一条持久 Assistant 消息。** 中间工具 step 正文往往会在工作尚未结束时重复候选路径。把每处提及都变成播放器会挤占转录内容，还会为并非 Turn 回答的文本耗费 Host 准备工作，因此聊天持有方只把 resolver 接到收尾消息上。

**通过 RPC blob 返回整个文件。** 这会复制图片附件路径、缓冲大型视频，并阻止普通 HTTP range seek。token 化的流式路由保留浏览器媒体行为。

## 后果

已完成 Turn 的收尾 Assistant 回答中以行内代码显示的本地路径，在文件位于 workspace 内或由用户在该 Turn 中显式授权时，可以成为聊天内播放器。reasoning、更早 Assistant step 或工具调用与结果中的同一路径仍是文本。未授权、缺失、已变更、不受支持、非 Web 或非环回的文件仍是普通代码。token 不跨 Host 重启保留，因此回放会根据持久 Session 证据重新准备 token。播放仍取决于浏览器对文件容器和编解码器的支持。

该功能只改变呈现和 Host 字节交付。用户与 Assistant 文本已经存在于 Session 日志中；它不新增模型可见输入、提供方格式、附件记录或 Session 事件。远程 HTTP(S) 图片语法视频仍由单独的[远程 Markdown 视频策略](2026-08-23-web-remote-markdown-video-previews.zh.md)管理，请求栅栏仍由 [API 浏览器信任边界](../architecture/2026-07-28-api-browser-trust-boundary.zh.md)管理。
