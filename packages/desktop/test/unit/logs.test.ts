import { describe, expect, it } from 'vitest';
import { createFilter, LogBuffer, type LogEntry } from '../../src/logs.ts';

const entry = (message: string, more: Partial<LogEntry> = {}): LogEntry => ({
  timestamp: '2026-12-23T06:00:00.000Z',
  level: 'info',
  tag: 'App',
  pid: 1,
  tid: 1,
  uid: null,
  message,
  ...more,
});

describe('log filter', () => {
  it.each([
    ['', true],
    ['hello', true],
    ['HELLO world', true],
    ['hello there', false],
    ['app', true],
    ['tag:app', true],
    ['tag:world', false],
    ['-world', false],
    ['-tag:app', false],
    ['-there tag:app', true],
    // Still being typed.
    ['tag:', true],
    ['-', true],
  ])('%j matches: %s', (text, expected) => {
    expect(createFilter({ level: 'verbose', text })(entry('Hello, World'))).toBe(expected);
  });

  it('leaves out lower levels', () => {
    const filter = createFilter({ level: 'warning', text: '' });
    expect((['info', 'warning', 'fatal'] as const).map((level) => filter(entry('', { level })))).toEqual([
      false,
      true,
      true,
    ]);
  });
});

describe('log buffer', () => {
  const messages = (buffer: LogBuffer) => buffer.matching.map(({ message }) => message);

  it('forgets the oldest entries, matching or not', () => {
    const buffer = new LogBuffer(10);
    buffer.setFilter({ level: 'verbose', text: 'even' });
    for (let index = 0; index < 11; index++)
      buffer.add([entry(`${index} ${index % 2 === 0 ? 'even' : 'odd'}`)]);
    expect(buffer.size).toBe(8);
    expect(messages(buffer)).toEqual(['4 even', '6 even', '8 even', '10 even']);
    buffer.setFilter({ level: 'verbose', text: 'odd' });
    expect(messages(buffer)).toEqual(['3 odd', '5 odd', '7 odd', '9 odd']);
  });

  it('keeps nothing that matched long ago', () => {
    const buffer = new LogBuffer(10);
    buffer.setFilter({ level: 'verbose', text: 'old' });
    buffer.add([entry('old')]);
    buffer.add(Array.from({ length: 10 }, () => entry('new')));
    expect(messages(buffer)).toEqual([]);
  });

  it('is fast enough for a busy device', () => {
    const buffer = new LogBuffer(50_000);
    buffer.setFilter({ level: 'debug', text: 'number -tag:other' });
    const batch = Array.from({ length: 200 }, (_, index) => entry(`Number ${index}`));
    const start = performance.now();
    for (let count = 0; count < 500; count++) buffer.add(batch);
    // 100,000 entries, which takes about 200 ms here.
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
