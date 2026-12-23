import { createSign } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { Artifacts } from './artifacts.ts';
import type { Config } from './config.ts';
import type { Fetch } from './download.ts';
import { MacaronError, throwIfAborted } from './errors.ts';
import type { Host } from './host.ts';
import type { PlayRelease, PlayTrack, PublishResult } from './models.ts';
import type { OperationOptions } from './progress.ts';
import type { Signing } from './signing.ts';
import { sleep } from './util.ts';

const API = 'https://androidpublisher.googleapis.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
/** Google wants multiples of 256 KB. */
const CHUNK_BYTES = 8 * 1024 * 1024;
const ATTEMPTS = 4;
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** A release as the API has it. Fields that are not known here are passed back as they came. */
interface Release {
  name?: string;
  versionCodes?: string[];
  status: 'draft' | 'inProgress' | 'halted' | 'completed';
  userFraction?: number;
  releaseNotes?: { language: string; text: string }[];
  [field: string]: unknown;
}
interface Track {
  track: string;
  releases?: Release[];
}

export interface ReleaseOptions extends OperationOptions {
  /** Percentage of users who get it. Everybody by default. */
  rollout?: number;
  /** Let it take the place of a rollout or draft that is there already. */
  replace?: boolean;
  /** Have Google check everything, then throw it away. */
  validateOnly?: boolean;
  /** Leave it to the user to send the changes for review in the Play Console. */
  holdReview?: boolean;
}

export interface PublishOptions extends ReleaseOptions {
  /** `internal`, `alpha` for closed testing, `beta` for open testing, `production`, or the name of another closed track. */
  track?: string;
  /** What is new, by language such as `en-US`. */
  notes?: Record<string, string>;
  /** Prepare the release for someone to finish in the Play Console. */
  draft?: boolean;
}

export interface PromoteOptions extends ReleaseOptions {
  from: string;
  to: string;
}

interface Credentials {
  client_email: string;
  private_key: string;
}

/** What `credentials` has to contain, without repeating any of it in an error. */
function parseCredentials(text: string, origin: string): Credentials {
  let data: Partial<Credentials & { type: string }>;
  try {
    data = JSON.parse(text);
  } catch {
    data = {};
  }
  if (data.type === 'service_account' && data.client_email && data.private_key) return data as Credentials;
  throw new MacaronError('PLAY_CREDENTIALS_INVALID', `${origin} is not the JSON key of a service account.`, {
    suggestion: 'Create one as described in docs/publishing.md.',
  });
}

function statusOf({
  rollout,
  draft,
}: {
  rollout?: number;
  draft?: boolean;
}): Pick<Release, 'status' | 'userFraction'> {
  if (draft) return { status: 'draft' };
  if (rollout === undefined || rollout === 100) return { status: 'completed' };
  if (rollout > 0 && rollout < 100) return { status: 'inProgress', userFraction: rollout / 100 };
  throw new MacaronError('INVALID_ARGUMENT', 'A rollout is a percentage between 0 and 100.');
}

const percent = (release: Release) => Math.round((release.userFraction ?? 1) * 1000) / 10;
const highestCode = (release: Release) => Math.max(0, ...(release.versionCodes ?? []).map(Number));
const describe = (release: Release) => release.name ?? `version ${highestCode(release)}`;

/**
 * The releases of a track once another is added. The API replaces the whole list, so what is left out of it ends. That
 * must not happen to a rollout or draft that nobody mentioned.
 */
export function addRelease(track: string, current: Release[], added: Release, replace = false): Release[] {
  const inTheWay = (release: Release) =>
    added.status === 'draft'
      ? release.status === 'draft'
      : release.status === 'inProgress' || release.status === 'halted';
  const conflict = current.find(inTheWay);
  if (conflict && !replace) {
    const what =
      conflict.status === 'draft'
        ? `a draft, ${describe(conflict)}`
        : `${describe(conflict)}, ${conflict.status === 'halted' ? 'halted' : 'rolled out'} at ${percent(conflict)}% of users`;
    throw new MacaronError('ROLLOUT_ACTIVE', `The ${track} track has ${what}.`, {
      suggestion: 'Finish that first, or pass --replace to put this in its place.',
      details: { track, release: toRelease(conflict) },
    });
  }
  const kept = current.filter(
    (release) => !inTheWay(release) && !(added.status === 'completed' && release.status === 'completed'),
  );
  return [added, ...kept];
}

