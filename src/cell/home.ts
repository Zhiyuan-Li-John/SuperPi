import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A tenant's directory in the data directory all the pods share: everything of one person is here and nowhere else,
 * so whoever opens only this directory reads nothing of another's.
 *
 *   engine.sqlite                 the Engine's state: tickets, decisions, the chat
 *   router/state.sqlite           the Router's durable harness: the one conversation the person's messages go through
 *   tickets/<ticket>/state.sqlite the durable harness of a ticket: its worker and the worker's subagents
 *   projects/<project>/           what defines a project, and what was said in it; what its work makes is on the machines it works on
 *     PROJECT.md                    legacy document (v0). Revisions live in engine.sqlite.
 *     evidence/<id>                 immutable result snapshots indexed in the project's board
 *     state.sqlite                  the durable harness of its team: the lead, each member, and the chat
 *   memory/memory.sqlite          what is remembered across tickets: a record of each, the person's profile, their notes
 *   devices/<device>.json         what the person settled of a device of theirs; <device>.checked.md, what an agent found when it looked at the machine
 *   ssh/                          how the service's own machine is reached for this person: whom a session there is for, and the key it is known by
 *   skills/<name>/SKILL.md        the person's own skills
 *   uploads/<id>                  the files the person sent with their messages, as they came
 */
export type Home = {
  dir: string
  /** The Engine's state: tickets, decisions, the chat. */
  engine: string
  /** The Router's durable harness. */
  router: string
  /** A ticket's durable harness: every conversation of its work, step by step. */
  ticket: (id: string) => string
  /** A project's directory: its document, and the conversations of its team. */
  project: (project: string) => string
  /** The file of a project's document. */
  document: (project: string) => string
  /** The durable harness of a project's team. */
  team: (project: string) => string
  /** What is remembered across tickets. All but the person's notes and edits can be written again from the tickets' conversations. */
  memory: string
  /** What is written of the person's devices: a file each for what the person settled of it, and one for what a look at it found. */
  devices: string
  /** The person's own skills: a folder each, with its `SKILL.md`. */
  skills: string
  /** The files the person sent with their messages: each as it came, under its id. */
  uploads: string
  /** How ssh reaches the service's own machine for this person: its configuration, and the key that machine is known by. */
  sshConfig: string
  knownHosts: string
}

const own = (path: string): string => {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
  return path
}

export function home(root: string, tenant: string): Home {
  const dir = own(join(root, encodeURIComponent(tenant))), ssh = own(join(dir, 'ssh')), tickets = own(join(dir, 'tickets'))
  const projects = own(join(dir, 'projects')), project = (id: string) => own(join(projects, encodeURIComponent(id)))
  return { dir, engine: join(dir, 'engine.sqlite'), router: join(own(join(dir, 'router')), 'state.sqlite'),
    ticket: (id) => join(own(join(tickets, encodeURIComponent(id))), 'state.sqlite'),
    project, document: (id) => join(project(id), 'PROJECT.md'), team: (id) => join(project(id), 'state.sqlite'), memory: join(own(join(dir, 'memory')), 'memory.sqlite'),
    devices: own(join(dir, 'devices')), skills: join(dir, 'skills'), uploads: own(join(dir, 'uploads')), sshConfig: join(ssh, 'config'), knownHosts: join(ssh, 'known_hosts') }
}

/** The text of a file of the tenant's directory; empty when there is none. */
export function written(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}
/** When a file of the tenant's directory was last written; empty when there is none. */
export function writtenAt(path: string): string {
  return statSync(path, { throwIfNoEntry: false })?.mtime.toISOString() ?? ''
}
/** Writes a file of the tenant's directory whole: whoever reads it meanwhile reads what it held, or what it holds now. */
export function write(path: string, text: string): void {
  const staged = `${path}.${randomUUID()}`
  writeFileSync(staged, text, { mode: 0o600 })
  renameSync(staged, path)
}
