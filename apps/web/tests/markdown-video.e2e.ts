// Web e2e scenarios: opted-in Assistant Markdown video previews. Validated
// closed sessions are seeded through the Session API; one separate media
// origin proves remote playback, while real temporary files prove that only
// a user-authorized local path receives an opaque same-origin player URL.
import { createServer, type Server } from 'node:http'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import {
  assertFixtureInventory,
  captureStableAria,
  compareOrRefreshGolden,
  launchWebScaffold,
  seedSession,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/markdown-video', import.meta.url))
const UI_EXPECTED = fileURLToPath(new URL('./snapshots/markdown-video/ui.expected.md', import.meta.url))
const LOCAL_UI_EXPECTED = fileURLToPath(new URL('./snapshots/markdown-video/local-ui.expected.md', import.meta.url))
const MODE = webSnapshotMode()
const SEED_ID = 'markdown-video-web-e2e'
const LOCAL_SEED_ID = 'markdown-local-video-web-e2e'
const REMOTE_ALT = 'Remote test video'
const LOCAL_ALT = 'Local test video'
const WEBM = Buffer.from(
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIGEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggHw7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjIuMy4xMDBXQYxMYXZmNjIuMy4xMDBEiYhAj0AAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIfVdJtd21NRqcgQAitZyDdW5kiIEAhoVWX1ZQOYOBASPjg4Q7msoA4JCwgRC6gRCagQJVsIRVuYEBElTDZ0B/c3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2Mi4zLjEwMHNz2mPAi2PFiH1XSbXdtTUaZ8ilRaOHRU5DT0RFUkSHmExhdmM2Mi4xMS4xMDAgbGlidnB4LXZwOWfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDEuMDAwMDAwMDAwAB9DtnXD54EAo76BAACAgkmDQgAA8AD2BjgkHBhCAAAgQAAim///pRP7gpTejxVKt20n/VT9Ge2UUtNx0mzI/qb3ZUy8JgyAABxTu2uRu4+zgQC3iveBAfGCAajwgQM=',
  'base64',
)

interface VideoOrigin {
  server: Server
  url: string
  requests: Array<{
    method: string | undefined
    path: string | undefined
    range: string | undefined
    referer: string | undefined
  }>
}

/** Resolve a single HTTP byte range against the deterministic video body. */
function requestedSlice(range: string): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (match === null) return undefined
  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return undefined
  const start = rawStart === ''
    ? Math.max(0, WEBM.length - Number(rawEnd))
    : Number(rawStart)
  const end = rawStart === '' || rawEnd === ''
    ? WEBM.length - 1
    : Math.min(Number(rawEnd), WEBM.length - 1)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= WEBM.length) {
    return undefined
  }
  return { start, end }
}

/** Start the deterministic remote-video origin used by this browser scenario. */
async function startVideoOrigin(): Promise<VideoOrigin> {
  const requests: VideoOrigin['requests'] = []
  const server = createServer((request, response) => {
    const range = request.headers.range
    requests.push({
      method: request.method,
      path: request.url,
      range,
      referer: request.headers.referer,
    })
    const selected = range === undefined ? undefined : requestedSlice(range)
    if (range !== undefined && selected === undefined) {
      response.writeHead(416, {
        'content-range': `bytes */${String(WEBM.length)}`,
      })
      response.end()
      return
    }
    const body = selected === undefined
      ? WEBM
      : WEBM.subarray(selected.start, selected.end + 1)
    response.writeHead(selected === undefined ? 200 : 206, {
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'connection': 'close',
      'content-length': body.length,
      'content-type': 'video/webm',
      ...(selected === undefined ? {} : {
        'content-range': `bytes ${String(selected.start)}-${String(selected.end)}/${String(WEBM.length)}`,
      }),
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('video origin did not expose an IP socket')
  }
  return {
    server,
    url: `http://127.0.0.1:${String(address.port)}/clip.webm?token=fixture`,
    requests,
  }
}

/** Stop one media origin after the browser and host release their requests. */
async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve()
      else reject(error)
    })
  })
}

/** Build one closed session with remote and local video image syntax. */
function markdownVideoFixture(remoteUrl: string, cwd: string): string {
  const session = Session.create(SessionId('markdown-video-source'))
  const eventTimeOrigin = new Date().setHours(12, 0, 0, 0)
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Show the Markdown video policy.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Markdown video policy',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{
        type: 'text',
        text: [
          '## Markdown video',
          '',
          `![${REMOTE_ALT}](${remoteUrl})`,
          '',
          `![${LOCAL_ALT}](./local-video.webm)`,
          '',
          'REMOTE_VIDEO_DONE',
        ].join('\n'),
      }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const header = {
    type: 'session',
    version: SESSION_FORMAT_VERSION,
    id: '{{sessionId}}',
    createdAt: 0,
    cwd,
  }
  return [
    JSON.stringify(header),
    ...session.events.map(event => JSON.stringify({
      ...event,
      time: eventTimeOrigin + event.seq * 1_000,
    })),
    '',
  ].join('\n')
}