/** The releases of a track once its rollout has changed. */
export function changeRollout(
  track: string,
  current: Release[],
  change: { rollout?: number; halt?: boolean },
): Release[] {
  const active = current.find(({ status }) => status === 'inProgress' || status === 'halted');
  if (!active) {
    throw new MacaronError('RELEASE_NOT_FOUND', `The ${track} track has no rollout that could be changed.`, {
      suggestion: 'See what there is with: macaron publish status',
      details: { track },
    });
  }
  if (change.halt === undefined && change.rollout === undefined)
    throw new MacaronError(
      'INVALID_ARGUMENT',
      'Say how many percent of the users get it, or that it is halted.',
    );
  const { userFraction, ...rest } = active;
  if (change.halt)
    return current.map((release) => (release === active ? { ...active, status: 'halted' } : release));
  const next: Release = { ...rest, ...statusOf(change) };
  if (next.userFraction !== undefined && next.userFraction < (userFraction ?? 0)) {
    throw new MacaronError(
      'INVALID_ARGUMENT',
      `It is at ${percent(active)}% already. A rollout can only grow.`,
      {
        suggestion: 'Halt it to stop more users from getting it.',
      },
    );
  }
  // Once everybody has it, the version before is history.
  if (next.status === 'completed') return [next, ...current.filter(({ status }) => status === 'draft')];
  return current.map((release) => (release === active ? next : release));
}

function toRelease(release: Release): PlayRelease {
  const { name, versionCodes = [], status, releaseNotes = [] } = release;
  return {
    name: name ?? null,
    versionCodes: versionCodes.map(Number),
    status: status === 'inProgress' ? 'rolling-out' : status,
    rollout: status === 'draft' ? 0 : percent(release),
    notes: Object.fromEntries(releaseNotes.map(({ language, text }) => [language, text])),
  };
}

/** Google Play, through its Android Publisher API. */
export class Play {
  readonly #host: Host;
  readonly #config: Config;
  readonly #artifacts: Artifacts;
  readonly #signing: Signing;
  readonly #fetch: Fetch;
  #token: { value: string; expiresAt: number } | undefined;

  constructor(host: Host, config: Config, artifacts: Artifacts, signing: Signing, fetcher: Fetch) {
    this.#host = host;
    this.#config = config;
    this.#artifacts = artifacts;
    this.#signing = signing;
    this.#fetch = fetcher;
  }

