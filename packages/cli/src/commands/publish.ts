import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  MacaronError,
  type PlayRelease,
  playTrackSchema,
  publishResultSchema,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import type { Terminal } from '../terminal.ts';

const PLAY_ERRORS = ['PLAY_CREDENTIALS_REQUIRED', 'PLAY_CREDENTIALS_INVALID', 'PLAY_REQUEST_FAILED'] as const;
const CHANGE_ERRORS = [...PLAY_ERRORS, 'CONFIRMATION_REQUIRED', 'RELEASE_NOT_FOUND'] as const;

const TRACKS: Record<string, string> = {
  internal: 'internal testers',
  alpha: 'closed testers',
  beta: 'everyone in open testing',
  production: 'all users',
};
const TRACK_HELP =
  'internal, alpha (closed testing), beta (open testing), production, or the name of another closed track.';

const packageField = z
  .string()
  .min(1)
  .describe('Application id of the app.')
  .meta({ placeholder: 'package' });
const rolloutField = z
  .number()
  .gt(0)
  .max(100)
  .optional()
  .describe('Percentage of users who get it. Default: everybody.')
  .meta({ placeholder: 'percent' });
const sharedFields = {
  replace: z
    .boolean()
    .default(false)
    .describe('Take the place of a rollout or draft that is on the track already.'),
  validateOnly: z.boolean().default(false).describe('Have Google check everything, but release nothing.'),
  holdReview: z
    .boolean()
    .default(false)
    .describe('Do not send the changes for review. That is then up to you, in the Play Console.'),
};

const audience = (track: string, rollout?: number) =>
  `${rollout !== undefined && rollout < 100 ? `${rollout}% of ` : ''}${TRACKS[track] ?? `the testers of ${track}`}`;

const effects = (
  { replace, validateOnly }: { replace?: boolean; validateOnly: boolean },
  { track, rollout, draft }: { track: string; rollout?: number; draft?: boolean },
) =>
  validateOnly
    ? ['Has Google check it, and releases nothing']
    : [
        draft
          ? 'Leaves a draft in the Play Console, which nobody gets yet'
          : `Goes to ${audience(track, rollout)}, once Google has reviewed it if it needs to`,
        ...(draft ? [] : ['Cannot be taken back: users keep a version they have']),
        ...(replace ? [`Ends a rollout or draft that is on ${track} now`] : []),
      ];

/** `en-US.txt` holds what is new in American English. */
async function readNotes(directory: string): Promise<Record<string, string>> {
  const names = await readdir(directory).catch(() => {
    throw new MacaronError('FILE_NOT_FOUND', `${directory} is not a directory.`, {
      details: { path: directory },
    });
  });
  const files = names.filter((name) => /^[a-z]{2,3}(-[A-Za-z\d]+)*\.txt$/.test(name));
  if (files.length === 0) {
    throw new MacaronError('INVALID_ARGUMENT', `${directory} has no release notes.`, {
      suggestion: 'Name the files after their language, such as en-US.txt.',
    });
  }
  const notes = files.map(async (name) => [
    name.slice(0, -'.txt'.length),
    (await readFile(join(directory, name), 'utf8')).trim(),
  ]);
  return Object.fromEntries(await Promise.all(notes));
}

const NOTES_LIMIT = 500;

function checkNotes(notes: Record<string, string>): Record<string, string> {
  const [language] = Object.entries(notes).find(([, text]) => [...text].length > NOTES_LIMIT) ?? [];
  if (language === undefined) return notes;
  throw new MacaronError(
    'INVALID_ARGUMENT',
    `The ${language} notes are longer than ${NOTES_LIMIT} characters.`,
  );
}

function releaseText(terminal: Terminal, { name, versionCodes, status, rollout }: PlayRelease): string {
  const state = {
    draft: terminal.style('dim', 'draft'),
    halted: terminal.style('yellow', `halted at ${rollout}%`),
    'rolling-out': terminal.style('yellow', `rolled out to ${rollout}%`),
    completed: terminal.style('green', 'released'),
  }[status];
  const versions = versionCodes.join(', ');
  return `${name === null ? `version ${versions}` : `${name} (${versions})`}, ${state}`;
}

