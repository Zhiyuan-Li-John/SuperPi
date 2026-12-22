// Skills: folders with a `SKILL.md`, whose names and descriptions agents that work somewhere read in their prompt, and
// whose text they read with `skills_read` when a task matches one. After p3's plugins/prompt (2026-11-27): the same
// folder layout, front matter, prompt section and tool. What is ours: the sets are the deployment's folder and the
// person's own, the person's nearer (a name in both is theirs); the person's own are written with `write`, as they
// have no way to the service's disk; and the tool also reads a skill's other files, since the agent works on another
// machine than the one that holds them.

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { defineTool, type PromptSection, section, type ToolRegistration } from '@earendil-works/pi-durable'
import { obj, opt, str } from '@earendil-works/pi-schema'
import { OUTPUT_LIMITS } from './tools/output.ts'

/** A skill's file, in its folder. */
const SKILL_FILE = 'SKILL.md'
/** Bytes a skill's text or one of its files may have. */
export const SKILL_BYTES = 64 * 1024
/** A skill's name is its folder's: one that a path takes as it is. */
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/

/** A skill in a set's list: its name (its folder's) and its description (its `SKILL.md`'s). */
export type Skill = { name: string; description: string }
/** A skill's text (its whole `SKILL.md`) and the paths of the other files in its folder, relative to it. */
export type SkillText = { text: string; files: string[] }

/** What a person or an agent asked for that is not there or not allowed, in words for them. */
export class NoSkill extends Error {}

/** One line for the index. Block scalars are folded here only; skills_read returns the original text. */
export function descriptionOf(text: string): string {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return ''
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---')
  for (let i = 1; i < end; i++) {
    const match = /^description:\s*(.*)$/.exec(lines[i]!)
    if (!match) continue
    const value = match[1]!.trim()
    if (!/^[>|][+-]?(?:\s+#.*)?$/.test(value)) return value.replace(/^(["'])(.*)\1$/, '$2')
    const parts: string[] = []
    for (let j = i + 1; j < end; j++) {
      const line = lines[j]!
      if (!line.trim()) continue
      if (!line.startsWith(' ')) break
      parts.push(line.trim())
    }
    return parts.join(' ')
  }
  return ''
}

/** `path` read as text when it is a regular file whose real path is inside `within` (a real path): never through a link that leaves it. */
async function fileIn(within: string, path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path)
    if (!real.startsWith(within + sep) || !(await stat(real)).isFile()) return undefined
    return await readFile(real, 'utf8')
  } catch {
    return undefined
  }
}

/** The skills in the folder at `path`, by name; none when it does not exist. */
async function readSkills(path: string): Promise<Skill[]> {
  const root = await realpath(path).catch(() => undefined)
  if (!root) return []
  const skills: Skill[] = []
  for (const entry of (await readdir(root, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
    const text = entry.isDirectory() && NAME.test(entry.name) ? await fileIn(root, join(root, entry.name, SKILL_FILE)) : undefined
    if (text !== undefined) skills.push({ name: entry.name, description: descriptionOf(text) })
  }
  return skills
}

/** Skill `name`'s text and the other files of its folder in the set at `path`; none when the set has no such skill. */
async function readSkill(path: string, name: string): Promise<(SkillText & { folder: string }) | undefined> {
  const root = NAME.test(name) ? await realpath(path).catch(() => undefined) : undefined
  const text = root && await fileIn(root, join(root, name, SKILL_FILE))
  if (!root || text === undefined) return undefined
  const folder = join(root, name)
  // Links are not followed: a linked file or folder of a skill is not one of its files.
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name))).filter((file) => file !== SKILL_FILE).sort()
  return { text, files, folder }
}

/**
 * The skills one person's agents have: those of each set, the nearest last. The sets are read at each use, so what a
 * person writes reaches their agents' next step.
 */
export class Skills {
  readonly #sets: readonly string[]
  /** The person's own set, which they write: the last. */
  readonly #own: string

  /** `shared` is the deployment's folder, if it has one; `own` the person's, made when they first write a skill. */
  constructor(own: string, shared?: string) {
    this.#own = own
    this.#sets = shared ? [shared, own] : [own]
  }

