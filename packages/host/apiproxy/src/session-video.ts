/** Authorized local-video preparation and byte serving for one API-proxy lifetime. */

import { randomUUID } from 'node:crypto'
import { open as openFile, realpath as canonicalize, type FileHandle } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep, extname, win32 } from 'node:path'
import { Readable } from 'node:stream'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'

const VIDEO_MEDIA_TYPES = new Map<string, string>([
  ['.m4v', 'video/x-m4v'],
  ['.mov', 'video/quicktime'],
  ['.mp4', 'video/mp4'],
  ['.ogv', 'video/ogg'],
  ['.webm', 'video/webm'],
])

interface FileFingerprint {
  dev: string
  ino: string
  mode: string
  size: string
  mtimeNs: string
  ctimeNs: string
}

interface PreparedVideo {
  token: string
  key: string
  path: string
  mediaType: string
  fingerprint: FileFingerprint
}

interface ByteRange {
  start: number
  end: number
}

interface SessionVideoFileSystem {
  open(path: string, flags: 'r'): Promise<FileHandle>
  realpath(path: string): Promise<string>
}

const NODE_FILE_SYSTEM: SessionVideoFileSystem = {
  open: openFile,
  realpath: canonicalize,
}

/** Inputs bound to the transcript event that exposed a local path. */
export interface SessionVideoPrepareRequest {
  sessionId: SessionId
  turn: number
  assistantSeq: number
  path: string
}

/** Stable session prefix used to authorize one local-video path. */
export interface SessionVideoSource {
  header: SessionHeader
  events: readonly SessionEvent[]
}

/** Expected refusal while preparing a path that the transcript did not authorize. */
export class SessionVideoPreparationError extends Error {
  override readonly name = 'SessionVideoPreparationError'
}

function preparationError(): SessionVideoPreparationError {
  return new SessionVideoPreparationError('The local video path is unavailable or is not authorized by this message.')
}

