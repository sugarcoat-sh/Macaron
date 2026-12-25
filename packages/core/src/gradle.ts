import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { BuildRecords } from './builds.ts';
import { stateDirectory } from './config.ts';
import { MacaronError } from './errors.ts';
import {
  adviseOnBuildFailure,
  parseBuildProblems,
  parseGradleProgress,
  parseTestReport,
  parseWhatWentWrong,
  type TestReport,
} from './gradle-output.ts';
import type { Host } from './host.ts';
import { findOnPath, type Java } from './java.ts';
import type {
  Artifact,
  BuildFormat,
  BuildResult,
  JavaInstallation,
  ProjectInfo,
  ProjectLocation,
  ProjectModule,
  ProjectVariant,
  SavedBuild,
  TestResult,
} from './models.ts';
import type { ProcessRunner } from './process.ts';
import type { OperationOptions } from './progress.ts';
import { projectName } from './project.ts';
import type { AndroidSdk } from './sdk.ts';
import {
  compareVersions,
  isExecutable,
  isFile,
  parseProperties,
  readTextIfExists,
  writeFileAtomic,
} from './util.ts';

const MODEL_TASK = 'macaronModel';
const MODEL_MARKER = 'MACARON-MODEL ';
const LOGS_KEPT = 20;
/**
 * The Android Gradle Plugin uninstalls the app after instrumented tests, along with its data. Android Studio passes this too.
 * Plugins that do not know it ignore it.
 */
const KEEP_INSTALLED = '-Pandroid.injected.androidTest.leaveApksInstalledAfterRun=true';

/**
 * Asks the Android Gradle Plugin for the modules and variants of a project. Passed to Gradle as an init script,
 * so the project itself is never changed. Works with the configuration cache.
 */
export const MODEL_SCRIPT = `// Written by Macaron. Lists the Android modules and variants of a project.
import groovy.json.JsonOutput

if (gradle.parent == null) {
    gradle.rootProject { root ->
        def modules = Collections.synchronizedMap(new LinkedHashMap())
        root.allprojects { project ->
            ['application', 'library', 'dynamic-feature', 'test'].each { type ->
                project.pluginManager.withPlugin("com.android.\${type}") {
                    def module = [path: project.path, directory: project.projectDir.path, type: type, variants: []]
                    modules[project.path] = module
                    def components = project.extensions.getByName('androidComponents')
                    module.pluginVersion = components.pluginVersion.toString()
                    module.buildDirectory = project.layout.buildDirectory.get().asFile.path
                    components.onVariants(components.selector().all()) { variant ->
                        def id = null
                        try { id = variant.applicationId.getOrNull() } catch (Exception ignored) { }
                        module.variants << [
                            name: variant.name,
                            buildType: variant.buildType,
                            flavors: variant.productFlavors.collect { it.second },
                            applicationId: id
                        ]
                    }
                }
            }
        }
        root.tasks.register('${MODEL_TASK}') { task ->
            def text = root.provider { JsonOutput.toJson(modules.values()) }
            task.inputs.property('model', text)
            task.outputs.upToDateWhen { false }
            task.doLast { println '${MODEL_MARKER}' + inputs.properties.model }
        }
    }
}
`;

/** Newest Java each Gradle version runs on, newest first. */
const JAVA_SUPPORT: readonly (readonly [java: number, gradle: string])[] = [
  [25, '9.1'],
  [24, '8.14'],
  [23, '8.10'],
  [22, '8.8'],
  [21, '8.5'],
  [20, '8.3'],
  [19, '7.6'],
  [18, '7.5'],
  [17, '7.3'],
  [16, '7.0'],
];

/** Whether a Gradle version starts on a Java version. */
export function gradleSupportsJava(gradle: string, java: number): boolean {
  const needed = JAVA_SUPPORT.find(([version]) => version <= java);
  return needed === undefined || compareVersions(gradle, needed[1]) >= 0;
}

