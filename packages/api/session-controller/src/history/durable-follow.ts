/** Durable follow of a Session that another process runs. */

import type { Context } from '@deepseek-ai/cordis'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionSeqCursor } from '@deepseek-ai/dsh-session'
import type {
  SessionAppendSubscription,
  SessionAppends,
  SessionStreamRecord,
  SessionStreamSubscription,
  SessionStreams,
} from '@deepseek-ai/dsh-session-persistence'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { entryFor } from '../history.ts'
import type { SessionAssistantStreamFrame, SessionFollowFrame } from '../types.ts'
import type { ListenerBuffer } from './listener.ts'

/** One side-channel record held until the opening cut is known. */
interface FollowStreamItem {
  /** The record exactly as the publishing process serialized it. */
  readonly record: SessionStreamRecord
  /** Arrival position in this connection, compared against the opening cut. */
  readonly ordinal: number
}

/**
 * Follows a Session this Host does not run through its durable appends and its
 * live-frame side channel, feeding the queue an in-process follow uses.
 *
 * A Session another process runs publishes nothing on this process's event bus,
 * so without these subscriptions its transcript freezes until the next reload.
 * Both subscriptions open before the opening snapshot is read: an event durable
 * in between arrives here and falls at or below the snapshot cursor, where the
 * cut drops it, and a frame published in between is superseded by the opening
 * baseline and dropped by ordinal.
 *
 * Presence is deployment-shaped: a backend that cannot observe foreign appends
 * registers no service, and a Host that runs the Session takes the in-process
 * bus instead. The consumer reads `ctx.get`, never the service property.
 */
export class DurableFollow implements Disposable {
  private cursor = -1
  private ordinalCut = 0
  private ordinal = 0
  private events: { append(item: SessionEvent): void } | undefined
  private streams: { append(item: FollowStreamItem): void } | undefined
  private capture: (action: () => void) => void = (action) => { action() }
  private readonly stops: (() => void)[] = []

  private constructor(
    private readonly ctx: Context,
    private readonly sessionId: SessionId,
  ) {}

  /**
   * Open the observers of a Session this Host does not run.
   * @param ctx - Host context carrying the durable-append and side-channel services.
   * @param sessionId - Session to follow.
   * @param assistantStream - whether the caller opted into live assistant frames.
   * @param signal - follow cancellation, which also ends both subscriptions.
   * @param queue - the connection's shared output queue.
   * @returns the open follow, or `undefined` when this Host runs the Session,
   *   the deployment registers no append observer, or that observer refuses it.
   */
  static async open(
    ctx: Context,
    sessionId: SessionId,
    assistantStream: boolean,
    signal: AbortSignal,
    queue: Pick<ListenerBuffer<SessionFollowFrame>, 'createInput' | 'capture'>,
  ): Promise<DurableFollow | undefined> {
    const appends = ctx.get('sessionAppends')
    if (appends === undefined || ctx.sessions.get(sessionId) !== undefined) return undefined
    const follow = new DurableFollow(ctx, sessionId)
    follow.capture = (action) => { queue.capture(action) }
    try {
      const subscription = await follow.watch(appends, sessionId, signal)
      if (subscription === undefined) return undefined
      follow.bindEvents(queue)
      follow.pump(subscription, 'durable follow')
      if (assistantStream) {
        const streams = ctx.get('sessionStreams')
        if (streams !== undefined) {
          const live = await follow.watchStreams(streams, sessionId, signal)
          if (live !== undefined) {
            follow.bindStreams(queue)
            follow.pumpStreams(live)
          }
        }
      }
      return follow
    } catch (error: unknown) {
      follow[Symbol.dispose]()
      throw error
    }
  }

  /**
   * Set the opening cut after the snapshot has been read.
   * @param cursor - inclusive durable seq the opening snapshot already covers.
   */
  setCut(cursor: number): void {
    this.cursor = cursor
    this.ordinalCut = this.ordinal
  }

  private bindEvents(queue: Pick<ListenerBuffer<SessionFollowFrame>, 'createInput'>): void {
    let next: number | undefined
    const input = queue.createInput<SessionEvent>((event) => {
      // A repair may replay events this cursor already passed; only a forward gap is fatal.
      if (event.seq <= this.cursor) return []
      next ??= this.cursor + 1
      if (event.seq !== next) {
        throw new RemoteError('gateway/internal', `session event stream skipped seq ${String(next)}`, {})
      }
      next = event.seq + 1
      return [entryFor(event)]
    })
    this.events = input
    this.stops.push(() => { this.events = undefined })
  }

