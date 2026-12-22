/**
 * Where a conversation works: a folder on one of the person's machines, as in p3's environments (`{ machine, folder }`).
 * There a location may also be the machine the Pi itself runs on: here nothing a model asks for runs on the pod, so a
 * location always names a machine of the person's, or the cloud's.
 */
export type Location = { machine: string; folder: string }

/**
 * A place work can start: a machine, the folder work starts in there, and what it is. Of a machine of the person's own:
 * what they ask of whoever works there (`requirements`), the folders they pointed out with what they say of each
 * (`folders`), and what an agent found when it looked at the machine (`found`, as of `foundAt`).
 */
export type Place = Location & { about?: string; requirements?: string; folders?: { path: string; note: string }[]; found?: string; foundAt?: string }

/**
 * The machine the person chose for the work a message of theirs asks for: the ticket it starts works there and nowhere
 * else. Without one the ticket starts on the main machine, and its worker decides where the work belongs.
 */
export const chosenMachine = (trigger: { meta: Record<string, unknown> } | undefined): string | undefined =>
  (typeof trigger?.meta.machine === 'string' ? trigger.meta.machine : undefined)

/**
 * The machine this message asks to be looked at: the service wrote it for the person, once they settled the machine or
 * when they asked, and the ticket it began works on that machine.
 */
export const checkedMachine = (trigger: { meta: Record<string, unknown> } | undefined): string | undefined =>
  (typeof trigger?.meta.check === 'string' ? trigger.meta.check : undefined)

/**
 * Whether the person began a conversation of their own with this message: it started a ticket at once, which no Router
 * decided, and is read in that ticket's conversation.
 */
export const beganSession = (trigger: { meta: Record<string, unknown> } | undefined): boolean => trigger?.meta.session === true

/** A location as people and models read it: `mac:/path`. */
export const locationText = (location: Location): string => `${location.machine}:${location.folder}`

/** Absolute: POSIX, a Windows drive, or UNC. */
export function isRooted(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
}

/** `base` joined with a relative `path`, `.` and `..` resolved, in `base`'s separator style. */
export function joinPath(base: string, path: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(base) || base.includes('\\')
  const separator = windows ? '\\' : '/'
  const root = windows ? (/^[A-Za-z]:/.exec(base)?.[0] ?? '') + separator : '/'
  const parts = base.slice(windows ? root.length : 0).split(/[\\/]/).filter(Boolean)
  for (const part of path.split(/[\\/]/)) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return root + parts.join(separator)
}