/** Build one closed session whose user explicitly authorizes one external local video path. */
function localMarkdownVideoFixture(authorizedPath: string, assistantOnlyPath: string, cwd: string): string {
  const session = Session.create(SessionId('markdown-local-video-source'))
  const eventTimeOrigin = new Date().setHours(13, 0, 0, 0)
  session.append('turn/start', { turn: 1 })
  const user = session.append('user/message', createUserMessage({
    content: [{
      type: 'text',
      text: `Preview this exact local video file: \`${authorizedPath}\`.`,
    }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Local Markdown video policy',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{
        type: 'text',
        text: [
          '## Local Markdown video',
          '',
          'Requested local video:',
          '',
          `\`${authorizedPath}\``,
          '',
          'Assistant-only local video:',
          '',
          `\`${assistantOnlyPath}\``,
          '',
          'LOCAL_VIDEO_DONE',
        ].join('\n'),
      }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const header = {
    type: 'session',
    version: SESSION_FORMAT_VERSION,
    id: '{{sessionId}}',
    createdAt: 0,
    cwd,
  }
  return [
    JSON.stringify(header),
    ...session.events.map(event => JSON.stringify({
      ...event,
      time: eventTimeOrigin + event.seq * 1_000,
    })),
    '',
  ].join('\n')
}

function outside(root: string, candidate: string): boolean {
  const relation = relative(root, candidate)
  return relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation)
}

/** Normalize both raw path text and its JSON-escaped rendering in an ARIA snapshot. */
function normalizeSnapshotPath(snapshot: string, path: string, replacement: string): string {
  const jsonEscaped = JSON.stringify(path).slice(1, -1)
  return snapshot
    .split(jsonEscaped).join(replacement)
    .split(path).join(replacement)
}

describe('web e2e: local Markdown video rendering', () => {
  let scaffold: WebScaffold
  let localMediaRoot: string | undefined
  let authorizedLocalPath: string
  let assistantOnlyLocalPath: string
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    localMediaRoot = await realpath(await mkdtemp(join(tmpdir(), 'dsh-web-e2e-video-')))
    authorizedLocalPath = join(localMediaRoot, 'user-authorized.webm')
    assistantOnlyLocalPath = join(localMediaRoot, 'assistant-only.webm')
    await Promise.all([
      writeFile(authorizedLocalPath, WEBM),
      writeFile(assistantOnlyLocalPath, WEBM),
    ])
    scaffold = await launchWebScaffold({})
    if (!outside(scaffold.workspaceCwd, authorizedLocalPath)
      || !outside(scaffold.workspaceCwd, assistantOnlyLocalPath)) {
      throw new Error('local Markdown video fixtures must live outside the session workspace')
    }
    await seedSession(
      scaffold,
      localMarkdownVideoFixture(authorizedLocalPath, assistantOnlyLocalPath, scaffold.workspaceCwd),
      LOCAL_SEED_ID,
    )
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    if (localMediaRoot !== undefined) await rm(localMediaRoot, { recursive: true, force: true })
  })

  it.skipIf(MODE === 'record')('serves a user-authorized external local video without granting Assistant-only paths', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-markdown-local-video'))
    expect(await page.locator('video').count()).toBe(0)

    const groupRow = page.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = page.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()
    await expect.poll(() => page.getByText('LOCAL_VIDEO_DONE', { exact: true }).count(), {
      timeout: 15_000,
    }).toBe(1)
    await expect.poll(async () => {
      const appOrigin = new URL(scaffold.baseUrl).origin
      const sources = await page.locator('video').evaluateAll(elements => elements.map((element) => {
        const player = element as HTMLVideoElement
        return { currentSrc: player.currentSrc, readyState: player.readyState }
      }))
      return sources.find(source => source.currentSrc !== ''
        && new URL(source.currentSrc).origin === appOrigin)?.readyState ?? 0
    }, { timeout: 15_000 }).toBeGreaterThan(0)

    const appOrigin = new URL(scaffold.baseUrl).origin
    const sources = await page.locator('video').evaluateAll(elements => elements.map((element) => {
      const player = element as HTMLVideoElement
      return { currentSrc: player.currentSrc, readyState: player.readyState }
    }))
    expect(sources).toHaveLength(1)
    const local = sources[0]
    expect(local).toBeDefined()
    const currentSrc = local!.currentSrc
    const currentUrl = new URL(currentSrc)
    expect(currentUrl.origin).toBe(appOrigin)
    expect(currentUrl.pathname).toBe('/api/session.video')
    expect([...currentUrl.searchParams.keys()]).toEqual(['token'])
    const token = currentUrl.searchParams.get('token')
    expect(token).not.toBeNull()
    expect(token).not.toBe('')
    expect(currentSrc).not.toContain(authorizedLocalPath)
    expect(currentSrc).not.toContain(encodeURIComponent(authorizedLocalPath))
    expect(decodeURIComponent(currentSrc)).not.toContain(authorizedLocalPath)

    const range = await page.request.get(currentSrc, {
      headers: { range: 'bytes=0-15' },
    })
    expect(range.status()).toBe(206)
    expect(range.headers()['accept-ranges']).toBe('bytes')
    expect(range.headers()['content-range']).toBe(`bytes 0-15/${String(WEBM.length)}`)
    expect((await range.body()).byteLength).toBe(16)

    expect(await page.locator('code').filter({ hasText: assistantOnlyLocalPath }).count()).toBe(1)
    expect(await page.locator('video').count()).toBe(1)
    const stableAria = (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .split(LOCAL_SEED_ID).join('{{seededId}}')
    const snapshot = normalizeSnapshotPath(
      normalizeSnapshotPath(stableAria, authorizedLocalPath, '{{authorizedLocalVideoPath}}'),
      assistantOnlyLocalPath,
      '{{assistantOnlyLocalVideoPath}}',
    )
    await compareOrRefreshGolden(LOCAL_UI_EXPECTED, snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['local-ui.expected.md', 'ui.expected.md'])
  }, 60_000)
})

