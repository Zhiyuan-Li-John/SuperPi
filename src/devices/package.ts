import { crc32, deflateRawSync } from 'node:zlib'

/** A file of a package: its path in it, its content, and whether it is a program. */
export type Entry = { path: string; bytes: Buffer; program?: boolean }

/** The files as a zip, as Windows unpacks without anything installed. */
export function zip(entries: readonly Entry[], at: number): Buffer {
  const date = new Date(at)
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1), day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  const files: Buffer[] = [], directory: Buffer[] = []
  let offset = 0
  for (const { path, bytes, program } of entries) {
    const name = Buffer.from(path), packed = deflateRawSync(bytes)
    // Version 2.0, UTF-8 names, deflate; then the time, the checksum and the sizes, which both records have alike.
    const about = Buffer.alloc(26)
    about.writeUInt16LE(20, 0)
    about.writeUInt16LE(0x0800, 2)
    about.writeUInt16LE(8, 4)
    about.writeUInt16LE(time, 6)
    about.writeUInt16LE(day, 8)
    about.writeUInt32LE(crc32(bytes), 10)
    about.writeUInt32LE(packed.length, 14)
    about.writeUInt32LE(bytes.length, 18)
    about.writeUInt16LE(name.length, 22)
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), about, name, packed])
    // No comment, one disk, no attributes but the mode; and where the file's own record starts.
    const where = Buffer.alloc(14)
    where.writeUInt32LE(((program ? 0o100755 : 0o100644) << 16) >>> 0, 6)
    where.writeUInt32LE(offset, 10)
    // Made on Unix, so the mode is read where modes mean something.
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([20, 3]), about, where, name]))
    files.push(local)
    offset += local.length
  }
  const list = Buffer.concat(directory), end = Buffer.alloc(22)
  end.write('PK\x05\x06')
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(list.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...files, list, end])
}
