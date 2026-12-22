// The four characters in a picture that whoever asks for a code to a phone reads off first: a person reads them, a
// program that only asks does not, so it cannot have codes sent to whatever numbers it likes. After ScienceClaw's
// (leadagent, backend/utils/captcha.py): four characters, without those that are mistaken for one another, valid five
// minutes, and used up by the first answer, right or wrong.
// What is ours: the picture is drawn here, with what Node has, and only the answer's hash is kept, in the file the
// pods share, so that the pod that is answered need not be the one that drew.

import { createHash, randomBytes, randomInt } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { crc32, deflateSync } from 'node:zlib'

/** How long a picture is valid: 5 minutes. */
export const CAPTCHA_MS = 5 * 60_000
/** The picture's size. It is shown at half of it, so that it is sharp on a dense screen. */
export const SIZE = { width: 240, height: 80 }

type Point = [number, number]

/**
 * What the characters look like: the strokes of each in a box 4 wide and 6 high, as a pen would draw them. `M` begins a
 * stroke, `L` goes straight on, and `Q` goes on round the corner it names first.
 */
const GLYPHS: Record<string, string> = {
  2: 'M0.3,1.4 Q0.5,0 2,0 Q4,0 3.8,1.7 Q3.6,2.9 0.2,6 L4,6',
  3: 'M0.3,0.9 Q1,0 2.1,0 Q3.8,0 3.8,1.5 Q3.8,3 1.6,3 Q4,3 4,4.5 Q4,6 2,6 Q0.8,6 0.1,5',
  4: 'M3,6 L3,0 L0,4.2 L4,4.2',
  5: 'M3.7,0 L0.7,0 L0.4,2.7 Q1.2,2.2 2.1,2.2 Q4,2.2 4,4.1 Q4,6 2,6 Q0.8,6 0.1,5.1',
  6: 'M3.6,0.7 Q3,0 2.2,0 Q0.2,0 0.2,3.4 Q0.2,6 2.1,6 Q3.9,6 3.9,4.2 Q3.9,2.5 2.1,2.5 Q0.8,2.5 0.3,3.6',
  7: 'M0,0 L4,0 L1.5,6',
  8: 'M2,2.9 Q0.3,2.9 0.3,1.45 Q0.3,0 2,0 Q3.7,0 3.7,1.45 Q3.7,2.9 2,2.9 Q0,2.9 0,4.45 Q0,6 2,6 Q4,6 4,4.45 Q4,2.9 2,2.9',
  9: 'M3.7,2.4 Q3.2,3.5 1.9,3.5 Q0.1,3.5 0.1,1.8 Q0.1,0 1.9,0 Q3.8,0 3.8,2.6 Q3.8,6 1.8,6 Q1,6 0.4,5.3',
  A: 'M0,6 L2,0 L4,6 M0.8,4 L3.2,4',
  B: 'M0,0 L0,6 L2.4,6 Q4,6 4,4.4 Q4,2.9 2.3,2.9 L0,2.9 M0,0 L2.2,0 Q3.7,0 3.7,1.45 Q3.7,2.9 2.3,2.9',
  C: 'M3.9,1.3 Q3.4,0 2.2,0 Q0,0 0,3 Q0,6 2.2,6 Q3.4,6 3.9,4.7',
  D: 'M0,0 L0,6 L1.6,6 Q4,6 4,3 Q4,0 1.6,0 L0,0',
  E: 'M3.8,0 L0,0 L0,6 L3.8,6 M0,3 L3,3',
  F: 'M3.8,0 L0,0 L0,6 M0,3 L3,3',
  G: 'M3.9,1.3 Q3.4,0 2.2,0 Q0,0 0,3 Q0,6 2.2,6 Q4,6 4,4 L4,3.2 L2.3,3.2',
  H: 'M0,0 L0,6 M4,0 L4,6 M0,3 L4,3',
  J: 'M3.4,0 L3.4,4.3 Q3.4,6 1.8,6 Q0.4,6 0.2,4.6',
  K: 'M0,0 L0,6 M3.9,0 L0,3.6 M1.5,2.3 L4,6',
  L: 'M0,0 L0,6 L3.8,6',
  M: 'M0,6 L0,0 L2,3.6 L4,0 L4,6',
  N: 'M0,6 L0,0 L4,6 L4,0',
  P: 'M0,6 L0,0 L2.3,0 Q4,0 4,1.7 Q4,3.4 2.3,3.4 L0,3.4',
  Q: 'M2,0 Q0,0 0,3 Q0,6 2,6 Q4,6 4,3 Q4,0 2,0 M2.5,4.4 L4.1,6.3',
  R: 'M0,6 L0,0 L2.3,0 Q4,0 4,1.6 Q4,3.2 2.3,3.2 L0,3.2 M2.1,3.2 L4,6',
  S: 'M3.7,1.2 Q3.3,0 2,0 Q0.3,0 0.3,1.5 Q0.3,2.6 2,3 Q3.9,3.4 3.9,4.6 Q3.9,6 2,6 Q0.5,6 0.1,4.8',
  T: 'M0,0 L4,0 M2,0 L2,6',
  U: 'M0,0 L0,4 Q0,6 2,6 Q4,6 4,4 L4,0',
  V: 'M0,0 L2,6 L4,0',
  W: 'M0,0 L1,6 L2,1.5 L3,6 L4,0',
  X: 'M0,0 L4,6 M4,0 L0,6',
  Y: 'M0,0 L2,3 L4,0 M2,3 L2,6',
  Z: 'M0,0 L4,0 L0,6 L4,6',
}
/** The characters a picture is made of. */
export const CHARACTERS = Object.keys(GLYPHS).join('')

