# Agent Note: Authorized local video previews in Web chat

Status: implemented

English | [中文](2026-08-23-web-authorized-local-video-previews.zh.md)

## Problem

An Assistant can repeat a local video path as a complete inline-code token, for example `D:\videos\clip.mp4`, but the Markdown renderer previously kept every such token as code. A browser cannot play the Host file through `file:` and the existing native path opener launches another application instead of providing seekable bytes. Treating model-authored text as a direct filesystem selector would let an Assistant guess arbitrary Host paths, while loading the whole file through the image-attachment RPC would lose HTTP range seeking and amplify memory use.

## Decision

Assistant chat supplies local-video preparation only to the settled closing answer of a completed Turn. Earlier Assistant-step prose, reasoning disclosures, and Tool calls and results stay inert even when they repeat video paths. Within the closing answer, only a complete inline-code token ending in `.m4v`, `.mov`, `.mp4`, `.ogv`, or `.webm`, matched case-insensitively, may request a preview. HTTP(S) inline-code URLs retain their existing external-link behavior. Streaming and interrupted content, fenced code, ordinary prose, tokens inside anchors, unsupported suffixes, and non-file schemes do not prepare local media. The Markdown primitive receives an owner-supplied asynchronous resolver; it renders the original code while authorization is pending or refused, swaps to a bounded native `<video controls playsInline preload="metadata">` only after preparation succeeds, and restores the code if the media load fails.

The browser calls `session.prepareLocalVideo` with the Session id, Turn number, durable Assistant event sequence, and authored path. The Host verifies that the addressed `assistant/message` belongs to that Turn and contains the same path as either a standalone line or a complete one- or two-backtick inline-code token. It resolves relative paths against the Session header's `cwd`, opens the candidate before canonicalization, requires a regular file with a supported suffix, and independently opens the canonical target to confirm that both handles identify the same file. It grants the file when the canonical path is inside the canonical Session workspace. A file outside that workspace is grantable only when the authored path is absolute and an earlier user-authored `user/message` in the same Turn contains that exact path. This explicit-user rule covers files the user deliberately supplied, without turning an Assistant's guessed path into read authority.

Successful preparation returns a same-origin URL containing only an opaque random token. The URL never contains the local path. Tokens live only in the API Proxy process and are reused for the same Session, Turn, Assistant sequence, and path. Preparation canonicalizes again after the independent open, and each media request opens the file once, compares that handle's regular-file identity and metadata with the prepared fingerprint, then streams from the same handle. A single path replacement during preparation or before delivery therefore rejects or invalidates the grant. This portable check does not claim formal containment against a malicious local process that repeatedly performs ABA path replacements between every filesystem observation; Node provides no common Windows, macOS, and Linux `openat` or canonical-path-from-handle API.

`GET` and `HEAD /api/session.video?token=…` serve the prepared file with a fixed video MIME type, `Accept-Ranges: bytes`, accurate `Content-Length`, `private, no-store`, and `nosniff`. One valid byte range returns 206 and `Content-Range`; malformed, multiple, or unsatisfiable ranges return 416 with `bytes */size`. The existing Fetch-to-Node bridge streams the body with backpressure and propagates response cancellation. Both preparation and byte delivery are pinned to loopback same-origin requests; `trustedHosts` does not extend this authority because it is reachability policy rather than authentication.

## Alternatives considered

**Serve `?path=<absolute path>` directly.** This would expose the Host path in browser-visible URLs and make Assistant text an arbitrary filesystem selector. A prepared opaque capability keeps authorization at the Session log and filesystem checks.

**Restrict every preview to the Session workspace.** This is the safest containment rule but rejects an absolute file path the user explicitly supplied from another local application. The exact same-Turn user-message check is the narrow exception.

**Scan and replace rendered DOM nodes from a client plugin.** A mutation observer would bypass the Markdown renderer's streaming and nesting rules and could race React updates. The owner-supplied resolver keeps interpretation in the mdast-to-React pass.

**Prepare every durable Assistant message.** Intermediate tool-step prose often repeats candidate paths while work is still underway. Turning each mention into a player clutters the transcript and spends Host preparation work on text that is not the Turn's answer, so the chat owner attaches the resolver only to the closing message.

**Return the entire file through an RPC blob.** This duplicates the image-attachment path, buffers large videos, and prevents ordinary HTTP range seeking. A tokenized streaming route preserves browser media behavior.

## Consequences

The local path shown in a completed Turn's closing Assistant answer can become an in-chat player when it is workspace-contained or explicitly authorized by the user in that Turn. Identical paths in reasoning, earlier Assistant steps, or Tool calls and results remain text. Unauthorized, missing, changed, unsupported, non-Web, or non-loopback files remain ordinary code. Tokens do not survive Host restart, so replay prepares a new token from the durable Session evidence. Playback still depends on browser support for the file's container and codecs.

The feature changes presentation and Host byte delivery only. The user and Assistant text already exist in the Session log; no new model-visible input, provider format, attachment record, or Session event is introduced. Remote HTTP(S) image-syntax videos remain governed by the separate [remote Markdown video policy](2026-08-23-web-remote-markdown-video-previews.md), and the request fences remain governed by the [API browser-trust boundary](../architecture/2026-07-28-api-browser-trust-boundary.md).
