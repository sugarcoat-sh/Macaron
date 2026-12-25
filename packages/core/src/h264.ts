import { sleep } from './util.ts';

/** Types of the units a video consists of, as far as they matter for telling pictures apart. */
const SLICE = 1;
const KEY_SLICE = 5;
const PARAMETERS = 7;

export interface Picture {
  /** One picture in Annex B format. A key picture comes with the parameters of the video. */
  data: Buffer;
  /** Can be shown without the ones before it. */
  key: boolean;
  /** Set for key pictures, in the form that browsers know, such as `avc1.42c02a`. */
  codec: string | null;
}

/** Where each unit starts: at its start code, which is 00 00 01 or 00 00 00 01. */
function findUnits(data: Buffer, from: number): { start: number; header: number }[] {
  const units: { start: number; header: number }[] = [];
  for (let at = data.indexOf('\0\0\x01', from, 'latin1'); at !== -1; ) {
    units.push({ start: at > from && data[at - 1] === 0 ? at - 1 : at, header: at + 3 });
    at = data.indexOf('\0\0\x01', at + 3, 'latin1');
  }
  return units;
}

function describe(data: Buffer): Picture {
  let key = false;
  let codec: string | null = null;
  for (const { header } of findUnits(data, 0)) {
    const type = (data[header] ?? 0) & 31;
    if (type === KEY_SLICE) key = true;
    if (type === PARAMETERS) codec = `avc1.${data.toString('hex', header + 1, header + 4)}`;
  }
  return { data, key, codec };
}

/** The recorder said something else, or the rest of a picture came after it seemed complete. */
export class BrokenVideo extends Error {
  readonly text: string;
  readonly reason: 'torn' | 'not-video';

  constructor(reason: BrokenVideo['reason'], text = '') {
    super(reason);
    this.reason = reason;
    this.text = text;
  }
}

/** Cuts a video in Annex B format into pictures. */
export class PictureSplitter {
  #pending: Buffer = Buffer.alloc(0);
  /** Anything the recorder sends has to go on with a new unit, as what came before was taken to be complete. */
  #boundary = true;
  #started = false;
  /** Whether there is a slice, without which it is no picture. */
  #complete = false;

  push(chunk: Buffer): Picture[] {
    this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    if (this.#pending.length < 4) return [];
    if (this.#boundary) {
      if (this.#pending.readUInt32BE(0) !== 1 && this.#pending.readUIntBE(0, 3) !== 1)
        throw new BrokenVideo(
          this.#started ? 'torn' : 'not-video',
          this.#pending.toString('utf8', 0, 500).trim(),
        );
      this.#boundary = false;
      this.#started = true;
    }
    const pictures: Picture[] = [];
    let begin = 0;
    let complete = false;
    for (const { start, header } of findUnits(this.#pending, 0)) {
      if (header + 1 >= this.#pending.length) break;
      const type = (this.#pending[header] ?? 0) & 31;
      const slice = type >= SLICE && type <= KEY_SLICE;
      // A picture can have several slices. The first one starts at its first block, which is a 1 bit.
      if (complete && (!slice || ((this.#pending[header + 1] ?? 0) & 0x80) !== 0)) {
        pictures.push(describe(this.#pending.subarray(begin, start)));
        begin = start;
        complete = false;
      }
      complete ||= slice;
    }
    this.#pending = this.#pending.subarray(begin);
    this.#complete = complete;
    return pictures;
  }

  /** Takes what is there for a whole picture. Only the start of the next one would prove it. */
  flush(): Picture | undefined {
    if (!this.#complete) return undefined;
    const picture = describe(this.#pending);
    this.#pending = Buffer.alloc(0);
    this.#complete = false;
    this.#boundary = true;
    return picture;
  }
}

/**
 * Cuts a video into pictures as it arrives. While nothing moves on the screen, no next picture comes to mark the end of the
 * last one, so that is passed on once nothing has come for `idle` milliseconds.
 */
export async function* splitPictures(
  chunks: AsyncGenerator<Buffer, void, void>,
  idle: number,
  signal?: AbortSignal,
): AsyncGenerator<Picture, void, void> {
  const splitter = new PictureSplitter();
  let next = chunks.next();
  let waiting = false;
  try {
    for (;;) {
      const stop = new AbortController();
      const result = waiting
        ? await Promise.race([
            next,
            sleep(idle, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal).catch(() => next),
          ])
        : await next;
      stop.abort();
      if (!result) {
        waiting = false;
        const last = splitter.flush();
        if (last) yield last;
        continue;
      }
      if (result.done) break;
      const pictures = splitter.push(result.value);
      next = chunks.next();
      waiting = true;
      yield* pictures;
    }
    const last = splitter.flush();
    if (last) yield last;
  } finally {
    next.catch(() => {});
    await chunks.return();
  }
}