const renderResult = (
  { terminal }: { terminal: Terminal },
  { package: app, track, release, published }: z.output<typeof publishResultSchema>,
) =>
  terminal.success(
    published
      ? `${app} on ${track}: ${releaseText(terminal, release)}`
      : `Google found nothing wrong with releasing ${release.versionCodes.join(', ')} on ${track}. Nothing was released.`,
  );

export const publish = defineCommand({
  path: ['publish'],
  summary: 'Release an app on Google Play.',
  description:
    'Uploads a signed App Bundle and releases it, to internal testers unless another track is named. Either all of it happens or nothing. ' +
    'It fails rather than ending a rollout, a draft or a review that is going on. ' +
    'Needs a service account, as described in docs/publishing.md. The first release of an app has to be made in the Play Console.',
  input: z.object({
    file: z
      .string()
      .min(1)
      .describe('A signed .aab file, or an .apk for older apps.')
      .meta({ placeholder: 'file' }),
    track: z.string().min(1).default('internal').describe(TRACK_HELP).meta({ placeholder: 'track' }),
    rollout: rolloutField,
    notes: z
      .string()
      .optional()
      .describe('What is new, in the language of --language.')
      .meta({ placeholder: 'text' }),
    language: z.string().default('en-US').describe('Language of --notes.').meta({ placeholder: 'code' }),
    notesDir: z
      .string()
      .optional()
      .describe('Directory with what is new in several languages, in files such as en-US.txt.')
      .meta({ placeholder: 'directory' }),
    draft: z
      .boolean()
      .default(false)
      .describe('Only prepare the release, to be finished in the Play Console.'),
    ...sharedFields,
  }),
  positionals: ['file'],
  output: publishResultSchema,
  destructive: true,
  errors: [
    ...CHANGE_ERRORS,
    'FILE_NOT_FOUND',
    'UNSUPPORTED_ARTIFACT',
    'SIGNATURE_INVALID',
    'ROLLOUT_ACTIVE',
    'SDK_NOT_FOUND',
    'JAVA_NOT_FOUND',
    'TOOL_NOT_FOUND',
    'DOWNLOAD_FAILED',
  ],
  examples: [
    {
      command: 'macaron publish app-release-signed.aab --notes "Faster start"',
      description: 'Release to internal testers',
    },
    {
      command: 'macaron publish app-release-signed.aab --validate-only --yes',
      description: 'Check a release in CI',
    },
    {
      command: 'macaron publish app-release-signed.aab --track production --rollout 10 --notes-dir notes',
      description: 'Release to 10% of all users',
    },
  ],
  suggest: {
    track: async () => Object.entries(TRACKS).map(([value, hint]) => ({ value, hint })),
  },
  plan: async ({ macaron, signal, onProgress }, { file, ...input }) => {
    const {
      package: app,
      versionName,
      versionCode,
    } = await macaron.artifacts.read(file, { signal, onProgress });
    return {
      summary: `${input.validateOnly ? 'Check' : 'Release'} ${app} ${versionName ?? ''} (${versionCode}) on ${input.track}.`,
      effects: [`Uploads ${basename(file)} to Google Play`, ...effects(input, input)],
    };
  },
  run: async ({ macaron, signal, onProgress }, { file, notes, language, notesDir, ...options }) => {
    if (options.draft && options.rollout !== undefined)
      throw new MacaronError(
        'INVALID_ARGUMENT',
        'A draft has no rollout yet. Choose it when finishing the draft.',
      );
    const texts = {
      ...(notesDir === undefined ? {} : await readNotes(notesDir)),
      ...(notes === undefined ? {} : { [language]: notes }),
    };
    return macaron.play.publish(file, { ...options, notes: checkNotes(texts), signal, onProgress });
  },
  render: renderResult,
});

