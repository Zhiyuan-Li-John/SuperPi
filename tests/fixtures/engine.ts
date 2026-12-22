import type { OutboundMessage, Outbox, Trigger } from '../../src/core/index.ts'

/** A person's message to the agent on a thread of the terminal Source; on its own thread unless given one. */
export const said = (id: string, thread = id, text = id): Trigger => ({
  id, source: 'terminal', threads: [{ source: 'terminal', id: thread }], actor: { source: 'terminal', id: 'u' },
  human: true, addressed: 'direct', at: new Date().toISOString(), text, channel: { source: 'terminal', thread: `terminal:${thread}`, address: { message: id } }, meta: {},
})

/** An Outbox that keeps what it is given. */
export function memoryOutbox(): Outbox & { messages: OutboundMessage[] } {
  const messages: OutboundMessage[] = []
  return {
    messages,
    send: (message) => void (messages.some((sent) => sent.id === message.id) || messages.push(message)),
    status: (id) => (messages.some((sent) => sent.id === id) ? 'pending' : undefined),
    withdraw: (id) => void messages.splice(0, messages.length, ...messages.filter((sent) => sent.id !== id)),
  }
}
