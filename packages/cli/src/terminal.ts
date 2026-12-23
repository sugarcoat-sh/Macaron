import { stripVTControlCharacters, styleText } from 'node:util';
import { spinner } from '@clack/prompts';
import type { MacaronError, ProgressEvent } from '@sugarcoat.sh/macaron-core';
import type { Plan } from './define.ts';

export interface Streams {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
}

type Style = Parameters<typeof styleText>[0];

const PROGRESS_INTERVAL_MS = 5000;

export interface TerminalOptions {
  json: boolean;
  quiet: boolean;
  verbose: boolean;
}

/**
 * All output goes through here. stdout carries results only. stderr carries everything else: progress,
 * diagnostics and, unless --json is set, errors.
 */
export class Terminal {
  readonly streams: Streams;
  readonly #options: TerminalOptions;
  #spinner: ReturnType<typeof spinner> | undefined;
  #lastProgress = '';
  #lastStage = '';
  #lastProgressAt = 0;

  constructor(streams: Streams, options: TerminalOptions) {
    this.streams = streams;
    this.#options = options;
  }

  /** Applies a style if stdout is a terminal that supports it. Honours NO_COLOR and FORCE_COLOR. */
  style(style: Style, text: string, stream: NodeJS.WriteStream = this.streams.stdout): string {
    return styleText(style, text, { stream });
  }

  line(text = ''): void {
    this.streams.stdout.write(`${text}\n`);
  }

  json(value: unknown): void {
    this.streams.stdout.write(`${JSON.stringify(value)}\n`);
  }

  /** Reports success in human mode. Suppressed by --quiet, unlike the data a command was asked for. */
  success(text: string): void {
    if (!this.#options.quiet) this.line(`${this.style('green', '✓')} ${text}`);
  }

  note(text: string): void {
    if (!this.#options.quiet && !this.#options.json) this.streams.stderr.write(`${text}\n`);
  }

  table(headers: readonly string[], rows: readonly (readonly string[])[]): void {
    const width = (text: string) => stripVTControlCharacters(text).length;
    const widths = headers.map((header, index) =>
      Math.max(width(header), ...rows.map((row) => width(row[index] ?? ''))),
    );
    const format = (cells: readonly string[]) =>
      cells
        .map((cell, index) => cell + ' '.repeat((widths[index] ?? 0) - width(cell)))
        .join('  ')
        .trimEnd();
    this.line(this.style('dim', format(headers)));
    for (const row of rows) this.line(format(row));
  }

  /** Lists labelled values, leaving out unknown ones. */
  fields(fields: readonly (readonly [label: string, value: string | number | null | undefined])[]): void {
    const known = fields.filter(([, value]) => value !== null && value !== undefined && value !== '');
    const width = Math.max(...known.map(([label]) => label.length));
    for (const [label, value] of known) this.line(`${this.style('dim', label.padEnd(width))}  ${value}`);
  }

  progress(event: ProgressEvent): void {
    const { json, quiet, verbose } = this.#options;
    if (json) {
      if (verbose) this.streams.stderr.write(`${JSON.stringify({ type: 'progress', ...event })}\n`);
      return;
    }
    if (quiet) return;
    const text = event.percent === null ? event.message : `${event.message} (${event.percent}%)`;
    if (this.streams.stderr.isTTY) {
      if (this.#spinner) this.#spinner.message(text);
      else {
        this.#spinner = spinner({ output: this.streams.stderr, withGuide: false });
        this.#spinner.start(text);
      }
      return;
    }
    // Without a terminal, one line per stage, or every few seconds during a long one, keeps CI logs readable.
    const key = `${event.stage} ${event.percent === null ? event.message : Math.floor(event.percent / 25)}`;
    const now = performance.now();
    const sameStage = event.percent === null && event.stage === this.#lastStage;
    if (key === this.#lastProgress || (sameStage && now - this.#lastProgressAt < PROGRESS_INTERVAL_MS))
      return;
    this.#lastProgress = key;
    this.#lastStage = event.stage;
    this.#lastProgressAt = now;
    this.streams.stderr.write(`${text}\n`);
  }

  endProgress(): void {
    this.#spinner?.clear();
    this.#spinner = undefined;
  }

  plan(plan: Plan): void {
    this.line(plan.summary);
    for (const effect of plan.effects) this.line(`  - ${effect}`);
  }

  error(error: MacaronError): void {
    if (this.#options.json) {
      this.json({ success: false, error });
      return;
    }
    const { stderr } = this.streams;
    stderr.write(`${this.style('red', 'Error:', stderr)} ${error.message}\n`);
    if (error.suggestion) stderr.write(`${error.suggestion}\n`);
    if (this.#options.verbose) {
      stderr.write(`${this.style('dim', `Code: ${error.code}`, stderr)}\n`);
      if (error.details)
        stderr.write(`${this.style('dim', JSON.stringify(error.details, null, 2), stderr)}\n`);
      if (error.cause instanceof Error)
        stderr.write(`${this.style('dim', String(error.cause.stack), stderr)}\n`);
    }
  }
}
