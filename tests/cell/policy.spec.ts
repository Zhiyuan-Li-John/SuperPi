import { describe, expect, test } from 'vitest'
import { everySource, ownerPolicy } from '../../src/cell/policy.ts'
import { Engine, type Candidate, MemoryRepositories, type Trigger, UserError } from '../../src/core/index.ts'
import { memoryOutbox, said } from '../fixtures/engine.ts'

describe('the owner\'s Policy', () => {
  const setup = () => {
    const repo = new MemoryRepositories()
    const candidates: Candidate[] = []
    const engine = new Engine({ repo, policy: ownerPolicy, scope: everySource, outbox: memoryOutbox(),
      assessor: { request: (candidate) => void candidates.push(candidate) }, executor: { start: () => {}, deliver: () => {}, stop: () => {} } })
    const receive = (trigger: Trigger) => {
      const result = engine.receive(trigger)
      engine.evaluateDue()
      return result
    }
    return { repo, engine, candidates, receive }
  }

  test('a message the person addresses to the agent is an explicit request, which can be accepted', () => {
    const { repo, engine, candidates, receive } = setup()
    expect(receive(said('m1'))).toBe('stored')
    expect(candidates).toMatchObject([{ strength: 'explicit', policyVersion: 'owner-1', triggers: [{ id: 'm1' }] }])
    expect(repo.threads.get('terminal:m1')!.evaluating).toMatchObject({ basis: { source: 'terminal', via: 'addressed', addressed: 'direct' } })

    engine.decide('m1', { evalId: candidates[0]!.evalId, kind: 'accept', title: 'fix', scope: 'fix', reason: 'asked' })
    expect(repo.tickets.list()).toMatchObject([{ mandate: { strength: 'explicit', policyVersion: 'owner-1' } }])
  })

  test('what a bot wrote, or what is not addressed to the agent, starts no Eval and is recorded as ignored', () => {
    const { repo, candidates, receive } = setup()
    expect(receive({ ...said('ci'), human: false })).toBe('stored')
    const { addressed: _, ...unaddressed } = said('chatter')
    expect(receive(unaddressed)).toBe('stored')

    expect(candidates).toEqual([])
    expect(repo.decisions.byThread('terminal:ci')).toMatchObject([{ kind: 'ignore', reason: [{ code: 'not_human', triggerId: 'ci' }] }])
    expect(repo.decisions.byThread('terminal:chatter')).toMatchObject([{ kind: 'ignore', reason: [{ code: 'not_addressed', triggerId: 'chatter' }] }])
  })

  test('nothing is accepted proactively, and an ended ticket\'s Mandate still holds', () => {
    const { engine, receive } = setup()
    receive({ ...said('ci'), human: false })
    expect(() => engine.decide('ci', { kind: 'accept', title: 'fix', scope: 'fix', reason: 'looks broken' })).toThrow(UserError)
    const policy = ownerPolicy()
    expect(policy.admitsInferred(['any-rule'])).toBe(false)
    expect(policy.revalidate({ strength: 'explicit', policyVersion: 'owner-0', basis: { via: 'listed' }, actor: { source: 'terminal', id: 'u' }, scope: '' })).toBe(true)
    expect([policy.paused, policy.evalTimeoutMs]).toEqual([false, 120_000])
  })

  test('every Source is listened to', () => {
    const { receive } = setup()
    expect(everySource.scope({ source: 'anything', meta: {} })).toEqual({ listened: true, observed: false })
    expect(receive({ ...said('m1'), source: 'another' })).toBe('stored')
  })
})
