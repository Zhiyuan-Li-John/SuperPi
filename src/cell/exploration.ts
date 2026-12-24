import type { Cell } from './cell.ts'
import { NoFile } from './files.ts'
import { checkedQuote, explorationOf, resolveQuote, type Exploration } from './quote.ts'
import { attached } from './uploads.ts'

// Walk the same personal, public transcript on both surfaces. A timeline id
// identifies its question AND answer. A private reply has an immutable entry:row
// address instead. Never fall back to the task's latest report or working tree.
export async function explorationAt(cell: Cell, request: unknown): Promise<Exploration> {
  const { ticket, id, excerpt } = (request ?? {}) as Record<string, unknown>
  if (typeof ticket !== 'string' || !/^[0-9a-f]{32}$/.test(ticket) || typeof id !== 'string') throw new NoFile(400, '请选择探索起点')
  const { db, tickets, triggers } = cell.tenant.store
  const task = tickets.get(ticket)
  const missing = new NoFile(404, '找不到原回答，请重新选择探索起点')
  if (!task || cell.terminal.deviceChecks.has(ticket)) throw missing
  const address = /^([1-9]\d{0,14}):(0|[1-9]\d{0,5})$/.exec(id)
  const published = address ? undefined : resolveQuote(db, ticket, { id })
  const replyTo = published && db.prepare("SELECT value ->> '$.replyTo' AS q FROM timeline WHERE id = ?").get(id)?.q
  const prior = explorationOf(triggers.get(task.origin.triggerId))
  const history = [...prior?.history ?? []]
  const files = new Map((prior?.files ?? []).map(file => [file.id, file]))
  const delivered = new Map(cell.uploads.delivered(ticket).map(file => [file.id, file]))
  let question = '', after = 0
  for (;;) {
    const page = await cell.transcript(ticket, { after })
    if (!page) throw missing
    for (const item of page.items) {
      if (address && item.id > Number(address[1])) throw missing
      for (const [index, row] of item.rows.entries()) {
        if (row.kind === 'request' && row.person) {
          const trigger = triggers.get(row.person.id)
          if (!trigger?.human) throw missing
          question = trigger.id
          const selection = explorationOf(trigger)?.excerpt ?? (trigger.meta.quotedReply as { text?: string } | undefined)?.text
          history.push({ role: 'user', text: trigger.text, ...(selection ? { selection } : {}) })
          for (const file of attached(trigger)) files.set(file.id, file)
        }
        if (row.kind === 'result' && row.file) {
          const file = delivered.get(row.file.id)
          if (file) files.set(file.id, { id: file.id, name: file.name, size: file.size })
        }
        // Prose accompanying a tool call is progress, not a completed answer.
        if (row.kind !== 'reply' && (row.kind !== 'said' || item.rows.some(r => r.kind === 'call' || r.kind === 'reply'))) continue
        const text = row.kind === 'reply' ? row.question : row.text
        history.push({ role: 'assistant', text })
        if (address ? id !== `${item.id}:${index}` : question !== replyTo || text.trim() !== published?.text.trim()) continue
        if (!question || !tickets.get(ticket)) throw missing
        const quote = checkedQuote(id, text, excerpt)
        // Fail visibly rather than silently dropping early instructions.
        if (JSON.stringify(history).length > 120_000) throw new NoFile(413, '此处之前的对话太长，请从更早的回答开始探索')
        return { source: { ticket, question, title: task.title }, id, history, ancestors: [...prior?.ancestors ?? [], ticket],
          files: [...files.values()], ...(quote.scope === 'selection' ? { excerpt: quote.text } : {}) }
      }
    }
    if (!page.more || !page.last || page.last <= after) throw missing
    after = page.last
  }
}