describe('web e2e: remote Markdown video rendering', () => {
  let scaffold: WebScaffold
  let videoOrigin: VideoOrigin
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    videoOrigin = await startVideoOrigin()
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, markdownVideoFixture(videoOrigin.url, scaffold.workspaceCwd), SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    await stopServer(videoOrigin.server)
  })

  it.skipIf(MODE === 'record')('loads the settled remote video and matches the conversation golden', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-markdown-video'))
    expect(videoOrigin.requests).toEqual([])
    const groupRow = page.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = page.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()
    await expect.poll(() => page.getByText('REMOTE_VIDEO_DONE', { exact: true }).count(), {
      timeout: 15_000,
    }).toBe(1)

    const video = page.locator(`video[aria-label="${REMOTE_ALT}"]`)
    await video.waitFor({ timeout: 10_000 })
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState), {
      timeout: 10_000,
    }).toBeGreaterThan(0)
    expect(await video.evaluate((element) => {
      const player = element as HTMLVideoElement
      const computed = getComputedStyle(player)
      return {
        autoplay: player.hasAttribute('autoplay'),
        backgroundColor: computed.backgroundColor,
        borderRadius: computed.borderRadius,
        controls: player.hasAttribute('controls'),
        errorFree: player.error === null,
        loop: player.hasAttribute('loop'),
        maxHeight: computed.maxHeight,
        maxWidth: computed.maxWidth,
        objectFit: computed.objectFit,
        playsInline: player.hasAttribute('playsinline'),
        preload: player.getAttribute('preload'),
        videoHeight: player.videoHeight,
        videoWidth: player.videoWidth,
        width: computed.width,
      }
    })).toEqual({
      autoplay: false,
      backgroundColor: 'rgb(0, 0, 0)',
      borderRadius: '8px',
      controls: true,
      errorFree: true,
      loop: false,
      maxHeight: '480px',
      maxWidth: '100%',
      objectFit: 'contain',
      playsInline: true,
      preload: 'metadata',
      videoHeight: 16,
      videoWidth: 16,
      width: '748px',
    })
    expect(await page.locator('video').count()).toBe(1)
    expect(await page.getByText(LOCAL_ALT, { exact: true }).count()).toBe(1)
    expect(videoOrigin.requests.length).toBeGreaterThan(0)
    expect(videoOrigin.requests.every(request => request.path === '/clip.webm?token=fixture')).toBe(true)
    const appOrigin = new URL(scaffold.baseUrl).origin
    expect(videoOrigin.requests.every((request) => {
      return request.referer !== undefined && new URL(request.referer).origin === appOrigin
    })).toBe(true)

    const snapshot = (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .split(SEED_ID).join('{{seededId}}')
    await compareOrRefreshGolden(UI_EXPECTED, snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['local-ui.expected.md', 'ui.expected.md'])
  }, 60_000)
})
