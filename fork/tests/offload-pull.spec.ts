import { describe, expect, it } from 'vitest'
import { COMMAND_NAME, DEFAULT_REF, RUNBOOK, pullInstruction } from '../offload-pull/src/index.ts'

describe('/offload-pull instruction', () => {
  it('names the runbook, the command, and the requested ref', () => {
    const text = pullInstruction('origin/main')
    expect(COMMAND_NAME).toBe('offload-pull')
    expect(text).toContain(RUNBOOK)
    expect(text).toContain('origin/main')
    expect(text).not.toContain(DEFAULT_REF)
  })

  it('defaults to the upstream branch', () => {
    expect(DEFAULT_REF).toBe('upstream/master')
    expect(pullInstruction(DEFAULT_REF)).toContain('upstream/master')
  })

  it('states the actions the run must not take', () => {
    const text = pullInstruction(DEFAULT_REF)
    expect(text).toContain('Do not merge in the live checkout')
    expect(text).toContain('do not push')
    expect(text).toContain('do not restart the GUI')
    expect(text).toContain('Stop at the first failing gate')
  })

  it('orders the procedure from preflight to handoff', () => {
    const text = pullInstruction(DEFAULT_REF)
    const order = [
      'preflight',
      'toolchain check',
      'dry run',
      'real merge',
      'conflict resolution',
      'regeneration',
      'verification gates',
      'documentation update',
    ]
    let cursor = -1
    for (const step of order) {
      const at = text.indexOf(step)
      expect(at, step).toBeGreaterThan(cursor)
      cursor = at
    }
  })
})
