# Agent Note: Web 中的远程 Markdown 视频预览

Status: implemented

[English](2026-08-23-web-remote-markdown-video-previews.md) | 中文

## 问题

GFM 有图片语法，却没有视频节点。Assistant 输出可以引用远程托管的视频，但 `![演示](https://example.test/demo.mp4)` 这样的图片目标地址原本只会变成损坏的 `<img>`。原始 HTML 会按设计保留为字面文本，因此模型也不能改用手写的 `<video>` 元素。

## 决策

`MarkdownText` 提供显式的 `renderRemoteVideos` 选项。`AssistantMarkdown` 只为已完成 Turn 中已定稿的收尾回答启用该选项；reasoning 展开内容、更早的 Assistant step 正文以及工具调用与结果不会挂载播放器。启用后，如果经过规范化的目标地址是绝对 HTTP(S) URL，且其 pathname 以 `.m4v`、`.mov`、`.mp4`、`.ogv` 或 `.webm` 结尾，直接图片语法或引用式图片语法就会成为视频预览。扩展名匹配不区分大小写，并忽略 query 与 fragment。其他 `MarkdownText` 消费方保留默认图片行为。

Assistant 内容流式输出期间，命中的目标地址只渲染其 alt 文本，不会挂载媒体元素。消息定稿后，它才渲染为有尺寸上限、带原生控件、`playsInline` 与 `preload="metadata"` 的 `<video>`；自动播放和循环播放保持禁用。非空的 alt 值会作为播放器标签，并保留为无法渲染 `<video>` 元素的用户代理所用的子文本；媒体加载和编解码错误沿用浏览器原生播放器状态，不另行显示 alt 文本错误视图。图片语法嵌套在链接中时会保留为带链接的 alt 文本，避免视频控件成为锚点的交互式后代。

在本策略下，相对路径、绝对本地路径、`file:`、`data:`、`blob:`、`javascript:` 和原始 `<video>` HTML 作为图片目标时都保持不可执行。带其他后缀的绝对 HTTP(S) 目标地址保留现有 `<img>` 行为。定稿后由浏览器直接请求远程媒体，因此媒体源站可以观察到请求、客户端网络地址、referrer，以及浏览器策略允许发送的凭据。能否成功播放取决于浏览器对容器和编解码器的支持。这条远程图片语法路径不新增主机代理、会话事件、提供方格式或附件行为；已定稿行内代码中的本地路径采用另行评审的[授权本地视频策略](2026-08-23-web-authorized-local-video-previews.zh.md)。

## 考虑过的替代方案

**允许原始 `<video>` HTML。** 这会绕过渲染器由 React 持有的元素策略，并扩大不受信任模型输出的原始 HTML 攻击面。

**为每个 Markdown 消费方启用视频提升。** 这会让搜索结果和其他 Markdown 表层根据其持有方未选择的内容发起媒体请求。显式选项把该网络行为限制在 Assistant 聊天中。

**为每个 Assistant 文本节点启用预览。** 中间工具 step 正文可能会在 Turn 得到回答前重复偶然出现的媒体引用。把该选项限制在收尾消息，可防止这些引用生成大量播放器和元数据请求。

**在流式输出期间挂载播放器。** 增量重解析可能反复创建媒体元素，并请求尚未定稿的 URL。推迟到定稿后才挂载播放器，可让流式输出保持不可执行。

**通过主机代理视频或解析本地路径。** 任一设计都会新增任意出站抓取或主机文件权限、重定向与大小策略，以及新协议。这些能力需要单独评审。

**使用 `preload="none"`。** 这会在播放前避免元数据请求，却也无法提供时长和固有尺寸。预加载元数据既能提供有用的定稿预览，也保留显式控件且不自动播放。

## 后果

已定稿和回放的收尾 Assistant 回答可以通过标准 Markdown 图片语法预览常见的远程视频文件；reasoning、更早的 Assistant step、工具调用与结果、流式内容和本地图片目标不会通过本策略发起远程视频请求。服务器未提供所需的媒体或 range 支持、格式使用不受支持的编解码器，或浏览器策略阻止请求时，播放器仍可能失败。会话日志和提供方消息保持不变，因为源文本已经作为 Assistant Markdown 持久化。

该决策扩展了[远程 Markdown 图片策略](2026-07-30-web-remote-markdown-images.zh.md)，并保留了 [Assistant Markdown 渲染器](2026-07-23-web-assistant-markdown.zh.md)确立的 Assistant 专属持有关系。
