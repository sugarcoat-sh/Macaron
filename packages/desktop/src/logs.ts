import type { MethodEvent } from '@sugarcoat.sh/macaron/rpc';

export type LogEntry = Extract<MethodEvent<'logs'>, { entry: unknown }>['entry'];
export type LogLevel = LogEntry['level'];

export const LEVELS: readonly LogLevel[] = ['verbose', 'debug', 'info', 'warning', 'error', 'fatal'];

/** An entry with a number of its own, as many are alike. */
export interface LogLine extends LogEntry {
  number: number;
}

export interface LogFilter {
  level: LogLevel;
  /** Words that all have to appear. `tag:Name` looks at the tag only, and `-word` leaves out what has it. */
  text: string;
}

export function createFilter({ level, text }: LogFilter): (entry: LogEntry) => boolean {
  const lowest = LEVELS.indexOf(level);
  const conditions = text
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== '' && word !== '-' && !/^-?tag:$/.test(word))
    .map((word) => {
      const exclude = word.startsWith('-');
      const term = exclude ? word.slice(1) : word;
      const tag = term.startsWith('tag:') ? term.slice(4) : undefined;
      return (entry: LogEntry) => {
        const found =
          tag === undefined
            ? entry.message.toLowerCase().includes(term) || entry.tag.toLowerCase().includes(term)
            : entry.tag.toLowerCase().includes(tag);
        return found !== exclude;
      };
    });
  return (entry) => LEVELS.indexOf(entry.level) >= lowest && conditions.every((matches) => matches(entry));
}

/** Keeps the last entries, and which of them match. New ones are only checked once. */
export class LogBuffer {
  readonly limit: number;
  #all: LogLine[] = [];
  #matching: LogLine[] = [];
  #matches: (entry: LogEntry) => boolean = () => true;
  #count = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  get size(): number {
    return this.#all.length;
  }

  /** Another array after each change. */
  get matching(): readonly LogLine[] {
    return this.#matching;
  }

  add(entries: readonly LogEntry[]): void {
    const lines = entries.map((entry) => ({ ...entry, number: ++this.#count }));
    this.#all.push(...lines);
    let matching = [...this.#matching, ...lines.filter(this.#matches)];
    // Removing a fifth at a time makes it rare.
    if (this.#all.length > this.limit) {
      this.#all = this.#all.slice(-Math.floor(this.limit * 0.8));
      const first = this.#all[0]?.number ?? 0;
      matching = matching.filter(({ number }) => number >= first);
    }
    this.#matching = matching;
  }

  setFilter(filter: LogFilter): void {
    this.#matches = createFilter(filter);
    this.#matching = this.#all.filter(this.#matches);
  }

  clear(): void {
    this.#all = [];
    this.#matching = [];
  }
}