/** A character's strokes as points near enough to one another that bending the picture bends them. */
function strokes(glyph: string): Point[][] {
  const made: Point[][] = []
  for (const [, command, numbers] of glyph.matchAll(/([MLQ])([^MLQ]*)/g)) {
    const n = numbers!.trim().split(/[ ,]+/).map(Number), stroke = made.at(-1) ?? [], [x0, y0] = stroke.at(-1) ?? [0, 0]
    if (command === 'M') made.push([[n[0]!, n[1]!]])
    else for (let step = 1; step <= 6; step++) {
      const t = step / 6, [cx, cy, x, y] = command === 'Q' ? n : [(x0 + n[0]!) / 2, (y0 + n[1]!) / 2, n[0], n[1]]
      stroke.push([(1 - t) ** 2 * x0 + 2 * t * (1 - t) * cx! + t * t * x!, (1 - t) ** 2 * y0 + 2 * t * (1 - t) * cy! + t * t * y!])
    }
  }
  return made
}

/** A PNG of the pixels, three bytes each. */
function png(width: number, height: number, rgb: Uint8Array): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) rows.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1)
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]), made = Buffer.alloc(body.length + 8)
    made.writeUInt32BE(data.length, 0)
    body.copy(made, 4)
    made.writeUInt32BE(crc32(body), body.length + 4)
    return made
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

/**
 * The picture of the characters, as a PNG: each drawn by hand as it were, turned, leaning and of a size and a colour of
 * its own, the whole of it bent, with lines through it and specks over it.
 */