  /** The skills by name, each from the nearest set that has it; `own` says it is the person's. */
  async list(): Promise<(Skill & { own: boolean })[]> {
    const named = new Map<string, Skill & { own: boolean }>()
    for (const set of this.#sets) for (const skill of await readSkills(set)) named.set(skill.name, { ...skill, own: set === this.#own })
    return [...named.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** The skill `name`, from the nearest set that has it. */
  async read(name: string): Promise<SkillText & { own: boolean }> {
    for (const set of [...this.#sets].reverse()) {
      const skill = await readSkill(set, name)
      if (skill) return { text: skill.text, files: skill.files, own: set === this.#own }
    }
    throw new NoSkill(`No skill ${JSON.stringify(name)} (see the skills list)`)
  }

  /** The text of `file`, one of the other files of the skill `name`. */
  async file(name: string, file: string): Promise<string> {
    for (const set of [...this.#sets].reverse()) {
      const skill = await readSkill(set, name)
      if (!skill) continue
      const text = skill.files.includes(file) ? await fileIn(skill.folder, join(skill.folder, file)) : undefined
      if (text === undefined) throw new NoSkill(`The skill ${name} has no file ${JSON.stringify(file)}; its files: ${skill.files.join(', ') || 'none'}`)
      if (Buffer.byteLength(text) > SKILL_BYTES) throw new NoSkill(`The file ${file} of the skill ${name} has more than ${SKILL_BYTES} bytes`)
      return text
    }
    throw new NoSkill(`No skill ${JSON.stringify(name)} (see the skills list)`)
  }

  /** Writes the person's skill `name`: its `SKILL.md`, whole. */
  write(name: string, text: string): void {
    if (!NAME.test(name)) throw new NoSkill('技能名称只能用小写字母、数字和连字符，最多 63 个字符')
    if (!text.trim()) throw new NoSkill('技能的内容不能为空')
    if (Buffer.byteLength(text) > SKILL_BYTES) throw new NoSkill(`技能的内容最多 ${SKILL_BYTES / 1024} KB`)
    mkdirSync(join(this.#own, name), { recursive: true, mode: 0o700 })
    writeFileSync(join(this.#own, name, SKILL_FILE), text, { mode: 0o600 })
  }

  /** Removes the person's skill `name`, with its files. One of the deployment's is not theirs to remove. */
  remove(name: string): void {
    if (!NAME.test(name) || !existsSync(join(this.#own, name, SKILL_FILE))) throw new NoSkill(`没有叫 ${name} 的自定义技能`)
    rmSync(join(this.#own, name), { recursive: true, force: true })
  }

  /** The prompt section listing the skills by name and description; none: no section. */
  section(): PromptSection {
    return section('skills', async () => {
      const skills = await this.list()
      return skills.length ? `Skills you can read with skills_read when a task matches one:\n${skills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n')}` : undefined
    })
  }

  /** The tool `skills_read`: one skill's text and files as JSON, or the text of one of its files. */
  tool(): ToolRegistration {
    return defineTool({
      name: 'skills_read',
      description: 'Reads the skill `name` (one of the skills listed in the prompt). Answers JSON: its `text`, and the paths of its other `files` '
        + '(kept by the assistant, not on your machine). With `file`, one of those paths: that file\'s text instead; write it to your machine when you need it there.',
      parameters: obj({ name: str(), file: opt(str()) }),
      replay: 'safe',
      // A valid 64 KiB skill or attachment can exceed the harness defaults of 50 KiB or 2,000 lines.
      outputLimits: OUTPUT_LIMITS,
      execute: async ({ name, file }) => {
        try {
          const text = file === undefined ? await this.read(name).then(({ text, files }) => JSON.stringify({ text, files })) : await this.file(name, file)
          // JSON escaping and a large file list can expand a small manual. Leave room for the meter.
          if (Buffer.byteLength(text) > OUTPUT_LIMITS.maxBytes - 1024) {
            throw new NoSkill(`The encoded skill ${name} is too large. Reduce the manual or its file list.`)
          }
          return { output: [{ type: 'text' as const, text }] }
        } catch (error) {
          if (error instanceof NoSkill) return { output: [{ type: 'text' as const, text: error.message }], isError: true }
          throw error
        }
      },
    }) as ToolRegistration
  }
}