/** Gradle version from `gradle-wrapper.properties`. */
export function wrapperVersion(properties: string): string | undefined {
  return /gradle-(\d+(?:\.\d+)+)/.exec(parseProperties(properties).get('distributionUrl') ?? '')?.[1];
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export interface VariantSelection {
  /** Gradle path of the module, such as `:app`. Needed when a project has several apps. */
  module?: string;
  /** Exact variant, such as `freeDebug`. */
  variant?: string;
  /** Narrows the choice when no variant is named. */
  buildType?: string;
}

export interface GradleOptions extends OperationOptions {
  /** Passed on to Gradle unchanged. */
  gradleArgs?: readonly string[];
}

export interface BuildOptions extends GradleOptions, VariantSelection {
  format?: BuildFormat;
}

export interface TestOptions extends GradleOptions, VariantSelection {
  /** Run instrumented tests on this device instead of unit tests on this computer. */
  device?: string;
}

interface GradleRun {
  exitCode: number;
  output: string;
  logFile: string;
  durationMs: number;
}

/** An Android project that is built with Gradle. */
export class Project {
  readonly location: ProjectLocation;
  readonly #host: Host;
  readonly #java: Java;
  readonly #sdk: AndroidSdk;
  readonly #runner: ProcessRunner;
  readonly #records: BuildRecords;
  #modules: Promise<ProjectModule[]> | undefined;

  constructor(location: ProjectLocation, host: Host, java: Java, sdk: AndroidSdk, runner: ProcessRunner) {
    this.location = location;
    this.#host = host;
    this.#java = java;
    this.#sdk = sdk;
    this.#runner = runner;
    this.#records = new BuildRecords(host);
  }

  async #wrapperVersion(): Promise<string | undefined> {
    const file = join(this.location.gradleRoot, 'gradle', 'wrapper', 'gradle-wrapper.properties');
    return wrapperVersion((await readTextIfExists(file)) ?? '');
  }

  /** The project's own Gradle, or the one on PATH if it has none. */
  async #command(): Promise<{ file: string; args: string[] }> {
    const { gradleRoot } = this.location;
    const windows = this.#host.platform === 'win32';
    const wrapper = join(gradleRoot, windows ? 'gradlew.bat' : 'gradlew');
    if (await isFile(wrapper)) {
      // Checkouts made on Windows, and ZIP archives, lose the executable bit.
      return windows || (await isExecutable(wrapper))
        ? { file: wrapper, args: [] }
        : { file: 'sh', args: [wrapper] };
    }
    const gradle = await findOnPath(this.#host, 'gradle');
    if (gradle) return { file: gradle, args: [] };
    throw new MacaronError(
      'GRADLE_NOT_FOUND',
      `${gradleRoot} has no Gradle wrapper, and Gradle is not on PATH.`,
      {
        suggestion: 'Projects normally include gradlew. Check that it was not left out of version control.',
        details: { directory: gradleRoot },
      },
    );
  }

  /** The Java in use, unless this project's Gradle cannot run on it and another one fits. */
  async #javaForGradle(): Promise<JavaInstallation> {
    const current = await this.#java.current();
    const gradle = await this.#wrapperVersion();
    const fits = (entry: JavaInstallation) =>
      gradle === undefined || entry.major === null || gradleSupportsJava(gradle, entry.major);
    if (fits(current)) return current;
    const other = (await this.#java.list()).find((entry) => (entry.major ?? 0) >= 11 && fits(entry));
    return other ?? current;
  }

  async #gradle(
    operation: string,
    args: readonly string[],
    options: GradleOptions & { env?: NodeJS.ProcessEnv } = {},
  ): Promise<GradleRun> {
    const { signal, onProgress } = options;
    const command = await this.#command();
    const java = await this.#javaForGradle();
    // Fails early with a clear message, where Gradle would only do so after configuring the project.
    await this.#sdk.path();
    const env = { ...(await this.#sdk.toolEnvironment()), JAVA_HOME: java.home, ...options.env };
    const logFile = await this.#newLogFile(operation);
    const log = createWriteStream(logFile, { mode: 0o600 });
    let output = '';
    let pending = '';
    const collect = (chunk: string) => {
      log.write(chunk);
      output += chunk;
    };
    const started = performance.now();
    const inspecting = operation === 'project.inspect';
    const stage = inspecting ? 'reading' : 'gradle';
    const report = (message: string, percent: number | null = null) =>
      onProgress?.({ operation, stage, message, percent });
    report(inspecting ? 'Reading the project' : 'Starting Gradle');
    try {
      const result = await this.#runner.run(
        command.file,
        [...command.args, '--console=plain', ...args, ...(options.gradleArgs ?? [])],
        {
          cwd: this.location.gradleRoot,
          env,
          signal,
          onOutput: (chunk) => {
            collect(chunk);
            const lines = (pending + chunk).split(/\r?\n/);
            pending = lines.pop() ?? '';
            for (const line of lines) {
              const message = parseGradleProgress(line);
              if (message && !(inspecting && message.startsWith(':'))) report(message);
            }
            // The wrapper prints dots and percentages on one line while it downloads Gradle.
            const percent = /^\.+.*?(\d+)%\.*$/.exec(pending)?.[1];
            if (percent) report('Downloading Gradle', Number(percent));
          },
          onErrorOutput: collect,
        },
      );
      return {
        exitCode: result.exitCode,
        output,
        logFile,
        durationMs: Math.round(performance.now() - started),
      };
    } finally {
      log.end();
      await finished(log).catch(() => {});
    }
  }

  async #newLogFile(operation: string): Promise<string> {
    const directory = join(stateDirectory(this.#host), 'builds');
    await mkdir(directory, { recursive: true });
    const old = (await readdir(directory))
      .filter((name) => name.endsWith('.log'))
      .sort()
      .reverse();
    for (const name of old.slice(LOGS_KEPT - 1)) await rm(join(directory, name), { force: true });
    const time = new Date().toISOString().replace(/[:.]/g, '-');
    return join(directory, `${time}-${projectName(this.location)}-${operation.split('.').at(-1)}.log`);
  }

  #failure(run: GradleRun): MacaronError {
    const problems = parseBuildProblems(run.output);
    const reasons = parseWhatWentWrong(run.output);
    const task = /Execution failed for task '([^']+)'/.exec(run.output)?.[1] ?? null;
    const shown = problems
      .slice(0, 5)
      .map((problem) => `${problem.file}:${problem.line}: ${problem.message}`);
    if (problems.length > shown.length) shown.push(`and ${problems.length - shown.length} more`);
    const summary =
      shown.length > 0
        ? shown.join('\n')
        : reasons.length > 0
          ? reasons.join('\n')
          : run.output.trim().split('\n').slice(-5).join('\n');
    return new MacaronError('BUILD_FAILED', `The build failed${task ? ` in ${task}` : ''}.\n${summary}`, {
      suggestion: adviseOnBuildFailure(run.output) ?? `Full output: ${run.logFile}`,
      details: { exitCode: run.exitCode, task, problems, reasons, logFile: run.logFile },
    });
  }

  /** Android modules and their variants. Takes a few seconds, because Gradle has to load the project. */
  async modules(options: OperationOptions = {}): Promise<ProjectModule[]> {
    this.#modules ??= this.#loadModules(options);
    try {
      return await this.#modules;
    } catch (error) {
      this.#modules = undefined;
      throw error;
    }
  }

  async #loadModules(options: OperationOptions): Promise<ProjectModule[]> {
    const script = join(stateDirectory(this.#host), 'gradle', 'macaron-model.init.gradle');
    // Gradle's configuration cache depends on this file, so only touch it when it has to change.
    if ((await readTextIfExists(script)) !== MODEL_SCRIPT) await writeFileAtomic(script, MODEL_SCRIPT);
    const run = await this.#gradle('project.inspect', ['--init-script', script, `:${MODEL_TASK}`], options);
    if (run.exitCode !== 0) throw this.#failure(run);
    const line = run.output.split(/\r?\n/).find((text) => text.startsWith(MODEL_MARKER));
    const modules = JSON.parse(line?.slice(MODEL_MARKER.length) ?? '[]') as ProjectModule[];
    if (modules.length === 0) {
      throw new MacaronError('PROJECT_NOT_FOUND', `${this.location.gradleRoot} has no Android modules.`, {
        details: { directory: this.location.gradleRoot, logFile: run.logFile },
      });
    }
    return modules.map((module) => ({
      ...module,
      pluginVersion: /\d+(?:\.\d+)+\S*/.exec(module.pluginVersion ?? '')?.[0] ?? null,
    }));
  }

  async info(options: OperationOptions = {}): Promise<ProjectInfo> {
    const [modules, gradleVersion] = await Promise.all([this.modules(options), this.#wrapperVersion()]);
    return { ...this.location, gradleVersion: gradleVersion ?? null, modules };
  }

  async #selectModule(selection: VariantSelection, options: OperationOptions): Promise<ProjectModule> {
    const modules = await this.modules(options);
    const apps = modules.filter((module) => module.type === 'application');
    if (selection.module !== undefined) {
      const path = `:${selection.module.replace(/^:/, '')}`;
      const module = modules.find((entry) => entry.path === path);
      if (module) return module;
      throw new MacaronError('MODULE_NOT_FOUND', `There is no Android module ${path}.`, {
        suggestion: `Available: ${modules.map((entry) => entry.path).join(', ')}.`,
        details: { modules: modules.map((entry) => entry.path) },
      });
    }
    const [only] = apps;
    if (only && apps.length === 1) return only;
    throw apps.length === 0
      ? new MacaronError('MODULE_NOT_FOUND', 'This project has no app module.', {
          suggestion: `Name one of its libraries with --module: ${modules.map((entry) => entry.path).join(', ')}.`,
          details: { modules: modules.map((entry) => entry.path) },
        })
      : new MacaronError('MODULE_AMBIGUOUS', 'This project has several apps.', {
          suggestion: `Choose one with --module: ${apps.map((entry) => entry.path).join(', ')}.`,
          details: { modules: apps.map((entry) => entry.path) },
        });
  }

  /** Finds the variant that is meant, or explains which ones there are to choose from. */
  async select(
    selection: VariantSelection = {},
    options: OperationOptions = {},
  ): Promise<{ module: ProjectModule; variant: ProjectVariant }> {
    const module = await this.#selectModule(selection, options);
    const names = module.variants.map((variant) => variant.name);
    if (selection.variant !== undefined) {
      const wanted = selection.variant.toLowerCase();
      const variant = module.variants.find((entry) => entry.name.toLowerCase() === wanted);
      if (variant) return { module, variant };
      throw new MacaronError('VARIANT_NOT_FOUND', `${module.path} has no variant "${selection.variant}".`, {
        suggestion: `Available: ${names.join(', ')}.`,
        details: { module: module.path, variants: names },
      });
    }
    const buildType = selection.buildType ?? 'debug';
    const matches = module.variants.filter((entry) => entry.buildType === buildType);
    const [only] = matches;
    if (only && matches.length === 1) return { module, variant: only };
    const choices = (matches.length > 0 ? matches : module.variants).map((entry) => entry.name);
    throw new MacaronError(
      matches.length > 0 ? 'VARIANT_AMBIGUOUS' : 'VARIANT_NOT_FOUND',
      matches.length > 0
        ? `${module.path} has several ${buildType} variants.`
        : `${module.path} has no ${buildType} variant.`,
      {
        suggestion: `Choose one with --variant: ${choices.join(', ')}. Or set build.variant in the configuration.`,
        details: { module: module.path, variants: choices },
      },
    );
  }

  async build(options: BuildOptions = {}): Promise<BuildResult> {
    const { module, variant } = await this.select(options, options);
    const format = options.format ?? 'apk';
    if (module.type !== 'application') {
      throw new MacaronError('INVALID_ARGUMENT', `${module.path} is a ${module.type}, not an app.`, {
        details: { module: module.path, type: module.type },
      });
    }
    const verb = format === 'aab' ? 'bundle' : 'assemble';
    const prefix = module.path === ':' ? ':' : `${module.path}:`;
    const run = await this.#gradle('project.build', [`${prefix}${verb}${capitalise(variant.name)}`], options);
    if (run.exitCode !== 0) throw this.#failure(run);
    const found = await findArtifacts(format, module.buildDirectory, variant.name);
    if (found.artifacts.length === 0) {
      throw new MacaronError(
        'ARTIFACT_NOT_FOUND',
        `Gradle finished, but no ${format.toUpperCase()} was found.`,
        {
          suggestion: `Look for it in ${join(module.buildDirectory, 'outputs')}. Full output: ${run.logFile}`,
          details: { module: module.path, variant: variant.name, logFile: run.logFile },
        },
      );
    }
    const build = {
      module: module.path,
      variant: variant.name,
      format,
      applicationId: found.applicationId ?? variant.applicationId,
      builtAt: new Date().toISOString(),
      durationMs: run.durationMs,
    };
    await this.#records.save({
      ...build,
      project: this.location.gradleRoot,
      buildType: variant.buildType,
      buildDirectory: module.buildDirectory,
    });
    return { ...build, artifacts: found.artifacts, logFile: run.logFile };
  }

  /**
   * The last build of each variant and format that Macaron made, newest first, as far as its files are still there. Does not
   * run Gradle, and does not know whether the sources have changed since.
   */
  async builds(selection: VariantSelection & { format?: BuildFormat } = {}): Promise<SavedBuild[]> {
    const { module, variant, buildType, format } = selection;
    const wanted = (await this.#records.list(this.location.gradleRoot)).filter(
      (record) =>
        (module === undefined || record.module === `:${module.replace(/^:/, '')}`) &&
        (variant === undefined || record.variant.toLowerCase() === variant.toLowerCase()) &&
        (buildType === undefined || record.buildType === buildType) &&
        (format === undefined || record.format === format),
    );
    const builds = await Promise.all(
      wanted.map(async (record): Promise<SavedBuild> => {
        const found = await findArtifacts(record.format, record.buildDirectory, record.variant);
        const { builtAt, durationMs } = record;
        return {
          module: record.module,
          variant: record.variant,
          format: record.format,
          applicationId: found.applicationId ?? record.applicationId,
          artifacts: found.artifacts,
          ...{ builtAt, durationMs },
        };
      }),
    );
    return builds.filter(({ artifacts }) => artifacts.length > 0);
  }

  /** The newest of these APKs. */
  async lastBuild(selection: VariantSelection = {}): Promise<SavedBuild> {
    const [last] = await this.builds({ ...selection, format: 'apk' });
    if (last) return last;
    const what = selection.variant ?? selection.buildType;
    throw new MacaronError('ARTIFACT_NOT_FOUND', `There is no earlier build${what ? ` of ${what}` : ''}.`, {
      suggestion: 'Build it first with "macaron build". Building it with other tools does not count.',
      details: { project: this.location.gradleRoot },
    });
  }

  /** Runs unit tests on this computer or, with `device`, instrumented tests on that device. */
  async test(options: TestOptions = {}): Promise<TestResult> {
    const { module, variant } = await this.select(options, options);
    const name = capitalise(variant.name);
    const task = options.device === undefined ? `test${name}UnitTest` : `connected${name}AndroidTest`;
    const started = Date.now();
    const prefix = module.path === ':' ? ':' : `${module.path}:`;
    const run = await this.#gradle('project.test', ['--continue', `${prefix}${task}`], {
      ...options,
      gradleArgs:
        options.device === undefined ? options.gradleArgs : [KEEP_INSTALLED, ...(options.gradleArgs ?? [])],
      // The Android Gradle Plugin runs tests on every connected device unless told otherwise.
      env: options.device === undefined ? {} : { ANDROID_SERIAL: options.device },
    });
    const directory =
      options.device === undefined
        ? join(module.buildDirectory, 'test-results', task)
        : join(module.buildDirectory, 'outputs', 'androidTest-results', 'connected');
    const report = await readTestReports(directory, options.device === undefined ? 0 : started);
    const result: TestResult = {
      module: module.path,
      variant: variant.name,
      device: options.device ?? null,
      total: report.total,
      passed: report.total - report.failed - report.skipped,
      failed: report.failed,
      skipped: report.skipped,
      durationMs: run.durationMs,
      logFile: run.logFile,
    };
    if (run.exitCode === 0) return result;
    // Without failed tests, it is the build that failed.
    if (report.failed === 0) throw this.#failure(run);
    const shown = report.failures
      .slice(0, 5)
      .map((failure) => `${failure.className}.${failure.name}: ${failure.message.split('\n')[0]}`);
    if (report.failures.length > shown.length)
      shown.push(`and ${report.failures.length - shown.length} more`);
    throw new MacaronError(
      'TESTS_FAILED',
      `${report.failed} of ${report.total} ${report.total === 1 ? 'test' : 'tests'} failed.\n${shown.join('\n')}`,
      {
        suggestion: `Full output: ${run.logFile}`,
        details: { ...result, failures: report.failures },
      },
    );
  }

  /** Deletes everything Gradle built. */
  async clean(options: GradleOptions = {}): Promise<{ durationMs: number; logFile: string }> {
    const run = await this.#gradle('project.clean', ['clean'], options);
    if (run.exitCode !== 0) throw this.#failure(run);
    return { durationMs: run.durationMs, logFile: run.logFile };
  }
}

