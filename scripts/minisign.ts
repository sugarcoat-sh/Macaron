/** Checks the signatures of updates the way installed applications do: https://jedisct1.github.io/minisign/#signature-format */
import { createHash, createPublicKey, verify } from 'node:crypto';

const decode = (text: string) => Buffer.from(text, 'base64');

export interface PublicKey {
  id: string;
  key: ReturnType<typeof createPublicKey>;
}

/** Reads a key as Tauri writes it: the whole file, in Base64. */
export function readPublicKey(text: string): PublicKey {
  const data = decode(decode(text).toString().trim().split('\n').at(-1) ?? '');
  if (data.length !== 42 || data.subarray(0, 2).toString() !== 'Ed')
    throw new Error('This is no public key.');
  // What comes before the bare key says that it is one for Ed25519.
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), data.subarray(10)]);
  return {
    id: data.subarray(2, 10).toString('hex'),
    key: createPublicKey({ key: der, format: 'der', type: 'spki' }),
  };
}

/** Throws unless `signature`, as Tauri writes it, is of `contents`, by that key. Returns the version it was made for. */
export function verifySignature(
  contents: Buffer,
  signature: string,
  { id, key }: PublicKey,
): string | undefined {
  const [, first = '', comment = '', second = ''] = decode(signature).toString().trim().split(/\r?\n/);
  const data = decode(first);
  if (data.length !== 74 || data.subarray(0, 2).toString() !== 'ED') throw new Error('This is no signature.');
  if (data.subarray(2, 10).toString('hex') !== id) {
    throw new Error('It was signed with another key than the application expects.');
  }
  const own = data.subarray(10);
  const trusted = comment.replace(/^trusted comment: /, '');
  if (
    !verify(null, createHash('blake2b512').update(contents).digest(), key, own) ||
    !verify(null, Buffer.concat([own, Buffer.from(trusted)]), key, decode(second))
  ) {
    throw new Error('The signature does not match.');
  }
  return /(?:^|\t)version:([^\t]+)/.exec(trusted)?.[1];
}
