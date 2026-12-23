import { afterAll, describe, expect, it } from 'vitest';
import { FakeSdk, phone } from './fake-sdk.ts';

afterAll(() => FakeSdk.cleanUp());

const button = (text: string, attributes = 'clickable="true" enabled="true"', top = 100) =>
  `<node text="${text}" class="android.widget.Button" package="a" ${attributes} bounds="[0,${top}][200,${top + 100}]" />`;
const screen = (...nodes: string[]) => `<hierarchy rotation="0">${nodes.join('')}</hierarchy>`;
const showing = (...ui: string[]) => new FakeSdk({ devices: [phone({ ui })] });

describe.skipIf(process.platform === 'win32').concurrent('the user interface', () => {
  it('waits for a button to appear and be enabled, then taps its middle', async () => {
    const sdk = showing(
      screen(button('Loading')),
      screen(button('Sign in', 'clickable="true" enabled="false"')),
      screen(button('Sign in')),
    );
    const { json } = await sdk.run(['ui', 'tap', 'sign IN', '--json']);
    expect(json).toMatchObject({ success: true, element: { text: 'Sign in', center: { x: 100, y: 150 } } });
    expect(sdk.calls('adb').at(-1)).toEqual([
      '-s',
      'PHONE1',
      'shell',
      expect.stringMatching(/^input\W+tap\W+100\W+150\W*$/),
    ]);
  });

  it('says what is there when it does not find something', async () => {
    const { json, exitCode } = await showing(screen(button('Cancel'))).run([
      'ui',
      'tap',
      'Sign in',
      '--timeout',
      '1s',
      '--json',
    ]);
    expect(exitCode).toBe(4);
    expect(json).toMatchObject({ error: { code: 'ELEMENT_NOT_FOUND', details: { texts: ['Cancel'] } } });
  });

  it('does not guess between several', async () => {
    const sdk = showing(screen(button('Add'), button('Add', 'clickable="true"', 300)));
    expect((await sdk.run(['ui', 'tap', 'Add', '--json'])).json).toMatchObject({
      error: { code: 'ELEMENT_AMBIGUOUS', suggestion: expect.stringContaining('100,350') },
    });
    expect((await sdk.run(['ui', 'tap', 'Add', '--index', '1', '--json'])).json).toMatchObject({
      element: { center: { y: 350 } },
    });
  });

  it('waits for something to go away', async () => {
    const sdk = showing(screen(button('Loading')), screen(button('Done')));
    expect((await sdk.run(['ui', 'wait', 'Loading', '--gone', '--json'])).json).toMatchObject({
      element: null,
    });
  });

  it('explains when Android cannot describe the screen', async () => {
    const { json } = await showing('ERROR: could not get idle state.').run(['ui', 'inspect', '--json']);
    expect(json).toMatchObject({
      error: { code: 'UI_UNAVAILABLE', message: expect.stringContaining('keeps changing') },
    });
  });
});
