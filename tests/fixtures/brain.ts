
/** What a scripted Router, worker, or one of a project's team does about the message it was last given: one step per model call, then nothing. */
export type Script = {
  /** The Router, for a candidate's card. */
  candidate?: (card: Card, asked: Asked) => Step[]
  /**
   * A ticket's worker, for its ticket's first message, and for a later one: it reads `{ kind: 'ticket', user_message }`
   * and then `{ kind: 'follow_up', text }`, and what it ends on without a call is its result.
   */
  assignment?: (ticket: Card) => Step[]
  input?: (message: Card, asked: Asked) => Step[]
  /** A subagent a worker calls, for its one task; its name is `subagent`. */
  subagent?: (message: string, name: string, asked: Asked) => Step[]
  /** A project's lead, for the message its turn began with. */
  lead?: (given: Given, asked: Asked) => Step[]
  /** A member of a project's team, by its name, for the request its run began with. */
  member?: (given: Given, name: string, asked: Asked) => Step[]
}
export type Card = Record<string, any>
/** What one of a project's team was given: the request it is (`t1`), what it is (`from the person`, `task from the lead`, `reader answered`), and its text. */
export type Given = { id: string; head: string; text: string }

const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })
/**
 * How the person's work stands, as the Router is told with the message it was last given: the machines, and the tasks
 * with their states, the one last worked on first.
 */
export const stood = (asked: Asked): { machines: string[]; tasks: { id: string; state: string }[] } => {
  const told = asked.lines.findLast((line) => line.startsWith('user: ') && line.includes('\n<machines>\n')) ?? ''
  const part = (key: string) => told.slice(told.lastIndexOf(`\n<${key}>\n`)).split(`\n</${key}>`)[0]!.split('\n').slice(2)
  return { machines: part('machines')[0] === '(none)' ? [] : (part('machines')[0] ?? '').split(', ').filter(Boolean),
    tasks: part('tasks').flatMap((line) => { const match = /^- ([0-9a-f]{32}) \| (\S+) \|/.exec(line); return match ? [{ id: match[1]!, state: match[2]! }] : [] }) }
}
/** The card of a line the Router was given, without how the work stood when it was sent. */
export const cardOf = (line: string): Card => JSON.parse(line.slice('user: '.length).split('\n<machines>\n')[0]!) as Card
/** The person's tasks the Router is told of, by their ticket ids. */
export const listed = (asked: Asked): string[] => stood(asked).tasks.map((task) => task.id)
/** The person's latest other ticket. */
const latest = (_card: Card, asked: Asked): string | undefined => listed(asked)[0]
/** Answers in words: the last step of a worker of no project, whose words are its result. */
export const words = (text: string): Step => ({ text })
/** The steps of a Router and the workers that do what their instructions say, in the simplest way. */
export const obedient: Required<Pick<Script, 'candidate' | 'assignment' | 'input'>> = {
  candidate: (card, asked) => /^(hello|hi|thanks)/i.test(card.text)
    ? [call('orchestrator_route', { decisions: [{ kind: 'answer', trigger_id: card.trigger_id, text: `Hello! You said: ${card.text}` }] })]
    : latest(card, asked) && /^stop/i.test(card.text)
      ? [call('orchestrator_route', { decisions: [{ kind: 'stop', trigger_id: card.trigger_id, ticket_id: latest(card, asked), acknowledgement: 'Stopped it.' }] })]
    : latest(card, asked) && /^(also|and) /i.test(card.text)
      ? [call('orchestrator_route', { decisions: [{ kind: 'attach', trigger_id: card.trigger_id, ticket_id: latest(card, asked), acknowledgement: `Passed on: ${card.text}` }] })]
      : [call('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: card.text.slice(0, 40), name: 'do-it', acknowledgement: `On it: ${card.text}` }] })],
  assignment: (ticket) => (/\bask\b/i.test(ticket.user_message) ? [call('ask_human', { question: 'Which one?' })] : [words(`done: ${ticket.user_message}`)]),
  input: (message) => (message.kind === 'follow_up' ? [words(message.text ? `done too: ${message.text}` : 'went on')] : []),
}

/** What a scripted model is asked: its instructions, the tools it is offered, and the messages so far, each as `<role>: <text>`. */
export type Asked = { system: string; tools: string[]; lines: string[] }
/** What it answers with: text, or calls of tools, with what it says before them; or `error`, when the model fails. */
export type Step = { text?: string; calls?: { name: string; args: Record<string, unknown> }[]; error?: string }

/**
 * A model that plays the Router, the workers and the projects' teams by a script. It finds the message it was last given, and takes the
 * script's next step for it: one step for each answer the model has given since.
 */
export function brain(script: Script = obedient): (asked: Asked) => Step {
  return (asked) => {
    const at = asked.lines.findLastIndex((line) => line.startsWith('user: '))
    const steps = asked.lines.slice(at + 1).filter((line) => line.startsWith('assistant: ')).length
    const line = asked.lines[at]!.slice('user: '.length)
    // One of a project's team is given a request in words, under a heading; the lead, how its team stands after it.
    const member = /You are (.+), a member of this project's team/.exec(asked.system)?.[1]
    if (member || asked.system.includes('You are the lead of a research project\'s team')) {
      const [, id = '', head = '', text = ''] = /^\[(t\d+) · ([^\]]+)\]\n([\s\S]*)$/.exec(line.split('\n<team at=')[0]!.trimEnd()) ?? []
      return (member ? script.member?.({ id, head, text }, member, asked) : script.lead?.({ id, head, text }, asked))?.[steps] ?? { text: '' }
    }
    // A message that came with files is its card, and after it the files' own; so is one that came with a note of the service's.
    const body = line.split(/\{"kind":"files"|Note from the service: |\n<machines>\n/)[0]!
    let card: Card | undefined
    try { card = JSON.parse(body) as Card } catch { /* A message that is not a card: a note, or a notice in plain words. */ }
    const router = asked.system.includes('You are the orchestrator')
    const subagent = asked.system.includes('You are a subagent working on') ? 'subagent' : undefined
    // A worker's message that is not a card, as the service's request for its report, is its script's under `note`.
    const plan = subagent ? script.subagent?.(body, subagent, asked) : !card ? (router ? [] : script.input?.({ note: body }, asked))
      : router ? (card.kind === 'candidate' ? script.candidate?.(card, asked) : [])
      : card.kind === 'ticket' ? script.assignment?.(card) : script.input?.(card, asked)
    return plan?.[steps] ?? { text: '' }
  }
}