  private bindStreams(queue: Pick<ListenerBuffer<SessionFollowFrame>, 'createInput'>): void {
    const input = queue.createInput<FollowStreamItem>((item) => {
      if (item.ordinal <= this.ordinalCut) return []
      const frame = channelAssistantStreamFrame(item.record.frame)
      if (frame === undefined) {
        this.ctx.logger.warn(`session-controller: live-frame follow of "${this.sessionId}" skipped an unreadable frame`)
        return []
      }
      return [{
        type: 'assistant-stream',
        frame: wireAssistantStreamFrame(frame, cursorBeforeNext(SessionLogOffset(item.record.seq))),
      }]
    })
    this.streams = input
    this.stops.push(() => { this.streams = undefined })
  }

  /**
   * Subscribe to the durable appends of the followed Session.
   * @param appends - the registered durable-append observer.
   * @param id - the followed Session.
   * @param signal - the follow's cancellation.
   * @returns the subscription, or `undefined` when the backend refuses this Session.
   */
  private async watch(
    appends: SessionAppends, id: SessionId, signal: AbortSignal,
  ): Promise<SessionAppendSubscription | undefined> {
    try {
      return await appends.watch(id, { signal })
    } catch (error: unknown) {
      // The snapshot read reports a Session with no artifact at all; a backend
      // that refuses this one leaves the in-process source, which publishes nothing here.
      this.ctx.logger.warn(`session-controller: durable follow of "${id}" is unavailable: ${String(error)}`)
      return undefined
    }
  }

  /**
   * Subscribe to the live-frame side channel of the followed Session.
   * @param streams - the registered live-frame side channel.
   * @param id - the followed Session.
   * @param signal - the follow's cancellation.
   * @returns the subscription, or `undefined` when the backend refuses this Session.
   */
  private async watchStreams(
    streams: SessionStreams, id: SessionId, signal: AbortSignal,
  ): Promise<SessionStreamSubscription | undefined> {
    try {
      return await streams.watch(id, { signal })
    } catch (error: unknown) {
      // A Session with no artifact is reported by the snapshot read; a backend
      // that refuses this one keeps the committed rows and drops live frames.
      this.ctx.logger.warn(`session-controller: live-frame follow of "${id}" is unavailable: ${String(error)}`)
      return undefined
    }
  }

  private pump(subscription: SessionAppendSubscription, label: string): void {
    const task = (async () => {
      try {
        for await (const batch of subscription.events) {
          for (const event of batch) this.capture(() => { this.events?.append(event) })
        }
      } catch (error: unknown) {
        this.ctx.logger.warn(`session-controller: ${label} of "${this.sessionId}" failed: ${String(error)}`)
      }
    })()
    this.stops.push(() => { subscription.close(); void task })
  }

  private pumpStreams(subscription: SessionStreamSubscription): void {
    const task = (async () => {
      try {
        for await (const batch of subscription.frames) {
          for (const record of batch) {
            this.capture(() => { this.streams?.append({ record, ordinal: ++this.ordinal }) })
          }
        }
      } catch (error: unknown) {
        this.ctx.logger.warn(`session-controller: live-frame follow of "${this.sessionId}" failed: ${String(error)}`)
      }
    })()
    this.stops.push(() => { subscription.close(); void task })
  }

  [Symbol.dispose](): void {
    for (const stop of this.stops.splice(0).reverse()) stop()
  }
}

/**
 * @param nextSeq - the next durable seq the frame precedes.
 * @returns the seq the frame started less than one, or -1 before any event.
 */
function cursorBeforeNext(nextSeq: number): SessionSeqCursor {
  return nextSeq === 0 ? -1 : SessionSeq(nextSeq - 1)
}

/**
 * Convert one publisher frame to its wire form.
 * @param frame - the frame the publisher serialized.
 * @param durableCursor - durable seq the frame started less than one.
 * @returns the browser wire frame.
 */
function wireAssistantStreamFrame(
  frame: AssistantStreamFrame,
  durableCursor: SessionSeqCursor,
): SessionAssistantStreamFrame {
  if (frame.type === 'start') return { ...frame, startedAfterSeq: durableCursor }
  if (frame.type === 'end') return frame
  return { ...frame, chunk: frame.chunk as JsonValue }
}

/**
 * Decode one side-channel frame at the file boundary. The channel carries the
 * loop's frame vocabulary, but bytes written by another process are not trusted
 * blindly: only the discriminant is checked here, because the client validates
 * chunk internals and an unknown frame is presentation data that must not reach
 * the wire.
 * @param value - one frame value read from the side channel.
 * @returns the frame, or `undefined` when it is not a stream frame.
 */
function channelAssistantStreamFrame(value: JsonValue): AssistantStreamFrame | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const type = value.type
  if (type !== 'start' && type !== 'chunk' && type !== 'end') return undefined
  return value as unknown as AssistantStreamFrame
}
