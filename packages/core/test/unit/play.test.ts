import { createVerify, generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Artifacts } from '../../src/artifacts.ts';
import { parseManifest } from '../../src/bundletool.ts';
import { Config } from '../../src/config.ts';
import { MacaronError } from '../../src/errors.ts';
import { Play } from '../../src/play.ts';
import type { Signing } from '../../src/signing.ts';
import { fixture, temporaryDirectory, testHost } from '../support.ts';

const APP = 'com.example.app';
const MB = 1024 * 1024;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY = {
  type: 'service_account',
  client_email: 'ci@example.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  // Must not be used.
  token_uri: 'https://evil.example/token',
};

interface Schema {
  type?: string;
  $ref?: string;
  enum?: string[];
  items?: Schema;
  properties?: Record<string, Schema>;
}
const API = JSON.parse(fixture('play-api.json')) as {
  schemas: Record<string, Schema>;
  commitParameters: string[];
  behaviours: string[];
};

/** Google refuses fields it does not know. */
function check(value: unknown, schema: Schema, path: string): void {
  if (schema.$ref) {
    check(value, API.schemas[schema.$ref] ?? {}, path);
  } else if (schema.type === 'array') {
    expect(value, path).toBeInstanceOf(Array);
    for (const item of value as unknown[]) check(item, schema.items ?? {}, `${path}[]`);
  } else if (schema.type === 'object') {
    for (const [key, item] of Object.entries(value as object)) {
      expect(Object.keys(schema.properties ?? {}), path).toContain(key);
      check(item, schema.properties?.[key] ?? {}, `${path}.${key}`);
    }
  } else {
    expect(typeof value, path).toBe(schema.type === 'integer' ? 'number' : schema.type);
    if (schema.enum) expect(schema.enum).toContain(value);
  }
}

type Tracks = Record<string, Record<string, unknown>[]>;

/** Behaves as the documentation of the Android Publisher API says. */
class FakePlay {
  live: Tracks;
  readonly requests: string[] = [];
  received = Buffer.alloc(0);
  /** The connection breaks once this much of a file has arrived. */
  losesAnswerAt: number | undefined;
  /** Edits that were neither committed nor deleted. */
  readonly open = new Set<string>();
  /** Answers instead of the usual one, once, to the first request that matches. */
  readonly surprises: { match: RegExp; answer: () => Response }[] = [];
  #draft: Tracks = {};
  #size = 0;

  constructor(live: Tracks = {}) {
    this.live = live;
  }

