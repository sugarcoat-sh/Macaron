import { expect, it } from 'vitest';
import { baseName, formatAgo, formatBytes, formatDuration } from '../../src/format.ts';

it('formats sizes', () => {
  expect([0, 1, 1023, 1024, 1536, 200 * 1024, 5 * 1024 ** 3].map(formatBytes)).toEqual([
    '0 B',
    '1 B',
    '1023 B',
    '1.0 KB',
    '1.5 KB',
    '200 KB',
    '5.0 GB',
  ]);
});

it('formats durations', () => {
  expect([12, 1500, 61_000].map(formatDuration)).toEqual(['12 ms', '1.5 s', '1 min 1 s']);
});

it('takes names from paths of any platform', () => {
  expect(['/a/b.apk', 'C:\\a\\b.apk', '/a/b/', 'b'].map(baseName)).toEqual(['b.apk', 'b.apk', 'b', 'b']);
});

it('tells how long ago something was', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  const ago = (time: string) => formatAgo(`2026-12-${time}:00Z`, now);
  expect(['25T12:00', '25T11:59', '25T11:15', '25T07:30'].map(ago)).toEqual([
    'just now',
    '1 minute ago',
    '45 minutes ago',
    '4 hours ago',
  ]);
  expect(ago('20T12:00')).toContain('2026');
});
