import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { unmetered } from '../src/cell/meter.ts'
import { ownerPolicy } from '../src/cell/policy.ts'
import { descriptionOf, NoSkill, Skills } from '../src/skills.ts'
import { brain, obedient, type Step } from './fixtures/brain.ts'
import { quiet, say, stage } from './fixtures/stage.ts'

describe('skills: folders with a SKILL.md that agents read when a task matches one', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  const folders = () => {
    const root = mkdtempSync(join(tmpdir(), 'skills-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    const put = (set: string, name: string, text: string, files: Record<string, string> = {}) => {
      mkdirSync(join(root, set, name), { recursive: true })
      writeFileSync(join(root, set, name, 'SKILL.md'), text)
      for (const [file, body] of Object.entries(files)) {
        mkdirSync(join(root, set, name, file, '..'), { recursive: true })
        writeFileSync(join(root, set, name, file), body)
      }
    }
    return { root, put, shared: join(root, 'shared'), own: join(root, 'own') }
  }
  const skill = (description: string, body = 'Do it so.') => `---\nname: x\ndescription: ${description}\n---\n\n${body}\n`

  test('a description is the front matter\'s; a file without one has none', () => {
    expect(descriptionOf('---\ndescription: "How to read a PDF"\nother: 1\n---\ntext')).toBe('How to read a PDF')
    expect(descriptionOf('---\nname: a\n---\ndescription: not this')).toBe('')
    expect(descriptionOf('# Just text\ndescription: nor this')).toBe('')
  })

  test('the skill index flattens YAML block descriptions without leaking other fields or the body', () => {
    for (const style of ['>', '>-', '>+ # summary', '|', '|-', '|+']) {
      const source = ['---', 'name: notes', 'meta:', '  description: nested', `description: ${style}`,
        '  会议记录', '', '  和后续安排。', 'other: private', '---', '  hidden instructions'].join('\r\n')
      expect(descriptionOf(source)).toBe('会议记录 和后续安排。')
    }
    expect(descriptionOf('---\ndescription: >-\n---\n  body')).toBe('')
    expect(descriptionOf('---\ndescription: |-\n  unfinished')).toBe('')
    expect(descriptionOf('---\ndescription: ">"\n---')).toBe('>')
    expect(descriptionOf('---\ndescription: > not a block\n---')).toBe('> not a block')
  })

  test('skills_read preserves the JSON, the last line and multibyte text beyond the default tool limits', async () => {
    const { model, pod, tenant } = stage(closing)
    const { put, shared } = folders()
    const front = '---\ndescription: >-\n  Large reference\n  manual\n---\n'
    const manual = front + '京😀'.repeat(9100) + 'END-MANUAL'
    const notes = '测\n'.repeat(11000) + 'END-FILE'
    put('shared', 'guide', manual, { 'notes.md': notes })
    put('shared', 'oversize', skill('Too large', '\u0000'.repeat(48000)))
    const read = (args: Record<string, unknown>): Step => ({ calls: [{ name: 'skills_read', args }] })
    model.reply = brain({ ...obedient, assignment: () => [
      read({ name: 'guide' }), read({ name: 'guide', file: 'notes.md' }), read({ name: 'oversize' }), { text: 'done' },
    ] })
    const cell = await pod('skills', ownerPolicy, { skills: shared }).cell(tenant('local').id)
    await say(cell, 'read the manual and notes')
    await quiet(cell)
    const worker = model.asked.filter(a => a.system.includes('You are a SuperPi Worker'))
    const output = worker.at(-1)!.lines.filter(l => l.startsWith('tool: ')).map(l => unmetered(l.slice(6)))
    expect(output[0] === JSON.stringify({ text: manual, files: ['notes.md'] })).toBe(true)
    expect(output[1] === notes).toBe(true)
    expect(output[2]).toContain('too large')
    expect(worker[0]!.system).toContain('- guide: Large reference manual')
    expect(worker[0]!.system).not.toContain('END-MANUAL')
  })

  test('the sets are the deployment\'s and the person\'s own, whose skill of the same name is the one read; nothing is read through a link that leaves a set', async () => {
    const { root, put, shared, own } = folders()
    put('shared', 'documents', skill('Reading documents', 'Use ocr.'), { 'scripts/split.py': 'print(1)\n', 'notes.md': 'More.' })
    put('shared', 'charts', skill('Drawing charts'))
    put('own', 'charts', skill('My way of drawing charts', 'Always blue.'))
    // No SKILL.md, a name that is no skill's, and links out of the set: none of them is a skill.
    mkdirSync(join(shared, 'empty'))
    put('shared', 'Bad Name', skill('x'))
    writeFileSync(join(root, 'secret.md'), skill('a secret', 'the secret'))
    mkdirSync(join(shared, 'linked'))
    symlinkSync(join(root, 'secret.md'), join(shared, 'linked', 'SKILL.md'))
    symlinkSync(join(root, 'secret.md'), join(shared, 'documents', 'leak.md'))
    const skills = new Skills(own, shared)

    expect(await skills.list()).toEqual([{ name: 'charts', description: 'My way of drawing charts', own: true }, { name: 'documents', description: 'Reading documents', own: false }])
    expect(await skills.read('charts')).toEqual({ text: skill('My way of drawing charts', 'Always blue.'), files: [], own: true })
    expect(await skills.read('documents')).toEqual({ text: skill('Reading documents', 'Use ocr.'), files: ['notes.md', 'scripts/split.py'], own: false })
    expect(await skills.file('documents', 'scripts/split.py')).toBe('print(1)\n')
    for (const name of ['linked', 'empty', '../own/charts', 'nothing']) await expect(skills.read(name)).rejects.toThrow(NoSkill)
    await expect(skills.file('documents', 'leak.md')).rejects.toThrow(/no file "leak.md"; its files: notes.md, scripts\/split.py/)
    await expect(skills.file('documents', '../../secret.md')).rejects.toThrow(NoSkill)

    // The person writes and removes their own; the deployment's are not theirs to remove.
    skills.write('reports', skill('Writing reports'))
    expect((await skills.list()).map((each) => each.name)).toEqual(['charts', 'documents', 'reports'])
    skills.remove('charts')
    expect(await skills.list()).toContainEqual({ name: 'charts', description: 'Drawing charts', own: false })
    expect(() => skills.remove('documents')).toThrow(NoSkill)
    expect(() => skills.write('Bad Name', 'x')).toThrow(/小写/)
    expect(() => skills.write('big', 'x'.repeat(70_000))).toThrow(/64 KB/)
    expect(() => skills.write('blank', '  ')).toThrow(/不能为空/)
    // A person without skills, in a deployment without any: nothing to list, and no section.
    expect(await new Skills(join(root, 'none')).list()).toEqual([])
  })

  test('a worker and its subagents are told the skills and read one with skills_read; the Router is not; one the person writes reaches the next step', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const { put, shared } = folders()
    put('shared', 'documents', skill('Reading documents', 'Use ocr.'), { 'notes.md': 'More.' })
    const read = (args: Record<string, unknown>): Step => ({ calls: [{ name: 'skills_read', args }] })
    let cell!: Awaited<ReturnType<ReturnType<typeof pod>['cell']>>
    model.reply = brain({ ...obedient,
      assignment: () => [read({ name: 'documents' }), read({ name: 'documents', file: 'notes.md' }), read({ name: 'nothing' }),
        // While the worker is at work, the person writes a skill of their own.
        (cell.skills.write('greeting', skill('How to greet')), { calls: [{ name: 'subagent', args: { task: 'read it' } }] }), { text: 'read' }],
      subagent: () => [read({ name: 'greeting' }), { text: 'read' }],
    })
    const a = pod('pod-a', ownerPolicy, { skills: shared })
    const { id } = tenant('local')
    cell = await a.cell(id)
    await say(cell, 'read the document')
    await quiet(cell)
    const worker = model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))
    const sub = model.asked.filter((asked) => asked.system.includes('You are a subagent working on'))
    const router = model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))
    expect(worker[0]!.tools).toContain('skills_read')
    expect(sub[0]!.tools).toContain('skills_read')
    expect(router[0]!.tools).not.toContain('skills_read')
    expect(worker[0]!.system).toContain('<skills>\nSkills you can read with skills_read when a task matches one:\n- documents: Reading documents\n</skills>')
    expect(router[0]!.system).not.toContain('<skills>')
    // What a worker is told is in the order of how seldom it changes: who it is and how it uses memory, the skills there
    // are, then what is known of the person. A subagent is told the skills, and who it is.
    const parts = (system: string) => [...system.matchAll(/^<(\w+)>$/gm)].map((match) => match[1])
    expect(parts(worker[0]!.system)).toEqual(['worker', 'memory', 'skills', 'profile'])
    expect(parts(sub[0]!.system)).toEqual(['skills', 'instructions'])
    expect(worker.at(-1)!.lines.filter((line) => line.startsWith('tool: ')).slice(0, 3).map(unmetered)).toEqual([
      `tool: ${JSON.stringify({ text: skill('Reading documents', 'Use ocr.'), files: ['notes.md'] })}`, 'tool: More.', 'tool: No skill "nothing" (see the skills list)'])
    // The skill written meanwhile is in the list from the next step on, for the subagent too, and is kept in the person's directory.
    expect(worker.at(-1)!.system).toContain('- documents: Reading documents\n- greeting: How to greet')
    expect(sub[0]!.system).toContain('- greeting: How to greet')
    expect(unmetered(sub.at(-1)!.lines.findLast((line) => line.startsWith('tool: '))!)).toBe(`tool: ${JSON.stringify({ text: skill('How to greet'), files: [] })}`)
    expect(await new Skills(join(root, id, 'skills')).list()).toEqual([{ name: 'greeting', description: 'How to greet', own: true }])
    expect(a.reported).toEqual([])
  })
})
