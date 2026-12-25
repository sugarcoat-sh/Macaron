import { describe, expect, it } from 'vitest';
import { findService, mergeConnections } from '../../src/devices.ts';
import type { DeviceSummary } from '../../src/models.ts';

const device = (id: string, overrides: Partial<DeviceSummary> = {}): DeviceSummary => ({
  id,
  serial: 'R5CT',
  name: 'Phone',
  alias: null,
  kind: 'physical',
  connection: 'wifi',
  status: 'ready',
  avd: null,
  manufacturer: null,
  model: null,
  androidVersion: null,
  apiLevel: null,
  abi: null,
  ...overrides,
});
const ADDRESS = '192.168.1.20:37099';
const FOUND = 'adb-R5CT-x1y2z3._adb-tls-connect._tcp';

describe('a phone that is connected over Wi-Fi twice', () => {
  const ids = (devices: DeviceSummary[], known?: string[]) =>
    mergeConnections(devices, new Set(known)).map(({ id }) => id);

  it('is one device', () => {
    expect(ids([device(ADDRESS), device(FOUND)])).toEqual([FOUND]);
    expect(ids([device(FOUND), device(ADDRESS)])).toEqual([FOUND]);
  });

  it('keeps the connection that is in use, unless that is gone', () => {
    expect(ids([device(ADDRESS), device(FOUND)], [ADDRESS])).toEqual([ADDRESS]);
    expect(ids([device(ADDRESS, { status: 'offline' }), device(FOUND)], [ADDRESS])).toEqual([FOUND]);
    expect(ids([device(ADDRESS, { alias: 'work' }), device(FOUND)])).toEqual([ADDRESS]);
  });

  it('is not confused with others', () => {
    const others = [
      device(ADDRESS),
      device('R5CT', { connection: 'usb' }),
      device('192.168.1.21:5555', { serial: 'OTHER' }),
      device('192.168.1.22:5555', { serial: null, status: 'offline' }),
      device('192.168.1.23:5555', { serial: null, status: 'offline' }),
    ];
    expect(mergeConnections(others)).toEqual(others);
  });
});

it('finds the address of a paired device', () => {
  const services = [
    'List of discovered mdns services',
    'adb-OTHER-aaaaaa\t_adb-tls-connect._tcp\t192.168.1.9:40001',
    'adb-R5CT-x1y2z3\t_adb-tls-pairing._tcp\t192.168.1.20:41235',
    `adb-R5CT-x1y2z3\t_adb-tls-connect._tcp\t${ADDRESS}`,
  ].join('\n');
  expect(findService(services, 'adb-R5CT-x1y2z3', '')).toBe(ADDRESS);
  expect(findService(services, undefined, '192.168.1.20')).toBe(ADDRESS);
  expect(findService(services, 'adb-GONE-x1y2z3', '192.168.1.20')).toBeUndefined();
});
