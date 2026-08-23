import { memo, useMemo } from 'react'
import type { MarkdownLocalVideos } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeViewProps, TurnTailOwnerProps } from '../contract/slots.ts'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

const LOCAL_VIDEO_PATH_PATTERN = /\.(?:m4v|mov|mp4|ogv|webm)$/i
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[a-z]:[\\/]/i
const URI_SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/i

/** Return a supported filesystem-looking path without interpreting or normalizing it. */
function localVideoPath(value: string): string | undefined {
  if (!LOCAL_VIDEO_PATH_PATTERN.test(value)) return undefined
  if (WINDOWS_ABSOLUTE_PATH_PATTERN.test(value)) return value
  return URI_SCHEME_PATTERN.test(value) ? undefined : value
}

/** Streaming, settled, and interrupted Assistant states share one keyed renderer instance. */
export const AssistantNodeView = memo(function AssistantNodeView({
  node, useTurnData, openFile, renderMessageImages, fileMentions, prepareLocalVideo, t,
}: ChatNodeViewProps<'assistant-step'>) {
  const data = node.data
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  const tail = useTurnData('turn-tail')
  const owner = useMemo<TurnTailOwnerProps | undefined>(() => {
    if (turn?.status !== 'closed' || data.finalNode === undefined) return undefined
    if (tail?.closing?.finalNode.seq !== data.finalNode.seq) return undefined
    return { turn, seq: data.finalNode.seq, openFile }
  }, [data.finalNode, openFile, tail, turn])
  const mentions = useMemo(
    () => owner === undefined ? undefined : fileMentions(owner),
    [fileMentions, owner],
  )
  const renderVideoPreviews = owner !== undefined && data.status === 'settled'
  const localVideos = useMemo<MarkdownLocalVideos | undefined>(() => {
    if (
      prepareLocalVideo === undefined
      || !renderVideoPreviews
    ) return undefined
    return {
      resolve: (value, signal) => {
        const path = localVideoPath(value)
        return path === undefined
          ? Promise.resolve(undefined)
          : prepareLocalVideo({ turn: owner.turn.turn, assistantSeq: owner.seq, path }, signal)
      },
    }
  }, [owner, prepareLocalVideo, renderVideoPreviews])
  return (
    <AssistantMarkdown
      blocks={data.blocks}
      streaming={data.status === 'running'}
      interrupted={data.status === 'interrupted'}
      renderMessageImages={renderMessageImages}
      mentions={mentions}
      localVideos={localVideos}
      renderVideoPreviews={renderVideoPreviews}
      t={t}
    />
  )
})
