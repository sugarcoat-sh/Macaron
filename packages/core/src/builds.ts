import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { stateDirectory } from './config.ts';
import type { Host } from './host.ts';
import { buildFormatSchema } from './models.ts';
import { readTextIfExists, writeFileAtomic } from './util.ts';

const recordSchema = z.object({
  project: z.string(),
  module: z.string(),
  variant: z.string(),
  buildType: z.string().nullable(),
  format: buildFormatSchema,
  buildDirectory: z.string(),
  applicationId: z.string().nullable(),
  builtAt: z.string(),
  durationMs: z.number(),
});
export type BuildRecord = z.infer<typeof recordSchema>;

/**
 * Remembers where the last build of each variant is, so that it can be used without asking Gradle, which takes seconds. The files
 * themselves stay where Gradle put them: the next build replaces them there, and `clean` deletes them.
 */
export class BuildRecords {
  readonly #directory: string;

  constructor(host: Host) {
    this.#directory = join(stateDirectory(host), 'builds', 'latest');
  }

  /** One file for each, so that builds that run at the same time do not get in each other's way. */
  async save(record: BuildRecord): Promise<void> {
    const { project, module, variant, format } = record;
    const key = createHash('sha256')
      .update(JSON.stringify([project, module, variant, format]))
      .digest('hex');
    await writeFileAtomic(join(this.#directory, `${key.slice(0, 32)}.json`), JSON.stringify(record));
  }

  /** Those of a project, newest first. */
  async list(project: string): Promise<BuildRecord[]> {
    const names = await readdir(this.#directory).catch(() => []);
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => {
          try {
            const text = await readTextIfExists(join(this.#directory, name));
            return recordSchema.safeParse(JSON.parse(text ?? 'null')).data;
          } catch {
            return undefined;
          }
        }),
    );
    return records
      .filter((record) => record !== undefined)
      .filter((record) => record.project === project)
      .sort((a, b) => b.builtAt.localeCompare(a.builtAt));
  }
}