async function filesBelow(directory: string, pattern: RegExp): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

interface OutputMetadata {
  applicationId?: string;
  variantName?: string;
  elements?: {
    outputFile?: string;
    versionCode?: number;
    versionName?: string;
    filters?: { filterType?: string; value?: string }[];
  }[];
}

type Found = { artifacts: Artifact[]; applicationId: string | null };

/** The plugin describes the APKs of each variant in a file next to them, whatever their names are. */
async function findApks(buildDirectory: string, variant: string): Promise<Found> {
  const root = join(buildDirectory, 'outputs', 'apk');
  for (const file of await filesBelow(root, /^output-metadata\.json$/)) {
    const metadata = JSON.parse((await readTextIfExists(file)) ?? '{}') as OutputMetadata;
    if (metadata.variantName !== variant) continue;
    const artifacts: Artifact[] = [];
    for (const element of metadata.elements ?? []) {
      const path = join(file, '..', element.outputFile ?? '');
      const size = (await stat(path).catch(() => undefined))?.size;
      if (size === undefined || !element.outputFile) continue;
      artifacts.push({
        path,
        format: 'apk',
        abi: element.filters?.find((filter) => filter.filterType === 'ABI')?.value ?? null,
        versionName: element.versionName || null,
        versionCode: element.versionCode ?? null,
        bytes: size,
      });
    }
    return { artifacts, applicationId: metadata.applicationId ?? null };
  }
  return { artifacts: [], applicationId: null };
}

