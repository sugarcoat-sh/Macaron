import { homedir } from 'node:os';

/** The machine Macaron runs on. Injected so discovery logic can be tested for every platform. */
export interface Host {
  platform: NodeJS.Platform;
  arch: string;
  env: NodeJS.ProcessEnv;
  home: string;
  cwd: string;
}

export function currentHost(overrides: Partial<Host> = {}): Host {
  return {
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    home: homedir(),
    cwd: process.cwd(),
    ...overrides,
  };
}

/** The system image ABI that runs with hardware acceleration on this host. */
export function hostAbi(host: Host): 'arm64-v8a' | 'x86_64' {
  return host.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';
}
