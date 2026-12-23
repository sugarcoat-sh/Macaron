import { describe, expect, it } from 'vitest';
import {
  parseDevices,
  parseGetprop,
  quoteForDevice,
  statusFromState,
  TrackDevicesDecoder,
  translateAdbError,
} from '../../src/adb.ts';
import { fixture } from '../support.ts';

describe('parseDevices', () => {
  it('reads every kind of row and skips daemon messages', () => {
    const output = [
      '* daemon not running; starting now at tcp:5037',
      '* daemon started successfully',
      'List of devices attached',
      'emulator-5560          device product:sdk_phone_x86_64 model:Android_SDK_built_for_x86_64 device:generic_x86_64 transport_id:1',
      'emulator-5554          offline transport_id:2',
      'R5CT10ABCDE            unauthorized usb:1-1 transport_id:3',
      '0123456789             no permissions (missing udev rules? user is in the plugdev group); see [http://developer.android.com/tools/device.html] usb:3-1 transport_id:4',
      '192.168.1.20:37099     device product:x model:Pixel_9 device:tokay transport_id:5',
      'adb-R5CT10ABCDE-abcdef (2)._adb-tls-connect._tcp device product:x model:Pixel_9 device:tokay transport_id:6',
      '',
    ].join('\n');
    expect(parseDevices(output).map(({ serial, state }) => [serial, state])).toEqual([
      ['emulator-5560', 'device'],
      ['emulator-5554', 'offline'],
      ['R5CT10ABCDE', 'unauthorized'],
      ['0123456789', 'no permissions'],
      ['192.168.1.20:37099', 'device'],
      ['adb-R5CT10ABCDE-abcdef (2)._adb-tls-connect._tcp', 'device'],
    ]);
    expect(parseDevices(output)[0]?.properties.model).toBe('Android_SDK_built_for_x86_64');
    expect(parseDevices(output)[2]?.properties.usb).toBe('1-1');
  });

  it('survives Windows line endings, empty and malformed output', () => {
    expect(parseDevices('List of devices attached\r\nabc\tdevice\r\n\r\n')).toEqual([
      { serial: 'abc', state: 'device', properties: {} },
    ]);
    expect(parseDevices('')).toEqual([]);
    expect(parseDevices('garbage\n\u0000\u0001')).toEqual([]);
  });
});

describe('statusFromState', () => {
  it('never reports a connected device as ready', () => {
    expect(statusFromState('device')).toBe('booting');
  });

  it.each([
    ['offline', 'offline'],
    ['authorizing', 'unauthorized'],
    ['no permissions', 'no-permissions'],
    ['sideload', 'recovery'],
    ['something new', 'unknown'],
  ])('maps %s to %s', (state, status) => {
    expect(statusFromState(state)).toBe(status);
  });
});

describe('parseGetprop', () => {
  it('reads real properties', () => {
    const properties = parseGetprop(fixture('getprop.txt'));
    expect(properties.get('sys.boot_completed')).toBe('1');
    expect(properties.get('ro.kernel.qemu.avd_name')).toBe('cap30');
    expect(properties.get('ro.build.version.sdk')).toBe('30');
  });

  it('keeps values that span lines or contain brackets', () => {
    const properties = parseGetprop('[a]: [one\ntwo]\n[b]: [x [y]]\n[c]: []\n');
    expect(Object.fromEntries(properties)).toEqual({ a: 'one\ntwo', b: 'x [y]', c: '' });
  });
});

describe('quoteForDevice', () => {
  it.each([
    ['com.example.app/.MainActivity', 'com.example.app/.MainActivity'],
    ['two words', "'two words'"],
    ['$(reboot)', "'$(reboot)'"],
    ["it's", "'it'\\''s'"],
    ['', "''"],
    ['a;b', "'a;b'"],
  ])('%j becomes %j', (input, expected) => {
    expect(quoteForDevice(input)).toBe(expected);
  });
});

describe('TrackDevicesDecoder', () => {
  it('reassembles messages split at any point', () => {
    const stream = Buffer.from('0000000babc\tdevice\n0004é\n\n');
    for (let size = 1; size <= stream.length; size++) {
      const decoder = new TrackDevicesDecoder();
      const messages: string[] = [];
      for (let offset = 0; offset < stream.length; offset += size) {
        messages.push(...decoder.push(stream.subarray(offset, offset + size)));
      }
      expect(messages).toEqual(['', 'abc\tdevice\n', 'é\n\n']);
    }
  });

  it('rejects anything else', () => {
    expect(() => new TrackDevicesDecoder().push(Buffer.from('error: closed'))).toThrow(/could not be read/);
  });
});

describe('translateAdbError', () => {
  it.each([
    ["adb: device 'emulator-5554' not found", 'DEVICE_NOT_FOUND'],
    ['error: device offline', 'DEVICE_OFFLINE'],
    ["adb: device unauthorized.\nThis adb server's $ADB_VENDOR_KEYS is not set", 'DEVICE_UNAUTHORIZED'],
    ['adb: insufficient permissions for device: user in plugdev group', 'PERMISSION_DENIED'],
    ['error: cannot connect to daemon at tcp:5037: Connection refused', 'ADB_SERVER_FAILED'],
  ])('%j is %s', (stderr, code) => {
    expect(translateAdbError(stderr, 'emulator-5554')?.code).toBe(code);
  });

  it('leaves unknown errors alone', () => {
    expect(translateAdbError('ls: /nope: No such file or directory')).toBeUndefined();
  });
});