  surprise(match: RegExp, answer: () => Response): void {
    this.surprises.push({ match, answer });
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const line = `${method} ${url.pathname.replace(/^.*\/applications\//, '')}${url.search}`;
    this.requests.push(line);
    const headers = new Headers(init.headers);
    const index = this.surprises.findIndex(({ match }) => match.test(line));
    if (index >= 0) return (this.surprises.splice(index, 1)[0] as (typeof this.surprises)[0]).answer();

    if (url.href === 'https://oauth2.googleapis.com/token') {
      const [head, claims, signature] = String((init.body as URLSearchParams).get('assertion')).split('.');
      const valid = createVerify('RSA-SHA256').update(`${head}.${claims}`);
      expect(valid.verify(publicKey, signature ?? '', 'base64url')).toBe(true);
      expect(JSON.parse(Buffer.from(claims ?? '', 'base64url').toString())).toMatchObject({
        iss: KEY.client_email,
        aud: url.href,
      });
      return Response.json({ access_token: 'token', expires_in: 3600 });
    }
    expect(url.origin).toBe('https://androidpublisher.googleapis.com');
    if (url.pathname === '/session') return this.#receive(headers, init.body as Buffer);
    expect(headers.get('authorization')).toBe('Bearer token');

    const path = line.slice(method.length + 1).replace(`${APP}/`, '');
    if (method === 'POST' && path === 'edits') {
      this.#draft = structuredClone(this.live);
      this.open.add('e1');
      return Response.json({ id: 'e1', expiryTimeSeconds: '1' });
    }
    expect(this.open).toContain('e1');
    if (path.startsWith('edits/e1/bundles?uploadType=resumable')) {
      this.#size = Number(headers.get('x-upload-content-length'));
      return new Response(null, {
        headers: { location: 'https://androidpublisher.googleapis.com/session' },
      });
    }
    if (method === 'GET' && path === 'edits/e1/tracks') {
      const tracks = Object.entries(this.#draft).map(([track, releases]) => ({ track, releases }));
      return Response.json({ kind: 'androidpublisher#tracksListResponse', tracks });
    }
    if (method === 'PUT' && path.startsWith('edits/e1/tracks/')) {
      const body = JSON.parse(String(init.body));
      check(body, { $ref: 'Track' }, 'track');
      this.#draft[body.track] = body.releases;
      return Response.json(body);
    }
    if (path === 'edits/e1:validate') return Response.json({ id: 'e1' });
    if (path.startsWith('edits/e1:commit')) {
      for (const name of url.searchParams.keys()) expect(API.commitParameters).toContain(name);
      expect(API.behaviours).toContain(url.searchParams.get('changesInReviewBehavior'));
      this.live = this.#draft;
      this.open.delete('e1');
      return Response.json({ id: 'e1' });
    }
    if (method === 'DELETE' && path === 'edits/e1') {
      this.open.delete('e1');
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${line}`);
  };

  #receive(headers: Headers, body: Buffer): Response {
    expect(headers.has('authorization')).toBe(false);
    const range = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(headers.get('content-range') ?? '');
    expect(Number(range?.[3])).toBe(this.#size);
    if (range?.[1] !== undefined) {
      expect(Number(range[1])).toBe(this.received.length);
      expect(body).toHaveLength(Number(range[2]) - Number(range[1]) + 1);
      this.received = Buffer.concat([this.received, body]);
      if (this.received.length === this.losesAnswerAt) {
        this.losesAnswerAt = undefined;
        throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
      }
    }
    if (this.received.length === this.#size) return Response.json({ versionCode: 7, sha256: '' });
    const end = this.received.length - 1;
    return new Response(null, { status: 308, headers: end < 0 ? {} : { range: `bytes=0-${end}` } });
  }
}

function setUp(
  live?: Tracks,
  { env, signature = {}, size = 1000 }: { env?: NodeJS.ProcessEnv; signature?: object; size?: number } = {},
) {
  const home = temporaryDirectory({ 'key.json': JSON.stringify(KEY) });
  const content = Buffer.alloc(size, 'macaron');
  writeFileSync(join(home, 'app.aab'), content);
  const host = testHost(home, { env: env ?? { MACARON_PLAY_CREDENTIALS: join(home, 'key.json') } });
  const server = new FakePlay(live);
  const artifacts = {
    read: async () => ({ package: APP, versionCode: 7, versionName: '1.0', format: 'aab' }),
  } as unknown as Artifacts;
  const signing = {
    info: async () => ({
      signed: true,
      valid: true,
      certificates: [{ subject: 'CN=Upload' }],
      ...signature,
    }),
  } as unknown as Signing;
  const play = new Play(host, new Config(host), artifacts, signing, server.fetch);
  return { play, server, content, home };
}

const completed = { name: '0.9', versionCodes: ['6'], status: 'completed' };
const rollingOut = {
  name: '1.0',
  versionCodes: ['7'],
  status: 'inProgress',
  userFraction: 0.1,
  inAppUpdatePriority: 3,
};
const draft = { name: 'Next', versionCodes: ['8'], status: 'draft' };

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (reason) => reason,
  );
  expect(error).toBeInstanceOf(MacaronError);
  return error as MacaronError;
};

describe('publishing', () => {
  it('releases to internal testers unless told otherwise', async () => {
    const { play, server, content } = setUp({ production: [completed] });
    const result = await play.publish('app.aab', { notes: { 'en-US': 'New', de: 'Neu' } });
    expect(result).toEqual({
      package: APP,
      track: 'internal',
      published: true,
      release: {
        name: null,
        versionCodes: [7],
        status: 'completed',
        rollout: 100,
        notes: { 'en-US': 'New', de: 'Neu' },
      },
    });
    expect(server.received.equals(content)).toBe(true);
    expect(server.live).toMatchObject({ production: [completed], internal: [{ versionCodes: ['7'] }] });
    // A review that is going on is never cancelled.
    expect(server.requests.at(-1)).toBe(
      `POST ${APP}/edits/e1:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`,
    );
    expect(server.requests.at(-2)).toMatch(/:validate$/);
  });

  it('keeps the current version while a new one is rolled out', async () => {
    const { play, server } = setUp({ production: [completed] });
    await play.publish('app.aab', { track: 'production', rollout: 10, holdReview: true });
    expect(server.live.production).toMatchObject([{ status: 'inProgress', userFraction: 0.1 }, completed]);
    expect(server.requests.at(-1)).toContain('changesNotSentForReview=true');
  });

  it('never ends a rollout or draft unasked', async () => {
    for (const [there, options] of [
      [rollingOut, {}],
      [{ ...rollingOut, status: 'halted' }, { rollout: 5 }],
      [draft, { draft: true }],
    ] as const) {
      const { play, server } = setUp({ production: [there, completed] });
      const before = structuredClone(server.live);
      const publishing = play.publish('app.aab', { track: 'production', ...options });
      expect(await failure(publishing)).toMatchObject({ code: 'ROLLOUT_ACTIVE' });
      expect(server.live).toEqual(before);
      // Found out before the upload, and nothing is left behind.
      expect(server.received).toHaveLength(0);
      expect(server.open.size).toBe(0);
      await play.publish('app.aab', { track: 'production', ...options, replace: true });
      expect(server.live.production).not.toContainEqual(there);
    }
  });

  it('leaves a draft alone that is not in the way', async () => {
    const { play, server } = setUp({ production: [draft, completed] });
    await play.publish('app.aab', { track: 'production' });
    expect(server.live.production).toMatchObject([{ versionCodes: ['7'] }, draft]);
  });

  it('can only have it checked', async () => {
    const { play, server } = setUp({ internal: [completed] });
    expect(await play.publish('app.aab', { validateOnly: true })).toMatchObject({ published: false });
    expect(server.live).toEqual({ internal: [completed] });
    expect(server.requests.slice(-2)).toEqual([`POST ${APP}/edits/e1:validate`, `DELETE ${APP}/edits/e1`]);
  });

  it('discards everything if Google refuses', async () => {
    const { play, server } = setUp();
    const refusal = { error: { code: 403, message: 'You cannot rollout this release.' } };
    server.surprise(/:validate/, () => Response.json(refusal, { status: 403 }));
    expect(await failure(play.publish('app.aab'))).toMatchObject({
      code: 'PLAY_REQUEST_FAILED',
      message: expect.stringContaining('You cannot rollout this release.'),
      suggestion: expect.stringContaining('Users and permissions'),
    });
    expect(server.live).toEqual({});
    expect(server.open.size).toBe(0);
  });

  it('says so if it does not know whether it was released', async () => {
    const { play, server } = setUp();
    server.surprise(/:commit/, () => {
      throw new TypeError('fetch failed');
    });
    expect(await failure(play.publish('app.aab'))).toMatchObject({
      message: expect.stringContaining('did not say'),
      suggestion: expect.stringContaining('macaron publish status'),
    });
    expect(server.requests.at(-1)).toContain(':commit');
  });

  it('refuses unsigned files, debug keys and unknown tracks', async () => {
    const attempts: [object, object, string][] = [
      [{ signed: false, valid: false, certificates: [] }, {}, 'SIGNATURE_INVALID'],
      [{ certificates: [{ subject: 'C=US, O=Android, CN=Android Debug' }] }, {}, 'SIGNATURE_INVALID'],
      [{}, { track: 'prodution' }, 'RELEASE_NOT_FOUND'],
      [{}, { rollout: 0 }, 'INVALID_ARGUMENT'],
    ];
    for (const [signature, options, code] of attempts) {
      const { play, server } = setUp({}, { signature });
      expect(await failure(play.publish('app.aab', options))).toMatchObject({ code });
      expect(server.received).toHaveLength(0);
      expect(server.live).toEqual({});
    }
  });
});

describe('uploads', () => {
  it('are sent in parts, and continue where they were interrupted', async () => {
    const { play, server, content } = setUp({}, { size: 18 * MB + 5 });
    const percents: (number | null)[] = [];
    server.surprise(/session/, () => new Response(null, { status: 503 }));
    server.losesAnswerAt = 16 * MB;
    await play.publish('app.aab', {
      onProgress: ({ stage, percent }) => stage === 'uploading' && percents.push(percent),
    });
    expect(server.received.equals(content)).toBe(true);
    expect(percents.at(-1)).toBe(100);
    expect(server.losesAnswerAt).toBeUndefined();
  });

  it('give up in the end', async () => {
    const { play, server } = setUp();
    for (let i = 0; i < 4; i++) server.surprise(/session/, () => new Response(null, { status: 503 }));
    expect(await failure(play.publish('app.aab'))).toMatchObject({ code: 'PLAY_REQUEST_FAILED' });
    expect(server.open.size).toBe(0);
  }, 20_000);

  it('can be cancelled', async () => {
    const { play, server } = setUp({}, { size: 18 * MB });
    const controller = new AbortController();
    const publishing = play.publish('app.aab', {
      signal: controller.signal,
      onProgress: ({ percent }) => (percent ?? 0) > 0 && controller.abort(),
    });
    expect(await failure(publishing)).toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(server.live).toEqual({});
    expect(server.open.size).toBe(0);
  });
});

describe('releases', () => {
  it('are listed without leaving an edit behind', async () => {
    const { play, server } = setUp({ production: [rollingOut, completed], beta: [] });
    expect(await play.status(APP)).toMatchObject([
      { track: 'production', releases: [{ status: 'rolling-out', rollout: 10 }, { rollout: 100 }] },
      { track: 'beta', releases: [] },
    ]);
    expect(server.requests.join()).not.toMatch(/validate|commit/);
    expect(server.open.size).toBe(0);
  });

  it('are promoted with their notes', async () => {
    const notes = [{ language: 'en-US', text: 'New' }];
    const newer = { ...completed, versionCodes: ['7'], releaseNotes: notes };
    const { play, server } = setUp({ internal: [draft, completed, newer], production: [completed] });
    const result = await play.promote(APP, { from: 'internal', to: 'production', rollout: 20 });
    expect(result.release).toMatchObject({ versionCodes: [7], rollout: 20, notes: { 'en-US': 'New' } });
    expect(server.live.production).toHaveLength(2);
    expect(await failure(play.promote(APP, { from: 'beta', to: 'production' }))).toMatchObject({
      code: 'RELEASE_NOT_FOUND',
    });
  });

  it('are rolled out further, halted and continued, keeping what else is set', async () => {
    const { play, server } = setUp({ production: [rollingOut, completed] });
    await play.rollout(APP, { rollout: 50 });
    expect(server.live.production).toEqual([{ ...rollingOut, userFraction: 0.5 }, completed]);
    await play.rollout(APP, { halt: true });
    expect(server.live.production?.[0]).toMatchObject({ status: 'halted', userFraction: 0.5 });
    expect(await failure(play.rollout(APP, { rollout: 20 }))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    const { release } = await play.rollout(APP, { rollout: 100 });
    expect(release).toMatchObject({ status: 'completed', rollout: 100 });
    const { userFraction, ...rest } = rollingOut;
    expect(server.live.production).toEqual([{ ...rest, status: 'completed' }]);
    expect(await failure(play.rollout(APP, { halt: true }))).toMatchObject({ code: 'RELEASE_NOT_FOUND' });
  });
});

describe('the service account', () => {
  it('can come from the environment', async () => {
    const { play } = setUp({}, { env: { MACARON_PLAY_CREDENTIALS_JSON: JSON.stringify(KEY) } });
    expect(await play.status(APP)).toEqual([]);
  });

  it('is asked for if missing', async () => {
    const { play, server } = setUp({}, { env: {} });
    expect(await failure(play.status(APP))).toMatchObject({ code: 'PLAY_CREDENTIALS_REQUIRED' });
    expect(server.requests).toEqual([]);
  });

  it('is never repeated in an error', async () => {
    const secret = 'c2VjcmV0';
    for (const env of [
      { MACARON_PLAY_CREDENTIALS_JSON: secret },
      { MACARON_PLAY_CREDENTIALS_JSON: JSON.stringify({ ...KEY, type: 'user', private_key: secret }) },
      { MACARON_PLAY_CREDENTIALS_JSON: JSON.stringify({ ...KEY, private_key: secret }) },
    ]) {
      const error = await failure(setUp({}, { env }).play.status(APP));
      expect(error.code).toBe('PLAY_CREDENTIALS_INVALID');
      expect(JSON.stringify(error) + error.stack).not.toContain(secret);
    }
  });

  it('may have been refused', async () => {
    const { play, server } = setUp();
    const refusal = { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' };
    server.surprise(/token/, () => Response.json(refusal, { status: 400 }));
    expect(await failure(play.status(APP))).toMatchObject({
      code: 'PLAY_CREDENTIALS_INVALID',
      message: expect.stringContaining('Invalid JWT Signature.'),
    });
  });
});

it('reads the manifest of a bundle', () => {
  expect(parseManifest(fixture('bundle-manifest.xml'))).toEqual({
    package: 'sh.sugarcoat.macaron.gradlefixture.free',
    versionCode: 3,
    versionName: '1.2.0',
  });
  expect(parseManifest('<other/>')).toBeUndefined();
});
