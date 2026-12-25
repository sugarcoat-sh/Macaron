/** Turns the video of a device screen into frames to draw, with the decoder of the web view. */

export interface Picture {
  /** H.264 in Annex B format, as base64. */
  data: string;
  key: boolean;
  codec: string | null;
}

/** Decoding takes milliseconds. Without a frame after this long, there is no decoder that works. */
const PATIENCE_MS = 5000;

export const canPlay = (): boolean => typeof VideoDecoder === 'function';

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export class VideoPlayer {
  readonly #draw: (frame: VideoFrame) => void;
  readonly #fail: (error: unknown) => void;
  #decoder: VideoDecoder | undefined;
  #count = 0;
  #patience: ReturnType<typeof setTimeout> | undefined;

  /** Frames are only valid during `draw`. After `fail`, nothing more comes. */
  constructor(draw: (frame: VideoFrame) => void, fail: (error: unknown) => void) {
    this.#draw = draw;
    this.#fail = (error) => {
      this.close();
      fail(error);
    };
  }

  /** The next picture belongs to another video. */
  restart(): void {
    clearTimeout(this.#patience);
    if (this.#decoder && this.#decoder.state !== 'closed') this.#decoder.close();
    this.#decoder = undefined;
  }

  close(): void {
    this.restart();
  }

  push({ data, key, codec }: Picture): void {
    try {
      if (!this.#decoder) {
        if (!key || !codec) return;
        this.#decoder = this.#start(codec);
      }
      this.#decoder.decode(
        new EncodedVideoChunk({
          type: key ? 'key' : 'delta',
          // Only the order counts, as each one is shown as soon as it is there.
          timestamp: this.#count++ * 1000,
          data: decodeBase64(data),
        }),
      );
    } catch (error) {
      this.#fail(error);
    }
  }

  #start(codec: string): VideoDecoder {
    const decoder: VideoDecoder = new VideoDecoder({
      output: (frame) => {
        clearTimeout(this.#patience);
        if (decoder === this.#decoder) this.#draw(frame);
        frame.close();
      },
      error: (error) => {
        if (decoder === this.#decoder) this.#fail(error);
      },
    });
    decoder.configure({ codec, optimizeForLatency: true });
    this.#patience = setTimeout(() => this.#fail(new Error('The video cannot be shown.')), PATIENCE_MS);
    return decoder;
  }
}
