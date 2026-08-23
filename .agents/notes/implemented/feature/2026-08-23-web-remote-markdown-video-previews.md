# Agent Note: Remote Web Markdown video previews

Status: implemented

English | [中文](2026-08-23-web-remote-markdown-video-previews.zh.md)

## Problem

GFM has image syntax but no video node. Assistant output can reference a remotely hosted video, yet an image destination such as `![demo](https://example.test/demo.mp4)` otherwise becomes a broken `<img>`. Raw HTML is deliberately literal, so a model cannot use a hand-authored `<video>` element instead.

## Decision

`MarkdownText` exposes an explicit `renderRemoteVideos` option. `AssistantMarkdown` enables it only for the settled closing answer of a completed Turn; reasoning disclosures, earlier Assistant-step prose, and Tool calls and results do not mount players. With that option enabled, direct or reference image syntax becomes a video preview when the normalized destination is an absolute HTTP(S) URL whose pathname ends in `.m4v`, `.mov`, `.mp4`, `.ogv`, or `.webm`. Matching is case-insensitive and ignores the query and fragment. Other `MarkdownText` consumers keep the default image behavior.

While assistant content streams, a matching destination renders only its alt text and does not mount a media element. After the message settles, it renders a bounded native `<video>` with controls, `playsInline`, and `preload="metadata"`; autoplay and looping remain disabled. A non-empty alt value labels the player and remains child text for user agents that cannot render the `<video>` element; media-load and codec errors use the browser's native player state rather than a separate alt-text error view. Image syntax nested in a link stays linked alt text so video controls never become interactive descendants of an anchor.

Relative paths, absolute local paths, `file:`, `data:`, `blob:`, `javascript:`, and raw `<video>` HTML remain inert as image destinations under this policy. Absolute HTTP(S) destinations with other suffixes retain the existing `<img>` behavior. The browser requests the remote media directly after finalization, so the media origin can observe the request, client network address, referrer, and credentials permitted by browser policy. The browser's container and codec support determines whether playback succeeds. This remote image-syntax path adds no host proxy, session event, provider format, or attachment behavior; settled inline-code local paths use the separately reviewed [authorized local video policy](2026-08-23-web-authorized-local-video-previews.md).

## Alternatives considered

**Allow raw `<video>` HTML.** This would bypass the renderer's React-owned element policy and expand the raw-HTML attack surface for untrusted model output.

**Enable video promotion for every Markdown consumer.** This would make search results and other Markdown surfaces initiate media requests from content whose owner did not choose that behavior. An explicit option keeps the network effect with Assistant chat.

**Enable previews for every Assistant text node.** Intermediate tool-step prose can repeat incidental media references before the Turn reaches an answer. Restricting the option to the closing message prevents those references from multiplying players and metadata requests.

**Mount players during streaming.** Incremental reparsing could repeatedly create media elements and request provisional URLs. Deferring the player until finalization keeps streaming output inert.

**Proxy videos or resolve local paths through the host.** Either design would add arbitrary outbound fetching or host-file authority, redirect and size policy, and a new protocol. Those capabilities require separate review.

**Use `preload="none"`.** This avoids the metadata request until playback but withholds duration and intrinsic dimensions. Metadata preload provides a useful settled preview while preserving explicit controls and no autoplay.

## Consequences

Settled and replayed closing Assistant answers can preview common remote video files with standard Markdown image syntax, while reasoning, earlier Assistant steps, Tool calls and results, streaming content, and local image destinations do not initiate remote video requests through this policy. The player may still fail when the server omits required media or range support, the format carries an unsupported codec, or browser policy blocks the request. Session logs and provider messages remain unchanged because the source text is already durable Assistant Markdown.

This decision extends the [remote Markdown image policy](2026-07-30-web-remote-markdown-images.md) and retains the Assistant-only ownership established by the [Assistant Markdown renderer](2026-07-23-web-assistant-markdown.md).
