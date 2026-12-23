/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Executor: a ticket's subagents as last heard of. */
  executor: { team: family<{ name: string; machine: string; folder: string; working: boolean }[], [ticket: string]>('crew:') },
  /** Device settings last inspected. A string is the ticket id written by older deployments. */
  machine: { check: family<{ at: string; failed: boolean } | string, [machine: string]>('machine-check:') },
  /** Permits: whether no step on any device waits for the person's word, and what a device's steps write without it beyond its own folder. */
  permits: { auto: record<boolean>('permits-auto'), device: family<{ auto: boolean; folders: string[] }, [machine: string]>('permits:') },
}
