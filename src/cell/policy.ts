import type { Policy, SourceScope } from '../core/index.ts'

/**
 * The Policy of a tenant until the product has settings of its own: the tenant is one person, and a message that
 * person addresses to the agent is an explicit request. Nothing else starts work, and nothing is accepted proactively.
 */
export const ownerPolicy = (): Policy => ({
  version: 'owner-1',
  paused: false,
  evalTimeoutMs: 120_000,
  gate: (trigger) => {
    if (!trigger.human) return { admissible: false, reason: 'not_human' }
    if (!trigger.addressed) return { admissible: false, reason: 'not_addressed' }
    return { admissible: true, strength: 'explicit', basis: { source: trigger.source, via: 'addressed', addressed: trigger.addressed } }
  },
  revalidate: () => true,
  admitsInferred: () => false,
})

/** Every Source of the tenant is listened to, and none hands over messages that are not addressed to the agent. */
export const everySource: SourceScope = { scope: () => ({ listened: true, observed: false }) }
