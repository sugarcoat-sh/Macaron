import { createWriteStream } from 'node:fs';
import { type FileHandle, mkdir, open, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { MacaronError } from './errors.ts';

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const SYMLINK = 0xa000;
const FILE_TYPE = 0xf000;

interface Entry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  mode: number;
  offset: number;
  /** The entry as it is in the directory. */
  record: Buffer;
}

function invalid(file: string, reason: string): MacaronError {
  return new MacaronError('DOWNLOAD_FAILED', `${file} is not a usable ZIP archive: ${reason}.`);
}

async function readAt(archive: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await archive.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

async function* readRange(archive: FileHandle, start: number, length: number): AsyncGenerator<Buffer> {
  for (let done = 0; done < length; ) {
    const chunk = await readAt(archive, start + done, Math.min(length - done, 256 * 1024));
    if (chunk.length === 0) return;
    done += chunk.length;
    yield chunk;
  }
}

async function readDirectory(
  archive: FileHandle,
  file: string,
): Promise<{ entries: Entry[]; start: number }> {
  const { size } = await archive.stat();
  // The end record is 22 bytes, followed by a comment of up to 64 KB.
  const tail = await readAt(archive, Math.max(0, size - 65_557), Math.min(size, 65_557));
  let end = tail.length - 22;
  while (end >= 0 && tail.readUInt32LE(end) !== END_OF_DIRECTORY) end--;
  if (end < 0) throw invalid(file, 'it has no directory');
  const count = tail.readUInt16LE(end + 10);
  const length = tail.readUInt32LE(end + 12);
  const start = tail.readUInt32LE(end + 16);
  if (count === 0xffff || start === 0xffffffff) throw invalid(file, 'ZIP64 is not supported');
  const directory = await readAt(archive, start, length);
  const entries: Entry[] = [];
  for (let position = 0; entries.length < count; ) {
    if (position + 46 > directory.length || directory.readUInt32LE(position) !== DIRECTORY_ENTRY) {
      throw invalid(file, 'its directory is damaged');
    }
    const nameLength = directory.readUInt16LE(position + 28);
    const recordLength =
      46 + nameLength + directory.readUInt16LE(position + 30) + directory.readUInt16LE(position + 32);
    entries.push({
      name: directory.toString('utf8', position + 46, position + 46 + nameLength),
      method: directory.readUInt16LE(position + 10),
      crc: directory.readUInt32LE(position + 16),
      compressedSize: directory.readUInt32LE(position + 20),
      mode: directory.readUInt32LE(position + 38) >>> 16,
      offset: directory.readUInt32LE(position + 42),
      record: directory.subarray(position, position + recordLength),
    });
    position += recordLength;
  }
  return { entries, start };
}

/** Path of an entry inside `directory`. Archives must not be able to write anywhere else. */
function targetOf(directory: string, name: string, file: string): string {
  const path = normalize(name.replaceAll('\\', '/'));
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || path === '..' || path.startsWith(`..${sep}`)) {
    throw invalid(file, `"${name}" points outside of it`);
  }
  return join(directory, path);
}

export interface ExtractOptions {
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
}

/** Extracts a ZIP archive, keeping executable bits, which the `jar` tool and some `tar` versions lose. */
export async function extractZip(
  file: string,
  directory: string,
  options: ExtractOptions = {},
): Promise<void> {
  const archive = await open(file);
  try {
    const { entries } = await readDirectory(archive, file);
    const links: { target: string; path: string }[] = [];
    for (const [index, entry] of entries.entries()) {
      const path = targetOf(directory, entry.name, file);
      if (entry.name.endsWith('/')) {
        await mkdir(path, { recursive: true });
        continue;
      }
      if (entry.method !== 0 && entry.method !== 8)
        throw invalid(file, `"${entry.name}" uses an unknown method`);
      const header = await readAt(archive, entry.offset, 30);
      if (header.length < 30 || header.readUInt32LE(0) !== LOCAL_ENTRY) throw invalid(file, 'it is damaged');
      const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      const source = Readable.from(readRange(archive, start, entry.compressedSize));
      let crc = 0;
      const check = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          crc = crc32(chunk, crc);
          done(null, chunk);
        },
      });
      const stages = entry.method === 8 && entry.compressedSize > 0 ? [createInflateRaw(), check] : [check];
      await mkdir(dirname(path), { recursive: true });
      if ((entry.mode & FILE_TYPE) === SYMLINK) {
        const chunks: Buffer[] = [];
        check.on('data', (chunk: Buffer) => chunks.push(chunk));
        await pipeline([source, ...stages]);
        const target = Buffer.concat(chunks).toString('utf8');
        targetOf(directory, join(dirname(entry.name), target), file);
        links.push({ target, path });
      } else {
        const output = createWriteStream(path, { mode: entry.mode & 0o777 || 0o644 });
        await pipeline([source, ...stages, output], { signal: options.signal });
      }
      if (crc !== entry.crc) throw invalid(file, `"${entry.name}" is damaged`);
      options.onProgress?.(Math.floor(((index + 1) / entries.length) * 100));
    }
    // Last, so that no entry can be written through a link.
    for (const { target, path } of links) await symlink(target, path);
  } finally {
    await archive.close();
  }
}

/** Copies a ZIP archive without some of its entries. The others are copied as they are, still compressed. */
export async function copyZipWithout(
  file: string,
  target: string,
  omit: (name: string) => boolean,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const archive = await open(file);
  try {
    const { entries, start } = await readDirectory(archive, file);
    const kept: Buffer[] = [];
    const parts = async function* () {
      let position = 0;
      const ordered = entries.toSorted((a, b) => a.offset - b.offset);
      for (const [index, entry] of ordered.entries()) {
        if (omit(entry.name)) continue;
        // Sizes can follow the contents, so an entry is everything up to the next one.
        const length = (ordered[index + 1]?.offset ?? start) - entry.offset;
        const record = Buffer.from(entry.record);
        record.writeUInt32LE(position, 42);
        kept.push(record);
        yield* readRange(archive, entry.offset, length);
        position += length;
      }
      const directory = Buffer.concat(kept);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(END_OF_DIRECTORY, 0);
      end.writeUInt16LE(kept.length, 8);
      end.writeUInt16LE(kept.length, 10);
      end.writeUInt32LE(directory.length, 12);
      end.writeUInt32LE(position, 16);
      yield directory;
      yield end;
    };
    await pipeline(parts, createWriteStream(target), { signal: options.signal });
  } finally {
    await archive.close();
  }
}
