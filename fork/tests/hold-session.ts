/**
 * Test helper: a Session the Host holds in memory while another writer owns
 * the stored artifact.
 */

import type { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, type SessionHeaderMeta, type SessionId } from '@deepseek-ai/dsh-session'
import { MemorySessionDataService, prepareStoredSession } from '@deepseek-ai/dsh-agent-loop-testkit'

/**
 * Enter and announce a Session over in-memory data, bypassing the mounted persistence backend.
 * @param ctx - Host context with `sessions`; its fiber owns the Session.
 * @param id - identity of the held Session.
 * @param meta - header fields.
 */
export async function holdSessionInMemory(ctx: Context, id: SessionId, meta?: SessionHeaderMeta): Promise<void> {
  const memory = ctx.isolate('sessionData')
  await memory.plugin(MemorySessionDataService)
  const session = prepareStoredSession(ctx, await memory.sessionData.create(buildSessionHeader(id, meta)), { mode: 'create' })
  ctx.effect(function* () {
    yield ctx.sessions.enter(session)
    ctx.sessions.announce(session)
  }, 'fork-tests.holdSessionInMemory()')
}
