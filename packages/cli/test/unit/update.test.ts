import type { Installation, Macaron } from '@sugarcoat.sh/macaron-core';
import { expect, it, vi } from 'vitest';
import { mentionUpdate } from '../../src/commands/update.ts';
import { VERSION } from '../../src/version.ts';

async function mention(
  kind: Installation['kind'],
  news: () => Promise<{ version?: string; due: boolean }>,
  wanted = true,
) {
  const note = vi.fn();
  const look = vi.fn();
  const updates = { installation: async () => ({ kind, file: '/x' }), wanted: async () => wanted, news };
  await mentionUpdate({ updates } as unknown as Macaron, note, look);
  return { note: note.mock.calls.flat().join(''), looks: look.mock.calls.length };
}

it('mentions a new version, and how to get it', async () => {
  const news = async () => ({ version: '9.9.9', due: false });
  expect(await mention('standalone', news)).toEqual({
    note: `\nmacaron 9.9.9 is available. This is ${VERSION}. To get it: macaron update`,
    looks: 0,
  });
  expect((await mention('homebrew', news)).note).toContain('brew upgrade macaron');
});

it('looks for one now and then, without saying anything', async () => {
  expect(await mention('npm', async () => ({ due: true }))).toEqual({ note: '', looks: 1 });
});

it('keeps quiet when nobody wants to know, or something else takes care of it', async () => {
  const news = vi.fn(async () => ({ version: '9.9.9', due: true }));
  const nothing = { note: '', looks: 0 };
  expect(await mention('standalone', news, false)).toEqual(nothing);
  expect(await mention('application', news)).toEqual(nothing);
  expect(await mention('source', news)).toEqual(nothing);
  expect(news).not.toHaveBeenCalled();
});

it('does not turn a command into a failure', async () => {
  expect(await mention('standalone', () => Promise.reject(new Error('disk full')))).toEqual({
    note: '',
    looks: 0,
  });
});
