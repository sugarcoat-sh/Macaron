import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BrokenVideo, PictureSplitter, splitPictures } from '../../src/h264.ts';
import { parseScreenState, videoSize } from '../../src/screen-stream.ts';
import { sleep } from '../../src/util.ts';

const video = readFileSync(join(import.meta.dirname, '../fixtures/screen.h264'));

function split(size: number): Buffer[] {
  const chunks: Buffer[] = [];
  for (let at = 0; at < video.length; at += size) chunks.push(video.subarray(at, at + size));
  return chunks;
}

describe('splitting a video into pictures', () => {
  it('finds the same ones however it arrives', () => {
    const read = (size: number) => {
      const splitter = new PictureSplitter();
      const pictures = split(size).flatMap((chunk) => splitter.push(chunk));
      const last = splitter.flush();
      return last ? [...pictures, last] : pictures;
    };
    const whole = read(video.length);
    expect(whole).toHaveLength(11);
    expect(whole.map(({ key }) => key)).toEqual([true, ...Array(10).fill(false)]);
    expect(whole.map(({ codec }) => codec)).toEqual(['avc1.42c029', ...Array(10).fill(null)]);
    expect(Buffer.concat(whole.map(({ data }) => data)).equals(video)).toBe(true);
    for (const size of [1, 7, 1000, 4096]) {
      expect(read(size).map(({ data }) => data.length)).toEqual(whole.map(({ data }) => data.length));
    }
  });

  it('keeps the slices of one picture together', () => {
    const unit = (...bytes: number[]) => Buffer.from([0, 0, 0, 1, ...bytes, 9, 9]);
    const splitter = new PictureSplitter();
    // The second slice of the first picture does not start at its first block.
    const parts = [
      unit(0x67, 66, 0, 30),
      unit(0x68, 1),
      unit(0x65, 0x88),
      unit(0x65, 0x48),
      unit(0x41, 0x9a),
    ];
    const pictures = splitter.push(Buffer.concat(parts));
    expect(pictures).toHaveLength(1);
    expect(pictures[0]?.data).toHaveLength(parts.slice(0, 4).reduce((sum, part) => sum + part.length, 0));
  });

  it('passes on the last one when nothing moves any more', async () => {
    const chunks = async function* () {
      yield video;
      await new Promise(() => {});
    };
    const pictures = splitPictures(chunks(), 20);
    for (let count = 0; count < 11; count++) expect((await pictures.next()).done).toBe(false);
  });

  it('notices when that was too early, and when it is no video', async () => {
    const torn = async function* () {
      yield video.subarray(0, 5000);
      await sleep(100);
      yield video.subarray(5000);
    };
    const read = async (chunks: AsyncGenerator<Buffer, void, void>) => {
      for await (const _ of splitPictures(chunks, 10));
    };
    await expect(read(torn())).rejects.toMatchObject({ reason: 'torn' });
    const message = async function* () {
      yield Buffer.from('ERROR: unable to configure video/avc codec\n');
    };
    const error = await read(message()).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(BrokenVideo);
    expect(error).toMatchObject({ reason: 'not-video', text: 'ERROR: unable to configure video/avc codec' });
  });
});

describe('the state of the screen', () => {
  const display =
    '    init=1256x2808 560dpi mMinSizeOfResizeableTaskDp=220 cur=2808x1256 app=2808x1256 rng=1256x1256-2808x2808';

  it('is read from Android', () => {
    expect(parseScreenState(`  mWakefulness=Awake\n${display}`)).toEqual({
      type: 'screen',
      ...{ on: true, width: 2808, height: 1256 },
    });
    for (const off of ['Dozing', 'Asleep'])
      expect(parseScreenState(`  mWakefulness=${off}\n${display}`)?.on).toBe(false);
    expect(parseScreenState('nothing')).toBeUndefined();
  });

  it('decides on the size of the video', () => {
    expect(videoSize({ width: 1256, height: 2808 }, 720)).toEqual({ width: 720, height: 1616 });
    expect(videoSize({ width: 2808, height: 1256 }, 720)).toEqual({ width: 1616, height: 720 });
    expect(videoSize({ width: 320, height: 640 }, 720)).toEqual({ width: 320, height: 640 });
  });
});
