import { describe, expect, it } from 'vitest';
import type { UiElement } from '../../src/models.ts';
import { findElements, parseUi } from '../../src/ui.ts';
import { fixture } from '../support.ts';

const settings = fixture('ui-settings.xml');
const elements = parseUi(settings)?.elements ?? [];
const found = (target: { text?: string; id?: string }, among: readonly UiElement[] = elements) =>
  findElements(among, target).map((element) => element.text ?? element.description ?? element.id);

const node = (attributes: string, children = '') =>
  `<node index="0" class="android.widget.Button" package="a" enabled="true" bounds="[0,0][100,50]" ${attributes}>${children}</node>`;
const screen = (body: string) =>
  parseUi(`UI hierchary dumped to: x\n<hierarchy rotation="0">${body}</hierarchy>`)?.elements ?? [];

describe('parseUi', () => {
  it('lists what a person would see', () => {
    expect(parseUi(settings)?.app).toBe('com.android.settings');
    expect(elements.length).toBeLessThan(parseUi(settings, true)?.elements.length ?? 0);
    const row = elements.findIndex((element) => element.text === 'Connected devices');
    expect(elements[row]).toMatchObject({
      type: 'TextView',
      id: 'android:id/title',
      states: [],
      center: { x: 429, y: 1143 },
    });
    // The part to tap is the row around it.
    expect(elements[row - 1]).toMatchObject({
      depth: (elements[row]?.depth ?? 0) - 1,
      states: ['clickable'],
    });
  });

  it('decodes text, and leaves out what has no size', () => {
    const [button, ...others] = screen(
      node('text="Tom &amp; &quot;Jerry&quot;&#10;&gt; 2" content-desc="" clickable="true" enabled="false"') +
        node('text="hidden"').replace('[0,0][100,50]', '[0,0][0,0]'),
    );
    expect(button).toMatchObject({ text: 'Tom & "Jerry"\n> 2', description: null });
    expect(others).toEqual([]);
  });

  it('notices output that is not a screen', () => {
    expect(parseUi('ERROR: could not get idle state.')).toBeUndefined();
    expect(parseUi('<hierarchy rotation="0"><node')).toBeUndefined();
  });
});

describe('findElements', () => {
  it('prefers exact matches', () => {
    expect(found({ text: 'apps' })).toEqual(['Apps']);
    expect(found({ text: 'recent apps' })).toEqual(['Recent apps, default apps']);
    expect(found({ text: 'nothing like it' })).toEqual([]);
  });

  it('finds ids with and without the package', () => {
    expect(found({ id: 'homepage_title' })).toEqual(found({ id: 'com.android.settings:id/homepage_title' }));
    expect(found({ id: 'title', text: 'Battery' })).toEqual(['Battery']);
    expect(found({ id: 'itle' })).toEqual([]);
  });

  it('counts a button and the label in it as one', () => {
    const button = screen(
      node('content-desc="Save" clickable="true"', node('text="Save"')) + node('text="Save"'),
    );
    expect(button).toHaveLength(3);
    expect(findElements(button, { text: 'save' })).toEqual([button[1], button[2]]);
  });
});
