import type { Device, DeviceContext } from './device.ts';
import { MacaronError } from './errors.ts';
import type { UiElement, UiSnapshot } from './models.ts';
import { decodeXml, sleep } from './util.ts';

const DEFAULT_TIMEOUT_MS = 10_000;
/** A dump takes about a second, and up to ten when something on the screen keeps moving. */
const DUMP_TIMEOUT_MS = 60_000;
const POLL_MS = 250;

/** States as uiautomator names them, except `enabled`, whose absence is what matters. */
const STATES = [
  'clickable',
  'long-clickable',
  'scrollable',
  'checkable',
  'checked',
  'focused',
  'selected',
  'password',
] as const;

/** What to look for. With both, an element has to match both. */
export interface UiTarget {
  /** Text or description of the element, or part of it. Upper and lower case are the same. */
  text?: string;
  /** Resource id, with or without the package, or test tag. */
  id?: string;
}

export interface UiWaitOptions {
  /** How long to keep looking, in milliseconds. */
  timeout?: number;
  signal?: AbortSignal;
}

/** Parses the output of `uiautomator dump`. Without `all`, containers that say and do nothing are left out. */
export function parseUi(output: string, all = false): UiSnapshot | undefined {
  const end = output.lastIndexOf('</hierarchy>');
  const start = output.indexOf('<hierarchy');
  if (start === -1 || end === -1) return undefined;
  const elements: UiElement[] = [];
  let app: string | null = null;
  // For each open tag, whether it was listed.
  const open: boolean[] = [];
  const nodes = /<node((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>|<\/node>/g;
  for (const [tag, attributes = '', empty] of output.slice(start, end).matchAll(nodes)) {
    if (tag === '</node>') {
      open.pop();
      continue;
    }
    const values = new Map(
      [...attributes.matchAll(/([\w:-]+)="([^"]*)"/g)].map((match) => [match[1], decodeXml(match[2] ?? '')]),
    );
    const value = (name: string) => values.get(name)?.trim() || null;
    app ??= value('package');
    const [left = 0, top = 0, right = 0, bottom = 0] = (value('bounds')?.match(/-?\d+/g) ?? []).map(Number);
    const states: UiElement['states'] = STATES.filter((state) => values.get(state) === 'true');
    if (values.get('enabled') === 'false') states.push('disabled');
    const text = value('text');
    const description = value('content-desc');
    const visible = right > left && bottom > top;
    const listed = visible && (all || Boolean(text || description || states.length > 0));
    if (listed) {
      elements.push({
        depth: open.filter(Boolean).length,
        type: (value('class') ?? 'View').replace(/^.*[.$]/, ''),
        text,
        description,
        id: value('resource-id'),
        states,
        center: { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) },
        bounds: { left, top, width: right - left, height: bottom - top },
      });
    }
    if (!empty) open.push(listed);
  }
  return { app, elements };
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** Finds elements. Exact matches win over partial ones, and inner elements over those around them. */
export function findElements(elements: readonly UiElement[], target: UiTarget): UiElement[] {
  const { id } = target;
  const candidates = elements.filter(
    (element) => id === undefined || element.id === id || element.id?.endsWith(`:id/${id}`),
  );
  const text = target.text === undefined ? undefined : normalize(target.text);
  const says = (element: UiElement, test: (value: string) => boolean) =>
    [element.text, element.description].some((value) => value !== null && test(normalize(value)));
  const exact =
    text === undefined
      ? candidates
      : candidates.filter((element) => says(element, (value) => value === text));
  const matches =
    exact.length > 0 || text === undefined
      ? exact
      : candidates.filter((element) => says(element, (value) => value.includes(text)));
  // A button often repeats what the label in it says. Both are the same thing to a person.
  return matches.filter((element) => {
    const from = elements.indexOf(element) + 1;
    const next = elements.findIndex((other, index) => index >= from && other.depth <= element.depth);
    const inside = elements.slice(from, next === -1 ? undefined : next);
    return !matches.some((other) => inside.includes(other));
  });
}

function describe({ text, id }: UiTarget): string {
  return [text === undefined ? '' : `"${text}"`, id === undefined ? '' : `the id ${id}`]
    .filter(Boolean)
    .join(' and ');
}

/** What an element is called, for people choosing between several. */
function label(element: UiElement): string {
  return `${element.type} "${element.text ?? element.description ?? element.id ?? ''}" at ${element.center.x},${element.center.y}`;
}

/** What is on the screen, as apps describe it to screen readers. */
export class Ui {
  readonly #device: Device;
  readonly #context: DeviceContext;

  constructor(device: Device, context: DeviceContext) {
    this.#device = device;
    this.#context = context;
  }

  /** Lists what the window in front consists of. With `all`, also containers that say and do nothing. */
  async inspect(options: { all?: boolean; signal?: AbortSignal } = {}): Promise<UiSnapshot> {
    await this.#device.assertReady(options.signal);
    // Through a file, as not every device can write to the terminal. The process id keeps two at once apart.
    const command =
      'f=/data/local/tmp/macaron-ui-$$.xml; uiautomator dump $f 2>&1; cat $f 2>/dev/null; rm -f $f';
    const output = await this.#context.adb.shell(this.#device.id, command, {
      signal: options.signal,
      timeout: DUMP_TIMEOUT_MS,
      allowFailure: true,
    });
    const snapshot = parseUi(output, options.all);
    if (snapshot) return snapshot;
    const busy = /could not get idle state/i.test(output);
    const reason = output.split('\n').find((line) => /ERROR|Exception/.test(line)) ?? 'it gave no reason.';
    throw new MacaronError(
      'UI_UNAVAILABLE',
      busy
        ? `The screen of ${this.#device.name} keeps changing, and Android only describes one that is still.`
        : `${this.#device.name} could not describe its screen: ${reason.trim()}`,
      {
        suggestion: busy
          ? 'Wait until animations and videos have ended, or take a screenshot instead.'
          : 'Android does this for one program at a time, so end any running instrumented tests.',
        details: { device: this.#device.id, output: output.trim().slice(-2000) },
      },
    );
  }

  /** Looks at the screen until `check` returns something or time is up, in which case the last snapshot is returned. */
  async #poll<T>(
    check: (snapshot: UiSnapshot) => T | undefined,
    { timeout = DEFAULT_TIMEOUT_MS, signal }: UiWaitOptions,
  ): Promise<{ found: T } | { found?: undefined; snapshot: UiSnapshot }> {
    const deadline = performance.now() + timeout;
    for (;;) {
      const snapshot = await this.inspect({ signal });
      const found = check(snapshot);
      if (found !== undefined) return { found };
      if (performance.now() >= deadline) return { snapshot };
      await sleep(POLL_MS, signal);
    }
  }

  #notFound(target: UiTarget, snapshot: UiSnapshot, timeout = DEFAULT_TIMEOUT_MS): MacaronError {
    const present = findElements(snapshot.elements, target).length > 0;
    const texts = snapshot.elements.flatMap((element) => element.text ?? element.description ?? []);
    return new MacaronError(
      'ELEMENT_NOT_FOUND',
      `${describe(target)} ${present ? 'was disabled' : 'was not on the screen'} for ${timeout / 1000}s.`,
      {
        suggestion:
          'See what is there with "macaron ui inspect". It may take scrolling, or closing a dialog.',
        details: { device: this.#device.id, app: snapshot.app, texts: texts.slice(0, 50) },
      },
    );
  }

  /** Waits for an element to appear and returns it. */
  async waitFor(target: UiTarget, options: UiWaitOptions = {}): Promise<UiElement> {
    const result = await this.#poll((snapshot) => findElements(snapshot.elements, target)[0], options);
    if (result.found) return result.found;
    throw this.#notFound(target, result.snapshot, options.timeout);
  }

  /** Waits for an element to disappear. */
  async waitUntilGone(target: UiTarget, options: UiWaitOptions = {}): Promise<void> {
    const { timeout = DEFAULT_TIMEOUT_MS } = options;
    const result = await this.#poll(
      ({ elements }) => (findElements(elements, target).length === 0 ? true : undefined),
      options,
    );
    if (result.found) return;
    throw new MacaronError(
      'OPERATION_TIMEOUT',
      `${describe(target)} was still on the screen after ${timeout / 1000}s.`,
      { details: { device: this.#device.id } },
    );
  }

  /** Taps an element, waiting for it to appear and be enabled first. Of several, `index` chooses one, from 0. */
  async tap(target: UiTarget, options: UiWaitOptions & { index?: number } = {}): Promise<UiElement> {
    const { index } = options;
    const result = await this.#poll((snapshot) => {
      const found = findElements(snapshot.elements, target);
      if (index === undefined && found.length > 1) {
        throw new MacaronError('ELEMENT_AMBIGUOUS', `${found.length} elements match ${describe(target)}.`, {
          suggestion: `Choose one with --index, from 0: ${found.slice(0, 10).map(label).join(', ')}.`,
          details: { elements: found.slice(0, 20) },
        });
      }
      const element = found[index ?? 0];
      return element?.states.includes('disabled') ? undefined : element;
    }, options);
    if (!result.found) throw this.#notFound(target, result.snapshot, options.timeout);
    const { x, y } = result.found.center;
    await this.#device.input.tap(x, y, { signal: options.signal });
    return result.found;
  }
}