function textHasExactPathMention(text: string, path: string): boolean {
  if (text.split(/\r?\n/u).some(line => line.trim() === path)) return true
  // The chat renderer prepares inline code, never fenced code. Accept the
  // ordinary one/two-backtick Markdown forms conservatively and require the
  // whole code-span payload to equal the authored path.
  const codeSpans = /(?<!`)(`{1,2})(?!`)([^`\r\n]*?)\1(?!`)/gu
  for (const match of text.matchAll(codeSpans)) {
    if ((match[2] ?? '').trim() === path) return true
  }
  return false
}

function contentHasExactPathMention(content: readonly unknown[], path: string): boolean {
  return content.some((block) => {
    if (typeof block !== 'object' || block === null) return false
    const candidate = block as { type?: unknown; text?: unknown }
    return candidate.type === 'text'
      && typeof candidate.text === 'string'
      && textHasExactPathMention(candidate.text, path)
  })
}

function assistantReferencesPath(
  events: readonly SessionEvent[],
  turn: number,
  assistantSeq: number,
  path: string,
): boolean {
  const event = events.find(candidate => candidate.seq === assistantSeq)
  return event?.type === 'assistant/message'
    && event.data.turn === turn
    && contentHasExactPathMention(event.data.message.content, path)
}

function userReferencesExternalPath(
  events: readonly SessionEvent[],
  turn: number,
  assistantSeq: number,
  path: string,
): boolean {
  let openTurn: number | undefined
  for (const event of events) {
    if (event.seq >= assistantSeq) break
    if (event.type === 'turn/start') {
      openTurn = event.data.turn
      continue
    }
    if (event.type === 'turn/end') {
      if (openTurn === event.data.turn) openTurn = undefined
      continue
    }
    if (event.type === 'user/message'
      && openTurn === turn
      && event.data.source.kind === 'user'
      && contentHasExactPathMention(event.data.content, path)) {
      return true
    }
  }
  return false
}

function fingerprintOf(stats: Awaited<ReturnType<FileHandle['stat']>>): FileFingerprint {
  const bigintStats = stats as unknown as {
    dev: bigint
    ino: bigint
    mode: bigint
    size: bigint
    mtimeNs: bigint
    ctimeNs: bigint
  }
  return {
    dev: String(bigintStats.dev),
    ino: String(bigintStats.ino),
    mode: String(bigintStats.mode),
    size: String(bigintStats.size),
    mtimeNs: String(bigintStats.mtimeNs),
    ctimeNs: String(bigintStats.ctimeNs),
  }
}

async function fingerprint(handle: FileHandle): Promise<{
  fingerprint: FileFingerprint
  regular: boolean
  size: bigint
}> {
  const stats = await handle.stat({ bigint: true })
  return { fingerprint: fingerprintOf(stats), regular: stats.isFile(), size: stats.size }
}

function fingerprintsEqual(left: FileFingerprint, right: FileFingerprint): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
}

function fingerprintKey(
  request: SessionVideoPrepareRequest,
  canonicalPath: string,
  value: FileFingerprint,
): string {
  return JSON.stringify([
    request.sessionId,
    request.turn,
    request.assistantSeq,
    request.path,
    canonicalPath,
    value.dev,
    value.ino,
    value.mode,
    value.size,
    value.mtimeNs,
    value.ctimeNs,
  ])
}

function isWithin(cwd: string, target: string): boolean {
  const fromCwd = relative(cwd, target)
  return fromCwd === ''
    || (fromCwd !== '..' && !fromCwd.startsWith(`..${sep}`) && !isAbsolute(fromCwd))
}

function inputIsAbsolute(path: string): boolean {
  return isAbsolute(path) || win32.isAbsolute(path)
}

function parseRange(value: string | undefined, size: number): ByteRange | undefined | null {
  if (value === undefined) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim())
  if (match === null) return null
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (rawStart === '' && rawEnd === '') return null
  if (size === 0) return null

  const limit = BigInt(size)
  if (rawStart === '') {
    const suffix = BigInt(rawEnd)
    if (suffix === 0n) return null
    const length = suffix > limit ? limit : suffix
    return { start: Number(limit - length), end: size - 1 }
  }

  const start = BigInt(rawStart)
  if (start >= limit) return null
  const requestedEnd = rawEnd === '' ? limit - 1n : BigInt(rawEnd)
  if (requestedEnd < start) return null
  const end = requestedEnd >= limit ? limit - 1n : requestedEnd
  return { start: Number(start), end: Number(end) }
}

function baseHeaders(mediaType?: string): Headers {
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  })
  if (mediaType !== undefined) headers.set('content-type', mediaType)
  return headers
}

/**
 * Keeps opaque local-video grants for exactly one {@code createApiProxy}
 * lifetime and serves bytes only while the opened file still has the
 * fingerprint captured during preparation.
 */
export class SessionVideoRegistry {
  private readonly byToken = new Map<string, PreparedVideo>()
  private readonly tokenByKey = new Map<string, string>()

  /**
   * @param fileSystem - filesystem operations; production uses Node directly,
   * while tests can interpose a deterministic path-replacement race.
   */
  constructor(private readonly fileSystem: SessionVideoFileSystem = NODE_FILE_SYSTEM) {}

  /**
   * Authorizes a path against one assistant message and stores an opaque grant.
   * @param request - the transcript identity and literal path the client saw.
   * @param source - one stable session header and event prefix.
   * @param signal - caller cancellation checked around filesystem operations.
   * @returns a same-origin URL containing only a random opaque token.
   */
  async prepare(
    request: SessionVideoPrepareRequest,
    source: SessionVideoSource,
    signal: AbortSignal,
  ): Promise<{ src: string }> {
    signal.throwIfAborted()
    if (source.header.id !== request.sessionId
      || request.path.length === 0
      || request.path.includes('\0')) throw preparationError()
    if (!assistantReferencesPath(source.events, request.turn, request.assistantSeq, request.path)) {
      throw preparationError()
    }

    const absoluteInput = inputIsAbsolute(request.path)
    if (!absoluteInput && source.header.cwd === undefined) throw preparationError()
    const candidate = absoluteInput
      ? request.path
      : resolve(source.header.cwd as string, request.path)

    let handle: FileHandle | undefined
    let verificationHandle: FileHandle | undefined
    try {
      // Open first and retain this descriptor through authorization. The
      // fingerprint therefore names the object that was actually selected,
      // rather than a path observed before a later open.
      handle = await this.fileSystem.open(candidate, 'r')
      signal.throwIfAborted()
      const captured = await fingerprint(handle)
      signal.throwIfAborted()
      if (!captured.regular || captured.size > BigInt(Number.MAX_SAFE_INTEGER)) throw preparationError()

      const canonicalTarget = await this.fileSystem.realpath(candidate)
      signal.throwIfAborted()
      const mediaType = VIDEO_MEDIA_TYPES.get(extname(canonicalTarget).toLowerCase())
      if (mediaType === undefined) throw preparationError()

      // Independently open the canonical name and compare handle identities.
      // A final-component or parent-directory replacement between realpath
      // and open therefore fails instead of transferring authorization to the
      // replacement. Re-canonicalizing after that open also detects a path
      // that moved while the independent handle was acquired.
      verificationHandle = await this.fileSystem.open(canonicalTarget, 'r')
      signal.throwIfAborted()
      const verified = await fingerprint(verificationHandle)
      signal.throwIfAborted()
      if (!verified.regular || !fingerprintsEqual(captured.fingerprint, verified.fingerprint)) {
        throw preparationError()
      }
      if (await this.fileSystem.realpath(canonicalTarget) !== canonicalTarget) throw preparationError()
      signal.throwIfAborted()

      let insideCwd = false
      if (source.header.cwd !== undefined) {
        try {
          insideCwd = isWithin(await this.fileSystem.realpath(source.header.cwd), canonicalTarget)
        } catch {
          // An unavailable cwd cannot prove containment; the explicit external
          // path rule below remains independently sufficient.
        }
      }
      signal.throwIfAborted()
      if (!insideCwd && (!absoluteInput || !userReferencesExternalPath(
        source.events,
        request.turn,
        request.assistantSeq,
        request.path,
      ))) {
        throw preparationError()
      }

      const key = fingerprintKey(request, canonicalTarget, captured.fingerprint)
      const reusable = this.tokenByKey.get(key)
      if (reusable !== undefined && this.byToken.has(reusable)) {
        return { src: `/api/session.video?token=${encodeURIComponent(reusable)}` }
      }
      const token = randomUUID()
      const prepared: PreparedVideo = {
        token,
        key,
        path: canonicalTarget,
        mediaType,
        fingerprint: captured.fingerprint,
      }
      this.byToken.set(token, prepared)
      this.tokenByKey.set(key, token)
      return { src: `/api/session.video?token=${encodeURIComponent(token)}` }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (error instanceof SessionVideoPreparationError) throw error
      throw preparationError()
    } finally {
      if (verificationHandle !== undefined) {
        try {
          await verificationHandle.close()
        } catch {
          // The only expected close failure is an already-closed handle; the
          // identity comparison no longer needs this descriptor.
        }
      }
      if (handle !== undefined) {
        try {
          await handle.close()
        } catch {
          // The only expected close failure is an already-closed handle; the
          // preparation result never depends on a second close attempt.
        }
      }
    }
  }

  /**
   * Opens and fingerprints an authorized file, then serves a full or single
   * byte-range response without exposing its path.
   * @param request - opaque token plus transport-derived range/head facts.
   * @param signal - request cancellation propagated to the file stream.
   * @returns a 200/206 response, 416 for an invalid range, or 404 for an
   * unknown, missing, or changed grant.
   */
  async serve(
    request: { token: string; range?: string; head?: boolean },
    signal: AbortSignal,
  ): Promise<Response> {
    signal.throwIfAborted()
    const prepared = this.byToken.get(request.token)
    if (prepared === undefined) {
      return new Response('video not found', { status: 404, headers: baseHeaders() })
    }

    let handle: FileHandle | undefined
    let fileStream: ReturnType<FileHandle['createReadStream']> | undefined
    let streaming = false
    try {
      handle = await this.fileSystem.open(prepared.path, 'r')
      signal.throwIfAborted()
      const current = await fingerprint(handle)
      signal.throwIfAborted()
      if (!current.regular || !fingerprintsEqual(current.fingerprint, prepared.fingerprint)) {
        this.remove(prepared)
        return new Response('video not found', { status: 404, headers: baseHeaders() })
      }

      const size = Number(current.size)
      const range = parseRange(request.range, size)
      const headers = baseHeaders(prepared.mediaType)
      if (range === null) {
        headers.set('content-range', `bytes */${String(size)}`)
        headers.set('content-length', '0')
        return new Response(null, { status: 416, headers })
      }

      const start = range?.start ?? 0
      const end = range?.end ?? size - 1
      const length = size === 0 ? 0 : end - start + 1
      headers.set('content-length', String(length))
      if (range !== undefined) headers.set('content-range', `bytes ${String(start)}-${String(end)}/${String(size)}`)
      const status = range === undefined ? 200 : 206
      if (request.head === true || length === 0) return new Response(null, { status, headers })

      fileStream = handle.createReadStream({ start, end, autoClose: true, signal })
      const response = new Response(Readable.toWeb(fileStream) as ReadableStream<Uint8Array>, { status, headers })
      streaming = true
      return response
    } catch {
      fileStream?.destroy()
      signal.throwIfAborted()
      this.remove(prepared)
      return new Response('video not found', { status: 404, headers: baseHeaders() })
    } finally {
      if (!streaming && handle !== undefined) {
        try {
          await handle.close()
        } catch {
          // The only expected close failure is an already-closed handle; a
          // bodyless/error response has no remaining file resource to use.
        }
      }
    }
  }

  private remove(prepared: PreparedVideo): void {
    this.byToken.delete(prepared.token)
    if (this.tokenByKey.get(prepared.key) === prepared.token) this.tokenByKey.delete(prepared.key)
  }
}
