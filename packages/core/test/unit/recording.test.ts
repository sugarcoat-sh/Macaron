import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readMp4Duration } from '../../src/recording.ts';
import { temporaryDirectory } from '../support.ts';

function box(type: string, ...parts: Buffer[]): Buffer {
  const header = Buffer.alloc(8, type, 'latin1');
  const body = Buffer.concat(parts);
  header.writeUInt32BE(body.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}
/** The header of a movie, whose fields are longer in version 1. */
function movie(version: 0 | 1, scale: number, duration: number): Buffer {
  const fields = Buffer.alloc(100);
  fields[0] = version;
  fields.writeUInt32BE(scale, version === 1 ? 20 : 12);
  if (version === 1) fields.writeBigUInt64BE(BigInt(duration), 24);
  else fields.writeUInt32BE(duration, 16);
  return box('moov', box('mvhd', fields));
}
/** Android writes this until it knows the length, and replaces it when the recording ends. */
const unfinished = Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from('mdat????????'), Buffer.alloc(100)]);

describe('the length of a video', () => {
  const read = (...parts: Buffer[]) => {
    const file = join(temporaryDirectory(), 'video.mp4');
    writeFileSync(file, Buffer.concat(parts));
    return readMp4Duration(file);
  };
  const start = box('ftyp', Buffer.from('mp42'));

  it('is found wherever the index is', async () => {
    expect(await read(start, movie(0, 10_000, 25_000), box('mdat', Buffer.alloc(50)))).toBe(2500);
    expect(await read(start, box('mdat', Buffer.alloc(50)), movie(1, 1000, 4000))).toBe(4000);
  });

  it('is unknown if the recording was not finished', async () => {
    expect(await read(start, unfinished)).toBeUndefined();
    expect(await read(start, box('free', Buffer.alloc(50)))).toBeUndefined();
    expect(await read(movie(0, 1000, 1000).subarray(0, 30))).toBeUndefined();
    expect(await read()).toBeUndefined();
  });
});
