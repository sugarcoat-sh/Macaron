import { Adb } from './adb.ts';
import { Artifacts } from './artifacts.ts';
import { Bundletool } from './bundletool.ts';
import { Config, type ConfigOverrides } from './config.ts';
import { Credentials } from './credentials.ts';
import type { DeviceContext } from './device.ts';
import { Devices } from './devices.ts';
import { diagnose } from './doctor.ts';
import type { Fetch } from './download.ts';
import { Emulators } from './emulators.ts';
import { Project } from './gradle.ts';
import { currentHost, type Host } from './host.ts';
import { Java } from './java.ts';
import { Keys } from './keys.ts';
import type { DoctorReport, SetupStep } from './models.ts';
import { Play } from './play.ts';
import { NodeProcessRunner, type ProcessRunner } from './process.ts';
import { findProject } from './project.ts';
import { type RunOptions, type RunOutcome, runProject } from './run.ts';
import { Scrcpy } from './scrcpy.ts';
import { AndroidSdk } from './sdk.ts';
import { planSetup, type SetupDependencies, type SetupOptions, setup } from './setup.ts';
import { Signing } from './signing.ts';
import { Updates } from './updates.ts';

export interface MacaronOptions {
  /** Android SDK directory. Takes precedence over the environment and configuration files. */
  sdkPath?: string;
  /** JDK directory used to run Android tools. */
  javaHome?: string;
  /** Default device: an alias, serial or emulator name. */
  device?: string;
  /** Directory from which project configuration is looked up. Defaults to the working directory. */
  cwd?: string;
  /** Overrides details of the host. Meant for tests. */
  host?: Partial<Host>;
  /** Replaces how subprocesses are started. Meant for tests. */
  runner?: ProcessRunner;
  /** Replaces how files are downloaded. Meant for tests. */
  fetch?: Fetch;
}

/** Entry point of the API. Creating one is cheap: nothing is looked up until it is needed. */
export class Macaron {
  readonly config: Config;
  readonly java: Java;
  readonly sdk: AndroidSdk;
  readonly devices: Devices;
  readonly emulators: Emulators;
  readonly keys: Keys;
  readonly signing: Signing;
  readonly artifacts: Artifacts;
  readonly play: Play;
  /** Newer versions of the command line tool. */
  readonly updates: Updates;
  readonly #host: Host;
  readonly #runner: ProcessRunner;

  constructor(options: MacaronOptions = {}) {
    const host = currentHost({ ...options.host, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) });
    const overrides: ConfigOverrides = {
      'sdk.path': options.sdkPath,
      'java.home': options.javaHome,
      device: options.device,
    };
    const runner = options.runner ?? new NodeProcessRunner();
    const fetcher: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#host = host;
    this.#runner = runner;
    this.config = new Config(host, overrides);
    this.java = new Java(host, this.config, runner, fetcher);
    this.sdk = new AndroidSdk(host, this.config, this.java, runner, fetcher);
    const adb = new Adb(this.sdk, runner);
    const bundletool = new Bundletool(host, this.java, this.sdk, runner, fetcher);
    const context: DeviceContext = {
      adb,
      sdk: this.sdk,
      host,
      bundletool,
      scrcpy: new Scrcpy(host, this.sdk, runner),
    };
    this.devices = new Devices(context, this.config);
    this.emulators = new Emulators(host, this.config, this.sdk, adb, this.devices, runner);
    this.keys = new Keys(host, this.config, this.java, runner, new Credentials(host, runner));
    this.signing = new Signing(host, this.java, this.sdk, runner, this.keys);
    this.artifacts = new Artifacts(host, this.sdk, bundletool);
    this.play = new Play(host, this.config, this.artifacts, this.signing, fetcher);
    this.updates = new Updates(host, this.config, runner, fetcher);
  }

  /**
   * The Android project in a directory. Without one, it is looked for as described for `project.directory` in
   * the configuration: around the working directory, then below it.
   */
  async project(directory?: string): Promise<Project> {
    const location = await findProject(this.#host, this.config, directory);
    return new Project(location, this.#host, this.java, this.sdk, this.#runner);
  }

  /** Builds an app, installs it and launches it, starting an emulator first if there is no device. */
  async run(options: RunOptions & { project?: Project | string } = {}): Promise<RunOutcome> {
    const { project } = options;
    return runProject(
      project instanceof Project ? project : await this.project(project),
      {
        devices: this.devices,
        emulators: this.emulators,
        defaultEmulator: async () => (await this.config.get('emulator.default'))?.value,
      },
      options,
    );
  }

  /** Installs what is missing for Android development, leaving alone what is there. */
  async setup(options: SetupOptions = {}): Promise<{ sdkPath: string; steps: SetupStep[] }> {
    return setup(this.#setupDependencies, options);
  }

  /** What `setup` would install. */
  async planSetup(options: SetupOptions = {}): Promise<{ sdkPath: string; steps: SetupStep[] }> {
    return planSetup(this.#setupDependencies, options);
  }

  get #setupDependencies(): SetupDependencies {
    return { host: this.#host, config: this.config, java: this.java, sdk: this.sdk };
  }

  /** Checks the development environment and suggests how to fix what is wrong. */
  async doctor(options: { signal?: AbortSignal } = {}): Promise<DoctorReport> {
    return diagnose(
      {
        host: this.#host,
        config: this.config,
        sdk: this.sdk,
        java: this.java,
        devices: this.devices,
        emulators: this.emulators,
      },
      options,
    );
  }
}
