import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import type { ProcessRunner, RunResult } from './process.ts';

const SERVICE = 'macaron';
/** Long enough to unlock the store in a dialog, short enough for a store that nobody can unlock. */
const TIMEOUT_MS = 60_000;

/**
 * Uses the PasswordVault of Windows, whose entries show up in the Credential Manager. The script is the same every
 * time. Account and secret arrive as JSON on stdin.
 */
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
[void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType = WindowsRuntime]
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$vault = New-Object Windows.Security.Credentials.PasswordVault
$found = $vault.RetrieveAll() | Where-Object { $_.Resource -eq '${SERVICE}' -and $_.UserName -eq $request.account }
switch ($request.action) {
  'get' { if (-not $found) { exit 44 }; $found.RetrievePassword(); [Console]::Out.Write($found.Password) }
  'delete' { if (-not $found) { exit 44 }; $vault.Remove($found) }
  'set' {
    if ($found) { $vault.Remove($found) }
    $vault.Add((New-Object Windows.Security.Credentials.PasswordCredential '${SERVICE}', $request.account, $request.secret))
  }
}
`;

/** What the tools of all three systems exit with, or in the case of our own script should, when nothing is stored. */
const MISSING_EXIT = 44;

/**
 * Keeps secrets in the credential store of the operating system: Keychain, Credential Manager or Secret Service.
 * There is no fallback. Without a store, nothing is stored.
 */
export class Credentials {
  readonly #host: Host;
  readonly #runner: ProcessRunner;

  constructor(host: Host, runner: ProcessRunner) {
    this.#host = host;
    this.#runner = runner;
  }

  /** What to call the store when talking to the user. */
  get storeName(): string {
    if (this.#host.platform === 'darwin') return 'macOS Keychain';
    return this.#host.platform === 'win32' ? 'Windows Credential Manager' : 'system keyring';
  }

  #unavailable(reason: string, cause?: unknown): MacaronError {
    const linux = this.#host.platform !== 'darwin' && this.#host.platform !== 'win32';
    return new MacaronError(
      'CREDENTIAL_STORE_UNAVAILABLE',
      `The ${this.storeName} cannot be used: ${reason}`,
      {
        suggestion: linux
          ? 'It needs secret-tool (package libsecret-tools or libsecret) and an unlocked keyring such as GNOME Keyring or KWallet.'
          : undefined,
        cause,
      },
    );
  }

  async #run(
    file: string,
    args: readonly string[],
    input?: string,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    try {
      return await this.#runner.run(file, args, {
        input,
        signal,
        timeout: TIMEOUT_MS,
        env: this.#host.env,
      });
    } catch (error) {
      if (!(error instanceof MacaronError) || error.code === 'OPERATION_CANCELLED') throw error;
      throw this.#unavailable(
        error.code === 'OPERATION_TIMEOUT' ? 'it did not answer. It may be locked.' : error.message,
        error,
      );
    }
  }

  async #windows(
    action: 'get' | 'set' | 'delete',
    account: string,
    secret?: string,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    const script = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64');
    return this.#run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', script],
      JSON.stringify({ action, account, secret }),
      signal,
    );
  }

  #assertSuccess(result: RunResult): void {
    if (result.exitCode !== 0)
      throw this.#unavailable(result.stderr.trim().split('\n')[0] || `exit code ${result.exitCode}`);
  }

  /** The stored secret, or undefined if there is none. Fails if there is no store. */
  async get(account: string, options: { signal?: AbortSignal } = {}): Promise<string | undefined> {
    const { platform } = this.#host;
    const { signal } = options;
    const result =
      platform === 'win32'
        ? await this.#windows('get', account, undefined, signal)
        : platform === 'darwin'
          ? await this.#run(
              'security',
              ['find-generic-password', '-s', SERVICE, '-a', account, '-w'],
              undefined,
              signal,
            )
          : await this.#run(
              'secret-tool',
              ['lookup', 'service', SERVICE, 'account', account],
              undefined,
              signal,
            );
    if (result.exitCode === 0) {
      const text = result.stdout.toString('utf8');
      return platform === 'darwin' ? text.replace(/\n$/, '') : text;
    }
    // secret-tool exits with 1 in both cases, but only explains itself when something is wrong.
    const linux = platform !== 'win32' && platform !== 'darwin';
    if (linux ? result.stderr.trim() === '' : result.exitCode === MISSING_EXIT) return undefined;
    this.#assertSuccess(result);
    return undefined;
  }

  /** Stores printable text, replacing what was there. */
  async set(account: string, label: string, secret: string, options: { signal?: AbortSignal } = {}) {
    const { platform } = this.#host;
    const { signal } = options;
    if (platform === 'win32') {
      this.#assertSuccess(await this.#windows('set', account, secret, signal));
    } else if (platform === 'darwin') {
      // As an argument, the secret would be visible to every process. Interactive mode reads commands from stdin.
      const quote = (text: string) => `"${text.replace(/["\\]/g, '\\$&')}"`;
      const hex = Buffer.from(secret).toString('hex');
      const command = `add-generic-password -U -s ${SERVICE} -a ${quote(account)} -l ${quote(label)} -X ${hex}\n`;
      this.#assertSuccess(await this.#run('security', ['-i'], command, signal));
    } else {
      const args = ['store', `--label=${label}`, 'service', SERVICE, 'account', account];
      this.#assertSuccess(await this.#run('secret-tool', args, secret, signal));
    }
    // Not every tool reports every failure.
    if ((await this.get(account, options)) !== secret)
      throw this.#unavailable('it did not keep what was stored.');
  }

  /** Removes a secret. Returns whether there was one. */
  async delete(account: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
    if ((await this.get(account, options)) === undefined) return false;
    const { platform } = this.#host;
    const { signal } = options;
    this.#assertSuccess(
      platform === 'win32'
        ? await this.#windows('delete', account, undefined, signal)
        : platform === 'darwin'
          ? await this.#run(
              'security',
              ['delete-generic-password', '-s', SERVICE, '-a', account],
              undefined,
              signal,
            )
          : await this.#run(
              'secret-tool',
              ['clear', 'service', SERVICE, 'account', account],
              undefined,
              signal,
            ),
    );
    return true;
  }
}