export const publishStatus = defineCommand({
  path: ['publish', 'status'],
  summary: 'Show what is released on Google Play.',
  input: z.object({ package: packageField }),
  positionals: ['package'],
  output: z.object({ tracks: z.array(playTrackSchema) }),
  errors: PLAY_ERRORS,
  examples: [
    { command: 'macaron publish status com.example.app', description: 'List tracks and their releases' },
  ],
  run: async ({ macaron, signal }, { package: app }) => ({
    tracks: await macaron.play.status(app, { signal }),
  }),
  render: ({ terminal }, { tracks }) => {
    const used = tracks.filter(({ releases }) => releases.length > 0);
    if (used.length === 0) return terminal.line('Nothing has been released yet.');
    for (const { track, releases } of used) {
      terminal.line(terminal.style('bold', track));
      for (const release of releases) terminal.line(`  ${releaseText(terminal, release)}`);
    }
  },
});

export const publishPromote = defineCommand({
  path: ['publish', 'promote'],
  summary: 'Release on one track what is on another.',
  description: 'Takes the newest release of the first track, with its notes. Both tracks have to be named.',
  input: z.object({
    package: packageField,
    from: z.string().min(1).describe('Track to take the release from.').meta({ placeholder: 'track' }),
    to: z.string().min(1).describe(`Track to release it on: ${TRACK_HELP}`).meta({ placeholder: 'track' }),
    rollout: rolloutField,
    ...sharedFields,
  }),
  positionals: ['package'],
  output: publishResultSchema,
  destructive: true,
  errors: [...CHANGE_ERRORS, 'ROLLOUT_ACTIVE'],
  examples: [
    {
      command: 'macaron publish promote com.example.app --from internal --to production --rollout 10',
      description: 'Release what was tested to 10% of all users',
    },
  ],
  plan: async (_, { package: app, from, to, ...input }) => ({
    summary: `${input.validateOnly ? 'Check releasing' : 'Release'} on ${to} the newest version of ${app} from ${from}.`,
    effects: effects(input, { track: to, rollout: input.rollout }),
  }),
  run: async ({ macaron, signal, onProgress }, { package: app, ...options }) =>
    macaron.play.promote(app, { ...options, signal, onProgress }),
  render: renderResult,
});

export const publishRollout = defineCommand({
  path: ['publish', 'rollout'],
  summary: 'Give a staged release to more users, or halt it.',
  description: 'A percentage continues a rollout that was halted. With 100, everybody gets it.',
  input: z.object({
    package: packageField,
    percent: z.number().gt(0).max(100).optional().describe('Percentage of users who get it from now on.'),
    halt: z.boolean().default(false).describe('Stop giving it to more users. Those who have it keep it.'),
    track: z.string().min(1).default('production').describe(TRACK_HELP).meta({ placeholder: 'track' }),
    validateOnly: sharedFields.validateOnly,
    holdReview: sharedFields.holdReview,
  }),
  positionals: ['package', 'percent'],
  output: publishResultSchema,
  destructive: true,
  errors: [...CHANGE_ERRORS, 'MISSING_ARGUMENT', 'INVALID_ARGUMENT'],
  examples: [
    { command: 'macaron publish rollout com.example.app 50', description: 'Continue to half of all users' },
    {
      command: 'macaron publish rollout com.example.app --halt',
      description: 'Stop a release that has a problem',
    },
  ],
  plan: async (_, { package: app, percent, halt, track, validateOnly }) => ({
    summary: `${halt ? 'Halt the rollout' : `Roll out to ${percent}%`} of ${app} on ${track}.`,
    effects: halt ? ['Users who have it keep it'] : effects({ validateOnly }, { track, rollout: percent }),
  }),
  run: async ({ macaron, signal, onProgress }, { package: app, percent, halt, ...options }) => {
    if (halt === (percent !== undefined)) {
      throw new MacaronError(
        halt ? 'INVALID_ARGUMENT' : 'MISSING_ARGUMENT',
        halt ? 'Pass either a percentage or --halt.' : 'Missing <percent>.',
        { suggestion: 'Example: macaron publish rollout com.example.app 50' },
      );
    }
    return macaron.play.rollout(app, {
      ...options,
      rollout: percent,
      halt: halt || undefined,
      signal,
      onProgress,
    });
  },
  render: renderResult,
});
