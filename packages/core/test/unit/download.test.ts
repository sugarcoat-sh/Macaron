import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { download, fetchText } from '../../src/download.ts';
import { withLock } from '../../src/lock.ts';
import type { ProgressEvent } from '../../src/models.ts';
import { sleep } from '../../src/util.ts';
import { extractZip } from '../../src/zip.ts';
import { temporaryDirectory, zip } from '../support.ts';

const content = Buffer.from(Array.from({ length: 200_000 }, (_, index) => index % 251));
const sha256 = createHash('sha256').update(content).digest('hex');

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/file.bin`;
}

const request = (url: string, value = sha256) => ({
  url,
  name: 'file',
  checksum: { algorithm: 'sha256' as const, value },
});

describe('download', () => {
  it('continues where an interrupted download stopped', async () => {
    const ranges: (string | undefined)[] = [];
    const url = await serve((incoming, response) => {
      const { range } = incoming.headers;
      ranges.push(range);
      const start = Number(/bytes=(\d+)-/.exec(range ?? '')?.[1] ?? 0);
      response.writeHead(range ? 206 : 200, { 'content-length': content.length - start });
      if (ranges.length > 1) return void response.end(content.subarray(start));
      response.write(content.subarray(0, 70_000));
      setTimeout(() => response.destroy(), 50);
    });
    const target = join(temporaryDirectory(), 'file.bin');
    const events: ProgressEvent[] = [];
    await download(fetch, request(url), target, 'test', { onProgress: (event) => events.push(event) });
    // How much of what was sent arrives before the connection breaks is up to the system.
    expect(ranges).toEqual([undefined, expect.stringMatching(/^bytes=[1-9]\d*-$/)]);
    expect(readFileSync(target).equals(content)).toBe(true);
    expect(existsSync(`${target}.partial`)).toBe(false);
    expect(events.at(-2)?.percent).toBe(100);
    // Done already, so the server is not asked again.
    await download(fetch, request(url), target, 'test');
    expect(ranges).toHaveLength(2);
  });

  it('starts over when what it had does not belong to this file', async () => {
    const url = await serve((incoming, response) => {
      const start = Number(/bytes=(\d+)-/.exec(incoming.headers.range ?? '')?.[1] ?? 0);
      response.writeHead(start ? 206 : 200).end(content.subarray(start));
    });
    const target = join(
      temporaryDirectory({ 'file.bin.partial': 'left over from something else' }),
      'file.bin',
    );
    await download(fetch, request(url), target, 'test');
    expect(readFileSync(target).equals(content)).toBe(true);
  });

  it('never keeps a file with the wrong checksum', async () => {
    const url = await serve((_, response) => void response.end(content));
    const target = join(temporaryDirectory(), 'file.bin');
    await expect(download(fetch, request(url, 'ab'.repeat(32)), target, 'test')).rejects.toMatchObject({
      code: 'CHECKSUM_MISMATCH',
      details: { actual: sha256 },
    });
    expect(existsSync(target) || existsSync(`${target}.partial`)).toBe(false);
  });

  it('keeps what it has when cancelled', async () => {
    const url = await serve((_, response) => void response.write(content.subarray(0, 50_000)));
    const target = join(temporaryDirectory(), 'file.bin');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    await expect(
      download(fetch, request(url), target, 'test', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'OPERATION_CANCELLED' });
    expect(statSync(`${target}.partial`).size).toBe(50_000);
  });

  it('does not ask again for something that does not exist', async () => {
    let requests = 0;
    const url = await serve((_, response) => {
      requests++;
      response.writeHead(404).end();
    });
    await expect(fetchText(fetch, url)).rejects.toMatchObject({ code: 'DOWNLOAD_FAILED' });
    expect(requests).toBe(1);
  });
});

describe('extractZip', () => {
  const extract = async (archive: Buffer) => {
    const directory = temporaryDirectory();
    writeFileSync(join(directory, 'a.zip'), archive);
    await extractZip(join(directory, 'a.zip'), join(directory, 'out'));
    return join(directory, 'out');
  };

  it('keeps contents, directories and executable bits', async () => {
    const out = await extract(
      zip([
        { name: 'tools/' },
        { name: 'tools/bin/run', data: 'x'.repeat(100_000), mode: 0o100755 },
        { name: 'tools/empty' },
      ]),
    );
    expect(readFileSync(join(out, 'tools/bin/run'), 'utf8')).toHaveLength(100_000);
    if (process.platform !== 'win32') expect(statSync(join(out, 'tools/bin/run')).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, 'tools/empty')).size).toBe(0);
  });

  it.each([
    ['a path outside', [{ name: '../escape', data: 'x' }]],
    ['an absolute path', [{ name: '/tmp/escape', data: 'x' }]],
    ['a link outside', [{ name: 'link', data: '../../etc', mode: 0o120777 }]],
    ['damaged contents', [{ name: 'file', data: 'x', crc: 1 }]],
  ])('refuses %s', async (_, entries) => {
    await expect(extract(zip(entries))).rejects.toMatchObject({ code: 'DOWNLOAD_FAILED' });
  });

  it('refuses something that is not a ZIP archive', async () => {
    await expect(extract(Buffer.from('<html>Not found</html>'))).rejects.toMatchObject({
      code: 'DOWNLOAD_FAILED',
    });
  });
});

describe('withLock', () => {
  it('runs one at a time and takes over a lock left by a crash', async () => {
    // Process ids stop well below this one.
    const file = join(temporaryDirectory({ lock: '99999999' }), 'lock');
    let running = 0;
    let most = 0;
    const work = () =>
      withLock(file, async () => {
        most = Math.max(most, ++running);
        await sleep(20);
        running--;
      });
    await Promise.all([work(), work(), work()]);
    expect(most).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  it('says once that it is waiting, and can be cancelled', async () => {
    const file = join(temporaryDirectory({ lock: String(process.pid) }), 'lock');
    let waits = 0;
    await expect(
      withLock(file, async () => {}, { signal: AbortSignal.timeout(700), onWait: () => waits++ }),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(waits).toBe(1);
  });
});
