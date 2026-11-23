/**
 * Fork-only plugin: registers `/offload-pull`, which steers the running Agent
 * with the upstream-pull procedure so one slash command starts the whole
 * update. The procedure itself is [`fork/commands/offload-pull.md`](../commands/offload-pull.md);
 * this plugin only hands it to the model and states the rules that must not be
 * left to judgment. It edits no upstream file.
 *
 * @module @phamhung075/dsh-fork-offload-pull
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'

/** Command name, without the leading slash. */
export const COMMAND_NAME = 'offload-pull'

/** Ref the command pulls when the invocation names none. */
export const DEFAULT_REF = 'upstream/master'

/** Runbook the steered instruction tells the Agent to execute. */
export const RUNBOOK = 'fork/commands/offload-pull.md'

/**
 * Build the instruction the command steers into the Agent.
 * @param ref - upstream ref to pull, already defaulted.
 * @returns one model-facing paragraph naming the runbook, the order of its
 * steps, and the actions the run must not take.
 */
export function pullInstruction(ref: string): string {
  return [
    `Run the upstream pull procedure in ${RUNBOOK} for ${ref}, start to finish and in its order:`,
    'preflight, toolchain check, dry run in .worktrees/, real merge on the pull/upstream-<tip> branch,',
    'conflict resolution by the fork/MIGRATION.md verdicts, regeneration, the verification gates,',
    'and the documentation update (MIGRATION.md counts, UPSTREAM-MERGE.md history row).',
    'Do not merge in the live checkout, do not push, and do not restart the GUI that serves 127.0.0.1:3080.',
    'Stop at the first failing gate, report which gates ran and which were skipped, and leave the merge on the pull branch for the owner to fast-forward.',
  ].join(' ')
}

/** Plugin name registered with the loader. */
export const name = 'fork-offload-pull'

/** Services this plugin needs before {@link apply} runs. */
export const inject = ['commands']

/**
 * Register the `/offload-pull` command.
 * @param ctx - owning context; the registration disposes with it.
 */
export function apply(ctx: Context): void {
  ctx.commands.register({
    name: COMMAND_NAME,
    description: 'Pull upstream into deepseek-offload and verify the merge',
    input: { hint: `[ref, default ${DEFAULT_REF}]` },
    handler: async ({ agent, rawInput }) => {
      const ref = rawInput.trim() === '' ? DEFAULT_REF : rawInput.trim()
      // Imported here so the plugin needs no build-time dependency on the LLM package.
      const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: pullInstruction(ref) }],
        source: { kind: 'user' },
      }))
      return { kind: 'success', text: `Running the upstream pull for ${ref}.` }
    },
  })
}
