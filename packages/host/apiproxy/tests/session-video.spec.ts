/** Local-video authorization, opaque grants, fingerprinting, and range serving. */

import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SessionVideoPreparationError, SessionVideoRegistry } from '../src/session-video.ts'

const roots: string[] = []
const sid = (value: string): SessionId => value as SessionId

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-video-'))
  roots.push(root)
  return root
}

function source(cwd: string, assistantPath: string, userText = 'ordinary prompt'): {
  header: SessionHeader
  events: SessionEvent[]
} {
  return {
    header: { version: 0, id: sid('session-video'), createdAt: 1, cwd },
    events: [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 7 } },
      {
        type: 'user/message', seq: 1, time: 2,
        data: createUserMessage({ content: [{ type: 'text', text: userText }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
      { type: 'step/start', seq: 2, time: 3, data: { turn: 7, step: 0 } },
      {
        type: 'assistant/message', seq: 3, time: 4,
        data: {
          turn: 7,
          step: 0,
          message: createAssistantMessage({
            content: [{ type: 'text', text: `rendered path: \`${assistantPath}\`` }],
            source: { provider: 'test', model: 'test' },
          }),
        },
        surfaceOp: 'append',
      },
    ],
  }
}

function tokenOf(src: string): string {
  return new URL(src, 'http://loopback.test').searchParams.get('token') ?? ''
}

async function swappableTarget(
  race: 'after-initial-open' | 'after-verification-open' | 'after-final-realpath',
) {
  const root = await tempRoot()
  const cwd = join(root, 'project')
  const relativePath = 'clip.mp4'
  const inside = join(cwd, 'inside.mp4')
  const outside = join(root, 'outside.mp4')
  await mkdir(cwd)
  await writeFile(inside, 'authorized-inside-file')
  await writeFile(outside, 'unauthorized-outside-file')
  let swapped = false
  let opens = 0
  let targetRealpaths = 0
  const selectedPath = (): string => swapped ? outside : inside
  const swap = (): void => { swapped = true }
  return {
    cwd,
    relativePath,
    fileSystem: {
      async open(_path: string, flags: 'r') {
        const handle = await open(selectedPath(), flags)
        opens++
        if ((race === 'after-initial-open' && opens === 1)
          || (race === 'after-verification-open' && opens === 2)) swap()
        return handle
      },
      async realpath(path: string) {
        if (path === cwd) return realpath(cwd)
        targetRealpaths++
        const canonical = selectedPath()
        if (race === 'after-final-realpath' && targetRealpaths === 2) swap()
        return canonical
      },
    },
    wasSwapped: () => swapped,
    openCount: () => opens,
    targetRealpathCount: () => targetRealpaths,
  }
}

describe('SessionVideoRegistry', () => {
  it('prepares a cwd-relative video once and serves full, HEAD, and single-range responses', async () => {
    const root = await tempRoot()
    const cwd = join(root, 'project')
    await mkdir(cwd)
    const relativePath = 'clip.mp4'
    const bytes = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])
    await writeFile(join(cwd, relativePath), bytes)
    const registry = new SessionVideoRegistry()
    const signal = new AbortController().signal
    const transcript = source(cwd, relativePath)
    const request = { sessionId: sid('session-video'), turn: 7, assistantSeq: 3, path: relativePath }

    const first = await registry.prepare(request, transcript, signal)
    const second = await registry.prepare(request, transcript, signal)
    expect(second).toEqual(first)
    const alternateAuthoredPath = `.${sep}${relativePath}`
    const alternate = await registry.prepare(
      { ...request, path: alternateAuthoredPath },
      source(cwd, alternateAuthoredPath),
      signal,
    )
    expect(alternate.src).not.toBe(first.src)
    expect(first.src).toMatch(/^\/api\/session\.video\?token=[0-9a-f-]{36}$/)
    expect(first.src).not.toContain(relativePath)

    const full = await registry.serve({ token: tokenOf(first.src) }, signal)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('video/mp4')
    expect(full.headers.get('content-length')).toBe('8')
    expect(full.headers.get('cache-control')).toBe('private, no-store')
    expect(full.headers.get('x-content-type-options')).toBe('nosniff')
    expect([...new Uint8Array(await full.arrayBuffer())]).toEqual([...bytes])

    const range = await registry.serve({ token: tokenOf(first.src), range: 'bytes=2-5' }, signal)
    expect(range.status).toBe(206)
    expect(range.headers.get('content-range')).toBe('bytes 2-5/8')
    expect([...new Uint8Array(await range.arrayBuffer())]).toEqual([2, 3, 4, 5])

    const head = await registry.serve({ token: tokenOf(first.src), range: 'bytes=-2', head: true }, signal)
    expect(head.status).toBe(206)
    expect(head.headers.get('content-range')).toBe('bytes 6-7/8')
    expect(await head.text()).toBe('')

    const multiple = await registry.serve({ token: tokenOf(first.src), range: 'bytes=0-1,4-5' }, signal)
    expect(multiple.status).toBe(416)
    expect(multiple.headers.get('content-range')).toBe('bytes */8')

    const aborted = new AbortController()
    aborted.abort()
    await expect(registry.serve({ token: tokenOf(first.src) }, aborted.signal)).rejects.toThrow()
  })

  it('requires a same-turn human reference for an absolute path outside cwd', async () => {
    const root = await tempRoot()
    const cwd = join(root, 'project')
    const outside = join(root, 'outside.mp4')
    await mkdir(cwd)
    await writeFile(outside, 'outside')
    const registry = new SessionVideoRegistry()
    const request = { sessionId: sid('session-video'), turn: 7, assistantSeq: 3, path: outside }
    const signal = new AbortController().signal

    await expect(registry.prepare(request, source(cwd, outside), signal))
      .rejects.toBeInstanceOf(SessionVideoPreparationError)

    await expect(registry.prepare(request, source(cwd, outside, `${outside}.bak`), signal))
      .rejects.toBeInstanceOf(SessionVideoPreparationError)

    const prepared = await registry.prepare(request, source(cwd, outside, `please show \`${outside}\``), signal)
    expect(prepared.src).not.toContain(basename(outside))
    expect((await registry.serve({ token: tokenOf(prepared.src) }, signal)).status).toBe(200)
  })

  it('rejects mismatched transcript coordinates and invalidates a grant when the file changes', async () => {
    const root = await tempRoot()
    const cwd = join(root, 'project')
    const path = join(cwd, 'clip.webm')
    await mkdir(cwd)
    await writeFile(path, 'first')
    const registry = new SessionVideoRegistry()
    const signal = new AbortController().signal
    const transcript = source(cwd, path, path)

    await expect(registry.prepare(
      { sessionId: sid('session-video'), turn: 8, assistantSeq: 3, path },
      transcript,
      signal,
    )).rejects.toBeInstanceOf(SessionVideoPreparationError)

    const prepared = await registry.prepare(
      { sessionId: sid('session-video'), turn: 7, assistantSeq: 3, path },
      transcript,
      signal,
    )
    await writeFile(path, 'changed bytes')
    expect((await registry.serve({ token: tokenOf(prepared.src) }, signal)).status).toBe(404)
  })

  it('does not treat a longer Assistant token as evidence for a path prefix', async () => {
    const root = await tempRoot()
    const cwd = join(root, 'project')
    await mkdir(cwd)
    await writeFile(join(cwd, 'secret.mp4'), 'secret')
    const registry = new SessionVideoRegistry()

    await expect(registry.prepare(
      { sessionId: sid('session-video'), turn: 7, assistantSeq: 3, path: 'secret.mp4' },
      source(cwd, 'secret.mp4.bak'),
      new AbortController().signal,
    )).rejects.toBeInstanceOf(SessionVideoPreparationError)
  })

  it('rejects a path replaced after the initial open', async () => {
    const target = await swappableTarget('after-initial-open')
    const registry = new SessionVideoRegistry(target.fileSystem)

    await expect(registry.prepare(
      { sessionId: sid('session-video'), turn: 7, assistantSeq: 3, path: target.relativePath },
      source(target.cwd, target.relativePath),
      new AbortController().signal,
    )).rejects.toBeInstanceOf(SessionVideoPreparationError)
    expect(target.openCount()).toBe(2)
    expect(target.wasSwapped()).toBe(true)
  })

  it('rejects a path replaced after the independent verification open', async () => {
    const target = await swappableTarget('after-verification-open')
    const registry = new SessionVideoRegistry(target.fileSystem)

    await expect(registry.prepare(
      { sessionId: sid('session-video'), turn: 7, assistantSeq: 3, path: target.relativePath },
      source(target.cwd, target.relativePath),
      new AbortController().signal,
    )).rejects.toBeInstanceOf(SessionVideoPreparationError)
    expect(target.openCount()).toBe(2)
    expect(target.targetRealpathCount()).toBe(2)
    expect(target.wasSwapped()).toBe(true)
  })

  it('invalidates serving when the path is replaced after the final target realpath', async () => {
    const target = await swappableTarget('after-final-realpath')
    const registry = new SessionVideoRegistry(target.fileSystem)
    const signal = new AbortController().signal
    const prepared = await registry.prepare(
      { sessionId: sid('session-video'), turn: 7, assistantSeq: 3, path: target.relativePath },
      source(target.cwd, target.relativePath),
      signal,
    )

    expect(target.targetRealpathCount()).toBe(2)
    expect(target.wasSwapped()).toBe(true)
    expect((await registry.serve({ token: tokenOf(prepared.src) }, signal)).status).toBe(404)
  })
})
