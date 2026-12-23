import { fileEntrySchema, fileTransferSchema } from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { defineCommand } from '../define.ts';
import { DEVICE_ERRORS, dateText, sizeText } from './shared.ts';

const FILE_ERRORS = [
  ...DEVICE_ERRORS,
  'INVALID_ARGUMENT',
  'FILE_NOT_FOUND',
  'FILE_EXISTS',
  'PERMISSION_DENIED',
] as const;

const remotePath = z
  .string()
  .min(1)
  .describe('Absolute path on the device, such as /sdcard/Download.')
  .meta({ placeholder: 'device-path' });

const countText = (files: number, bytes: number) =>
  `${files === 1 ? '1 file' : `${files} files`}, ${sizeText(bytes)}`;

export const fileList = defineCommand({
  path: ['file', 'list'],
  summary: 'List a directory on the device.',
  description: 'Works without root, so the private directories of apps cannot be read.',
  input: z.object({ path: remotePath.default('/sdcard') }),
  positionals: ['path'],
  output: z.object({ path: z.string(), entries: z.array(fileEntrySchema) }),
  usesDevice: true,
  errors: FILE_ERRORS,
  examples: [
    { command: 'macaron file list', description: 'List shared storage' },
    { command: 'macaron file list /sdcard/Download --json', description: 'List downloads for a script' },
  ],
  run: async (context, { path }) => ({
    path,
    entries: await (await context.device()).files.list(path, { signal: context.signal }),
  }),
  render: ({ terminal }, { entries }) => {
    if (entries.length === 0) terminal.line('The directory is empty.');
    else {
      terminal.table(
        ['NAME', 'SIZE', 'MODIFIED', 'MODE', 'OWNER'],
        entries.map((entry) => [
          entry.type === 'directory'
            ? terminal.style('blue', `${entry.name}/`)
            : entry.target === null
              ? entry.name
              : `${entry.name} → ${entry.target}`,
          entry.type === 'file' ? sizeText(entry.size) : '',
          dateText(entry.modifiedAt),
          entry.mode,
          entry.owner,
        ]),
      );
    }
  },
});

export const fileInfo = defineCommand({
  path: ['file', 'info'],
  summary: 'Show size, times and permissions of a file on the device.',
  input: z.object({ path: remotePath }),
  positionals: ['path'],
  output: z.object({ file: fileEntrySchema }),
  usesDevice: true,
  errors: FILE_ERRORS,
  examples: [{ command: 'macaron file info /sdcard/Download/report.pdf', description: 'Describe a file' }],
  run: async (context, { path }) => ({
    file: await (await context.device()).files.info(path, { signal: context.signal }),
  }),
  render: ({ terminal }, { file }) =>
    terminal.fields([
      ['path', file.path],
      ['type', file.type],
      ['size', sizeText(file.size)],
      ['modified', dateText(file.modifiedAt)],
      ['mode', file.mode],
      ['owner', `${file.owner}:${file.group}`],
      ['points to', file.target],
    ]),
});

export const filePush = defineCommand({
  path: ['file', 'push'],
  summary: 'Copy a file or directory to the device.',
  description:
    'As with cp, it goes inside the target if that is an existing directory. A file on the device is replaced only once the new one has arrived completely.',
  input: z.object({
    source: z
      .string()
      .min(1)
      .describe('File or directory on this computer.')
      .meta({ placeholder: 'local-path' }),
    target: remotePath.default('/sdcard/Download/'),
  }),
  positionals: ['source', 'target'],
  output: z.object({ transfer: fileTransferSchema }),
  usesDevice: true,
  errors: [...FILE_ERRORS, 'FILE_WRITE_FAILED', 'FILE_TRANSFER_FAILED'],
  examples: [
    { command: 'macaron file push photo.jpg', description: 'Copy to the Download directory' },
    { command: 'macaron file push ./fixtures /sdcard/Documents/', description: 'Copy a directory' },
  ],
  plan: async (context, { source, target }) => ({
    summary: `Copy ${source} to ${target} on ${(await context.device()).name}.`,
    effects: ['Replaces files of the same name'],
  }),
  run: async (context, { source, target }) => ({
    transfer: await (await context.device()).files.push(source, target, {
      signal: context.signal,
      onProgress: context.onProgress,
    }),
  }),
  render: ({ terminal }, { transfer }) =>
    terminal.success(`Copied to ${transfer.target} (${countText(transfer.files, transfer.bytes)})`),
});