export function picture(text: string): Buffer {
  const { width: W, height: H } = SIZE, rgb = new Uint8Array(W * H * 3)
  const between = (low: number, high: number): number => low + Math.random() * (high - low)
  const paper = [between(206, 238), between(206, 238), between(206, 238)], ink = (): number[] => [between(30, 130), between(20, 105), between(45, 150)]
  for (let at = 0; at < rgb.length; at++) rgb[at] = paper[at % 3]!
  const sway = { x: between(2, 5), y: between(2, 5), high: between(11, 20), wide: between(14, 26), from: between(0, 7) }
  const bent = ([x, y]: Point): Point => [x + sway.x * Math.sin(y / sway.high + sway.from), y + sway.y * Math.sin(x / sway.wide + sway.from)]
  /** A line of a width in a colour, its edge smooth. */
  const line = ([x0, y0]: Point, [x1, y1]: Point, thick: number, colour: number[]): void => {
    const reach = thick / 2 + 1, dx = x1 - x0, dy = y1 - y0, length = dx * dx + dy * dy
    for (let y = Math.max(0, Math.floor(Math.min(y0, y1) - reach)); y <= Math.min(H - 1, Math.ceil(Math.max(y0, y1) + reach)); y++)
      for (let x = Math.max(0, Math.floor(Math.min(x0, x1) - reach)); x <= Math.min(W - 1, Math.ceil(Math.max(x0, x1) + reach)); x++) {
        const along = length ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / length)) : 0
        const cover = Math.min(1, thick / 2 + 0.5 - Math.hypot(x - x0 - along * dx, y - y0 - along * dy))
        if (cover > 0) for (let c = 0; c < 3; c++) rgb[(y * W + x) * 3 + c]! += (colour[c]! - rgb[(y * W + x) * 3 + c]!) * cover
      }
  }
  const drawn = (points: Point[], thick: number, colour: number[]): void => points.slice(1).forEach((point, i) => line(points[i]!, point, thick, colour))

  const room = W / (text.length + 0.6)
  ;[...text].forEach((character, i) => {
    const size = between(7, 8.8), turn = between(-0.38, 0.38), lean = between(-0.25, 0.25), thick = between(5.5, 8), colour = ink()
    const x = room * (i + 0.8) + between(-5, 5), y = H / 2 + between(-6, 6), cos = Math.cos(turn), sin = Math.sin(turn)
    for (const stroke of strokes(GLYPHS[character] ?? ''))
      drawn(stroke.map(([u, v]): Point => { const dx = (u - 2 + lean * (3 - v)) * size, dy = (v - 3) * size; return bent([x + dx * cos - dy * sin, y + dx * sin + dy * cos]) }), thick, colour)
  })
  for (let lines = 0; lines < 4; lines++) {
    const from: Point = [between(0, W / 3), between(0, H)], to: Point = [between(W * 2 / 3, W), between(0, H)], bow = between(-18, 18)
    drawn(Array.from({ length: 13 }, (_, i): Point => [from[0] + (to[0] - from[0]) * i / 12, from[1] + (to[1] - from[1]) * i / 12 + bow * Math.sin(i / 12 * Math.PI)]), between(1.2, 2.2), ink())
  }
  for (let specks = 0; specks < 200; specks++) {
    const at: Point = [between(0, W), between(0, H)]
    line(at, at, between(1, 2.4), ink())
  }
  return png(W, H, rgb)
}

export class Captchas {
  readonly #db: DatabaseSync
  readonly #now: () => number

  constructor(db: DatabaseSync, now: () => number) {
    this.#db = db
    this.#now = now
    db.exec('CREATE TABLE IF NOT EXISTS captcha (id TEXT PRIMARY KEY, hash TEXT NOT NULL, expires INTEGER NOT NULL) STRICT')
  }

  #hash(id: string, text: string): string {
    return createHash('sha256').update(`${id}:${text.trim().toUpperCase()}`).digest('hex')
  }

  /** Four characters for a picture, and the id whoever answers names them by. */
  make(): { id: string; text: string } {
    const id = randomBytes(16).toString('hex'), text = Array.from({ length: 4 }, () => CHARACTERS[randomInt(CHARACTERS.length)]).join(''), now = this.#now()
    this.#db.prepare('DELETE FROM captcha WHERE expires <= ?').run(now)
    this.#db.prepare('INSERT INTO captcha (id, hash, expires) VALUES (?, ?, ?)').run(id, this.#hash(id, text), now + CAPTCHA_MS)
    return { id, text }
  }

  /** Whether `text` is what the picture of the id shows, large or small letters alike. Either way the picture is used up: a second answer needs another. */
  check(id: string, text: string): boolean {
    const row = this.#db.prepare('DELETE FROM captcha WHERE id = ? RETURNING hash, expires').get(id)
    return !!row && Number(row.expires) > this.#now() && row.hash === this.#hash(id, text)
  }
}