  /** The key of the service account, from the environment or a file. It is never written anywhere. */
  async #credentials(): Promise<Credentials> {
    const inline = this.#host.env.MACARON_PLAY_CREDENTIALS_JSON;
    if (inline) return parseCredentials(inline, 'MACARON_PLAY_CREDENTIALS_JSON');
    const configured = await this.#config.get('play.credentials');
    if (!configured) {
      throw new MacaronError('PLAY_CREDENTIALS_REQUIRED', 'Google Play needs the key of a service account.', {
        suggestion:
          'Create one as described in docs/publishing.md, then run: macaron config set play.credentials <file>',
      });
    }
    const text = await readFile(configured.value, 'utf8').catch(() => {
      throw new MacaronError(
        'PLAY_CREDENTIALS_INVALID',
        `Could not read ${configured.value}, set by ${configured.origin}.`,
      );
    });
    return parseCredentials(text, configured.value);
  }

  async #accessToken(signal?: AbortSignal): Promise<string> {
    if (this.#token && this.#token.expiresAt > Date.now() + 60_000) return this.#token.value;
    const { client_email, private_key } = await this.#credentials();
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    // The address in the key file is ignored, so that a tampered one cannot send this elsewhere.
    const claims = { iss: client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 };
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`;
    let signature: string;
    try {
      signature = createSign('RSA-SHA256').update(unsigned).sign(private_key, 'base64url');
    } catch {
      throw new MacaronError('PLAY_CREDENTIALS_INVALID', 'The key of the service account is damaged.');
    }
    const response = await this.#send(
      TOKEN_URL,
      {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${unsigned}.${signature}`,
        }),
      },
      signal,
    );
    const answer = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
    };
    if (!response.ok || !answer.access_token) {
      throw new MacaronError(
        'PLAY_CREDENTIALS_INVALID',
        `Google did not accept the service account ${client_email}: ${answer.error_description ?? `HTTP ${response.status}`}`,
      );
    }
    this.#token = { value: answer.access_token, expiresAt: Date.now() + (answer.expires_in ?? 3600) * 1000 };
    return answer.access_token;
  }

  async #send(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
    timeout = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    throwIfAborted(signal);
    const limit = AbortSignal.timeout(timeout);
    try {
      return await this.#fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, limit]) : limit });
    } catch (error) {
      throwIfAborted(signal);
      const reason =
        error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
      throw new MacaronError('PLAY_REQUEST_FAILED', `Could not reach Google Play: ${reason}`, {
        cause: error,
      });
    }
  }

  async #request<T>(
    app: string,
    method: string,
    path: string,
    { body, signal }: { body?: unknown; signal?: AbortSignal } = {},
  ) {
    const response = await this.#send(
      `${API}/androidpublisher/v3/applications/${encodeURIComponent(app)}/${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${await this.#accessToken(signal)}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      signal,
    );
    if (!response.ok) throw await this.#failure(app, response);
    const text = await response.text();
    return (text === '' ? undefined : JSON.parse(text)) as T;
  }

  async #failure(app: string, response: Response): Promise<MacaronError> {
    const { error } = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    const message = error?.message ?? `HTTP ${response.status}`;
    const suggestion = /changesNotSentForReview/.test(message)
      ? 'Pass --hold-review, then send the changes for review in the Play Console.'
      : /in review/i.test(message)
        ? 'Wait for that review, or cancel it in the Play Console.'
        : /signed in debug mode|debuggable/i.test(message)
          ? 'Build a release and sign it with your upload key.'
          : response.status === 404
            ? `Check that ${app} exists in the Play Console, where its first release has to be made by hand.`
            : response.status === 401 || response.status === 403
              ? 'Give the service account permission for this app in the Play Console, under Users and permissions. That can take a day to work.'
              : undefined;
    return new MacaronError('PLAY_REQUEST_FAILED', `Google Play refused: ${message}`, {
      suggestion,
      details: { package: app, status: response.status },
    });
  }

  /**
   * Changes nothing until all of it worked: `work` prepares the changes, Google checks them, and only then do they count.
   * Whatever happens before that leaves no traces.
   */
  async #edit<T>(
    app: string,
    options: ReleaseOptions,
    work: (edit: string) => Promise<T>,
    outcome: 'commit' | 'discard' = options.validateOnly ? 'discard' : 'commit',
  ): Promise<T> {
    const { signal } = options;
    const { id } = await this.#request<{ id: string }>(app, 'POST', 'edits', { signal });
    const edit = `edits/${encodeURIComponent(id)}`;
    /** Or maybe committed. */
    let committed = false;
    try {
      const result = await work(edit);
      if (outcome === 'commit' || options.validateOnly)
        await this.#request(app, 'POST', `${edit}:validate`, { signal });
      if (outcome === 'commit') {
        // By default, Google would cancel a review that is going on, and start over with these changes.
        const query = new URLSearchParams({ changesInReviewBehavior: 'ERROR_IF_IN_REVIEW' });
        if (options.holdReview) query.set('changesNotSentForReview', 'true');
        throwIfAborted(signal);
        // From here on it is too late to cancel, and pretending otherwise would be worse.
        committed = true;
        await this.#request(app, 'POST', `${edit}:commit?${query}`).catch((error) => {
          const status = error instanceof MacaronError ? error.details?.status : undefined;
          committed = typeof status !== 'number' || status >= 500;
          if (!committed) throw error;
          throw new MacaronError(
            'PLAY_REQUEST_FAILED',
            'Google Play did not say whether the changes went through.',
            {
              suggestion: `Look before trying again: macaron publish status ${app}`,
              details: { package: app },
              cause: error,
            },
          );
        });
      }
      return result;
    } finally {
      // An edit left behind expires by itself.
      if (!committed) await this.#request(app, 'DELETE', edit).catch(() => {});
    }
  }

  /** What is on each track. */
  async status(app: string, { signal }: OperationOptions = {}): Promise<PlayTrack[]> {
    const { tracks = [] } = await this.#edit(
      app,
      { signal },
      (edit) => this.#request<{ tracks?: Track[] }>(app, 'GET', `${edit}/tracks`, { signal }),
      'discard',
    );
    return tracks.map(({ track, releases = [] }) => ({ track, releases: releases.map(toRelease) }));
  }

  /** Uploads an App Bundle or APK and releases it. */
  async publish(path: string, options: PublishOptions = {}): Promise<PublishResult> {
    const file = resolve(this.#host.cwd, path);
    const { track = 'internal', notes = {}, signal, onProgress } = options;
    const release = statusOf(options);
    const report = (stage: string, message: string, done: number | null = null) =>
      onProgress?.({ operation: 'publish', stage, message, percent: done });
    report('checking', `Checking ${basename(file)}`);
    const [artifact, signature] = [
      await this.#artifacts.read(file, options),
      await this.#signing.info(file, { signal }),
    ];
    if (!signature.valid) {
      throw new MacaronError(
        'SIGNATURE_INVALID',
        signature.signed
          ? `The signature of ${basename(file)} is not valid.`
          : `${basename(file)} is not signed.`,
        { suggestion: 'Sign it with your upload key: macaron sign <file> --key <name>' },
      );
    }
    if (signature.certificates.some(({ subject }) => /CN=Android Debug\b/.test(subject))) {
      throw new MacaronError('SIGNATURE_INVALID', `${basename(file)} is signed with a debug key.`, {
        suggestion: 'Sign it with your upload key: macaron sign <file> --key <name> --replace-signature',
      });
    }
    const app = artifact.package;
    return this.#edit(app, options, async (edit) => {
      // Before the upload, which can take long.
      const before = await this.#track(app, edit, track, signal);
      const added: Release = {
        ...release,
        releaseNotes: Object.entries(notes).map(([language, text]) => ({ language, text })),
      };
      addRelease(track, before, added, options.replace);
      const { versionCode } = await this.#upload(
        app,
        edit,
        file,
        artifact.format,
        (done) => report('uploading', `Uploading ${basename(file)}`, done),
        signal,
      );
      report(
        'releasing',
        options.validateOnly ? 'Letting Google check the release' : `Releasing to ${track}`,
      );
      added.versionCodes = [String(versionCode)];
      const releases = addRelease(track, before, added, options.replace);
      await this.#update(app, edit, track, releases, signal);
      return { package: app, track, release: toRelease(added), published: !options.validateOnly };
    });
  }

  /** Releases on one track what is on another already. */
  async promote(app: string, { from, to, ...options }: PromoteOptions): Promise<PublishResult> {
    const { signal } = options;
    return this.#edit(app, options, async (edit) => {
      const candidates = (await this.#track(app, edit, from, signal)).filter(
        ({ status }) => status === 'completed' || status === 'inProgress',
      );
      const [newest] = candidates.sort((a, b) => highestCode(b) - highestCode(a));
      if (!newest) {
        throw new MacaronError('RELEASE_NOT_FOUND', `There is no release on the ${from} track of ${app}.`, {
          suggestion: 'See what there is with: macaron publish status',
        });
      }
      const { name, versionCodes, releaseNotes } = newest;
      const added: Release = { name, versionCodes, releaseNotes, ...statusOf(options) };
      const releases = addRelease(to, await this.#track(app, edit, to, signal), added, options.replace);
      await this.#update(app, edit, to, releases, signal);
      return { package: app, track: to, release: toRelease(added), published: !options.validateOnly };
    });
  }

  /** Gives a rollout to more users, or halts it. */
  async rollout(
    app: string,
    {
      track = 'production',
      rollout,
      halt,
      ...options
    }: Omit<ReleaseOptions, 'replace'> & { track?: string; halt?: boolean },
  ): Promise<PublishResult> {
    const { signal } = options;
    return this.#edit(app, options, async (edit) => {
      const releases = changeRollout(track, await this.#track(app, edit, track, signal), { rollout, halt });
      await this.#update(app, edit, track, releases, signal);
      const changed = releases.find(
        ({ status }) => status !== 'draft' && (status !== 'completed' || rollout === 100),
      );
      if (!changed) throw new Error('The rollout is gone.');
      return { package: app, track, release: toRelease(changed), published: !options.validateOnly };
    });
  }

  async #track(app: string, edit: string, track: string, signal?: AbortSignal): Promise<Release[]> {
    // Asking for one track fails if it has never been used, or if there is a typo in its name. The list tells which.
    const { tracks = [] } = await this.#request<{ tracks?: Track[] }>(app, 'GET', `${edit}/tracks`, {
      signal,
    });
    const found = tracks.find((entry) => entry.track === track);
    if (found || ['internal', 'alpha', 'beta', 'production'].includes(track)) return found?.releases ?? [];
    throw new MacaronError('RELEASE_NOT_FOUND', `${app} has no track named "${track}".`, {
      suggestion: `Choose one of: ${tracks.map((entry) => entry.track).join(', ')}`,
    });
  }

  async #update(
    app: string,
    edit: string,
    track: string,
    releases: Release[],
    signal?: AbortSignal,
  ): Promise<void> {
    const body = { track, releases };
    await this.#request(app, 'PUT', `${edit}/tracks/${encodeURIComponent(track)}`, { body, signal });
  }

  /** Uploads in parts, continuing after an interruption. */
  async #upload(
    app: string,
    edit: string,
    file: string,
    format: 'apk' | 'aab',
    onProgress: (percent: number) => void,
    signal?: AbortSignal,
  ): Promise<{ versionCode: number }> {
    const { size } = await stat(file);
    const kind = format === 'aab' ? 'bundles' : 'apks';
    const start = await this.#send(
      `${API}/resumable/upload/androidpublisher/v3/applications/${encodeURIComponent(app)}/${edit}/${kind}?uploadType=resumable`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await this.#accessToken(signal)}`,
          'x-upload-content-type':
            format === 'aab' ? 'application/octet-stream' : 'application/vnd.android.package-archive',
          'x-upload-content-length': String(size),
        },
      },
      signal,
    );
    const session = start.headers.get('location');
    if (!start.ok || !session) throw await this.#failure(app, start);

    const source = await open(file);
    try {
      let offset = 0;
      let failures = 0;
      // After a failure, only Google knows how much arrived.
      let unsure = false;
      for (;;) {
        onProgress(Math.floor((offset / size) * 100));
        const length = unsure ? 0 : Math.min(CHUNK_BYTES, size - offset);
        const { buffer } = await source.read(Buffer.alloc(length), 0, length, offset);
        const range = unsure ? `bytes */${size}` : `bytes ${offset}-${offset + length - 1}/${size}`;
        let response: Response | undefined;
        try {
          response = await this.#send(
            session,
            { method: 'PUT', headers: { 'content-range': range }, body: buffer, redirect: 'manual' },
            signal,
            UPLOAD_TIMEOUT_MS,
          );
        } catch (error) {
          if (signal?.aborted || ++failures >= ATTEMPTS) throw error;
        }
        if (response?.status === 200 || response?.status === 201) {
          onProgress(100);
          return (await response.json()) as { versionCode: number };
        }
        // "Resume Incomplete", with the last byte that arrived.
        if (response?.status === 308) {
          await response.body?.cancel();
          const end = /-(\d+)$/.exec(response.headers.get('range') ?? '')?.[1];
          const next = end === undefined ? 0 : Number(end) + 1;
          if (next > offset) failures = 0;
          offset = next;
          unsure = false;
          continue;
        }
        if (response && (response.status < 500 || ++failures >= ATTEMPTS))
          throw await this.#failure(app, response);
        unsure = true;
        await sleep(500 * 2 ** failures, signal);
      }
    } finally {
      await source.close();
    }
  }
}