async function findBundles(buildDirectory: string, variant: string): Promise<Found> {
  const root = join(buildDirectory, 'outputs', 'bundle', variant);
  const files = await filesBelow(root, /\.aab$/);
  const artifacts = await Promise.all(
    files.map(
      async (path): Promise<Artifact> => ({
        path,
        format: 'aab',
        abi: null,
        versionName: null,
        versionCode: null,
        bytes: (await stat(path)).size,
      }),
    ),
  );
  return { artifacts, applicationId: null };
}

const findArtifacts = (format: BuildFormat, buildDirectory: string, variant: string): Promise<Found> =>
  (format === 'aab' ? findBundles : findApks)(buildDirectory, variant);

/** Adds up all reports in a directory that were written since a time. */
async function readTestReports(directory: string, since: number): Promise<TestReport> {
  const sum: TestReport = { total: 0, failed: 0, skipped: 0, failures: [] };
  for (const file of await filesBelow(directory, /^TEST-.*\.xml$/)) {
    if ((await stat(file)).mtimeMs < since) continue;
    const report = parseTestReport((await readTextIfExists(file)) ?? '');
    sum.total += report.total;
    sum.failed += report.failed;
    sum.skipped += report.skipped;
    sum.failures.push(...report.failures);
  }
  return sum;
}

/** The APK that fits a device best: the first of its architectures there is one for, else one for all. */
export function chooseArtifact(
  artifacts: readonly Artifact[],
  abis: readonly string[],
): Artifact | undefined {
  for (const abi of abis) {
    const match = artifacts.find((artifact) => artifact.abi === abi);
    if (match) return match;
  }
  return artifacts.find((artifact) => artifact.abi === null);
}