export const filePull = defineCommand({
  path: ['file', 'pull'],
  summary: 'Copy a file or directory from the device.',
  description: 'As with cp, it goes inside the target if that is an existing directory.',
  input: z.object({
    source: remotePath,
    target: z
      .string()
      .min(1)
      .default('.')
      .describe('File or directory on this computer.')
      .meta({ placeholder: 'local-path' }),
  }),
  positionals: ['source', 'target'],
  output: z.object({ transfer: fileTransferSchema }),
  usesDevice: true,
  errors: [...FILE_ERRORS, 'FILE_TRANSFER_FAILED'],
  examples: [
    { command: 'macaron file pull /sdcard/Download/report.pdf', description: 'Copy to this directory' },
    { command: 'macaron file pull /sdcard/DCIM ./photos', description: 'Copy a directory' },
  ],
  plan: async (_, { source, target }) => ({
    summary: `Copy ${source} from the device to ${target}.`,
    effects: ['Replaces files of the same name'],
  }),
  run: async (context, { source, target }) => ({
    transfer: await (await context.device()).files.pull(source, target, {
      signal: context.signal,
      onProgress: context.onProgress,
    }),
  }),
  render: ({ terminal }, { transfer }) =>
    terminal.success(`Copied to ${transfer.target} (${countText(transfer.files, transfer.bytes)})`),
});

export const fileDelete = defineCommand({
  path: ['file', 'delete'],
  summary: 'Delete a file or directory on the device.',
  input: z.object({
    path: remotePath,
    recursive: z.boolean().default(false).describe('Delete a directory with everything in it.'),
  }),
  positionals: ['path'],
  output: z.object({ file: fileEntrySchema }),
  usesDevice: true,
  destructive: true,
  errors: [...FILE_ERRORS, 'CONFIRMATION_REQUIRED'],
  examples: [
    { command: 'macaron file delete /sdcard/Download/old.apk', description: 'Delete one file' },
    { command: 'macaron file delete /sdcard/Test --recursive --yes', description: 'Delete a directory' },
  ],
  plan: async (context, { path, recursive }) => {
    const device = await context.device();
    const file = await device.files.info(path, { signal: context.signal });
    return {
      summary: `Delete ${file.path} on ${device.name}.`,
      effects: recursive && file.type === 'directory' ? ['Deletes everything in it'] : [],
    };
  },
  run: async (context, { path, recursive }) => ({
    file: await (await context.device()).files.delete(path, { recursive, signal: context.signal }),
  }),
  render: ({ terminal }, { file }) => terminal.success(`Deleted ${file.path}`),
});

export const fileMkdir = defineCommand({
  path: ['file', 'mkdir'],
  summary: 'Create a directory on the device.',
  description: 'Creates missing parents too. A directory that exists is left as it is.',
  input: z.object({ path: remotePath }),
  positionals: ['path'],
  output: z.object({ path: z.string() }),
  usesDevice: true,
  errors: FILE_ERRORS,
  examples: [{ command: 'macaron file mkdir /sdcard/Test/input', description: 'Prepare a directory' }],
  plan: async (context, { path }) => ({
    summary: `Create ${path} on ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, input) => {
    const [path = input.path] = await (await context.device()).files.mkdir(input.path, {
      signal: context.signal,
    });
    return { path };
  },
  render: ({ terminal }, { path }) => terminal.success(`Created ${path}`),
});

export const fileMove = defineCommand({
  path: ['file', 'move'],
  summary: 'Move or rename a file on the device.',
  description: 'As with mv, it goes inside the target if that is an existing directory.',
  input: z.object({
    source: remotePath,
    target: remotePath,
    overwrite: z.boolean().default(false).describe('Replace an existing file.'),
  }),
  positionals: ['source', 'target'],
  output: z.object({ source: z.string(), target: z.string() }),
  usesDevice: true,
  errors: FILE_ERRORS,
  examples: [
    {
      command: 'macaron file move /sdcard/Download/a.txt /sdcard/Documents/',
      description: 'Move into a directory',
    },
  ],
  plan: async (context, { source, target }) => ({
    summary: `Move ${source} to ${target} on ${(await context.device()).name}.`,
    effects: [],
  }),
  run: async (context, { source, target, overwrite }) =>
    (await context.device()).files.move(source, target, { overwrite, signal: context.signal }),
  render: ({ terminal }, { target }) => terminal.success(`Moved to ${target}`),
});
