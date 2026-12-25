// Stands in for adb, emulator, avdmanager and the Android CLI. Behaviour and state live in state.json.
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';

const [sdk, tool, ...args] = process.argv.slice(2);
const statePath = join(sdk, 'state.json');
const read = () => JSON.parse(readFileSync(statePath, 'utf8'));
const update = (change) => {
  const state = read();
  change(state);
  writeFileSync(`${statePath}.${process.pid}`, JSON.stringify(state));
  renameSync(`${statePath}.${process.pid}`, statePath);
};
const say = (text) => process.stdout.write(`${text}\n`);
const die = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
appendFileSync(join(sdk, 'calls.log'), `${JSON.stringify([tool, ...args])}\n`);

const adbState = (device) => (device.adbAt && Date.now() < device.adbAt ? 'offline' : device.state);
const booted = (device) => !device.bootAt || Date.now() >= device.bootAt;
const servicesUp = (device) => !device.servicesAt || Date.now() >= device.servicesAt;
const table = () =>
  read()
    .devices.map((device) => `${device.serial}\t${adbState(device)} transport_id:1\n`)
    .join('');

/** Shared storage of the device, played by a directory. */
const storage = join(sdk, 'sdcard');
const temporary = join(sdk, 'tmp');
const local = (path) =>
  path.replace(/^\/sdcard(?=\/|$)/, storage).replace(/^\/data\/local\/tmp(?=\/|$)/, temporary);

/** An MP4 file as far as Macaron reads it: 2.5 seconds, with the index last. */
function video(complete = true) {
  const box = (type, ...parts) => {
    const body = Buffer.concat([Buffer.from(type), ...parts]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length + 4);
    return Buffer.concat([size, body]);
  };
  const header = Buffer.alloc(100);
  header.writeUInt32BE(1000, 12);
  header.writeUInt32BE(2500, 16);
  const index = complete ? [box('moov', box('mvhd', header))] : [];
  return Buffer.concat([box('ftyp', Buffer.from('mp42')), box('mdat', Buffer.alloc(500)), ...index]);
}

async function shell(device, line) {
  // Commands on files run for real, in a directory of their own.
  if (/^(?:stat|find|mv|rm|mkdir|\[) /.test(line)) {
    if (!/\/sdcard|\/data\/local\/tmp/.test(line)) die('rm: Permission denied');
    const command = line.replaceAll('/sdcard', storage).replaceAll('/data/local/tmp', temporary);
    const result = spawnSync('sh', ['-c', command], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    });
    const remote = (text) => text.replaceAll(storage, '/sdcard').replaceAll(temporary, '/data/local/tmp');
    process.stdout.write(remote(result.stdout));
    process.stderr.write(remote(result.stderr));
    process.exit(result.status);
  }
  const packages = Object.keys(device.packages ?? {});
  const path = /^pm path (\S+)$/.exec(line);
  const launcher = /resolve-activity .* (\S+)$/.exec(line);
  if (line === 'getprop') {
    const props = {
      'ro.build.version.sdk': '36',
      'ro.build.version.release': '16',
      'ro.product.model': 'Fake Phone',
      'ro.product.manufacturer': 'Acme',
      ...device.props,
    };
    if (booted(device)) props['sys.boot_completed'] = '1';
    if (device.avd) props['ro.boot.qemu.avd_name'] = device.avd;
    return say(
      Object.entries(props)
        .map(([key, value]) => `[${key}]: [${value}]`)
        .join('\n'),
    );
  }
  if (line === 'getprop ro.product.cpu.abilist') return say(device.abis ?? 'x86_64');
  if (line === 'getprop sys.boot_completed') return say(booted(device) ? '1' : '');
  if (line === 'pm path android')
    return servicesUp(device)
      ? say('package:/system/framework/framework-res.apk')
      : die("cmd: Can't find service: package", 20);
  if (path)
    return packages.includes(path[1]) ? say(`package:/data/app/${path[1]}/base.apk`) : process.exit(1);
  if (line.startsWith('pm list packages'))
    return say(
      packages.map((name) => `package:${name} versionCode:1 uid:${device.packages[name].uid}`).join('\n'),
    );
  if (line.startsWith('pm clear ')) return say('Success');
  if (line.startsWith('id -nu')) return say('u0_a100');
  if (line === 'date +%s') return say('1797991976');
  if (line.startsWith('ps -A'))
    return say(`  PID NAME\n${packages.map((name, index) => ` ${100 + index} ${name}`).join('\n')}`);
  if (launcher) return say(`priority=0\n${launcher[1]}/.MainActivity`);
  if (line.startsWith('am start'))
    return say('Starting: Intent\nStatus: ok\nLaunchState: COLD\nTotalTime: 120\nComplete');
  if (line.startsWith('input ')) return;
  if (line.startsWith("trap '' HUP")) {
    // Touches that are sent while they happen.
    const log = (text) => appendFileSync(join(sdk, 'touches.log'), `${text}\n`);
    say('ready');
    let last;
    for await (const event of createInterface({ input: process.stdin })) {
      if (device.touch === 'refused') {
        say('java.lang.SecurityException: Injecting input events requires INJECT_EVENTS');
        continue;
      }
      log(event);
      last = /^(?:DOWN|MOVE) (.*)/.exec(event)?.[1];
      say('ok');
    }
    if (last) log(`CANCEL ${last}`);
    return;
  }
  const display = () => {
    const { asleep, rotated } = read().devices.find(({ serial }) => serial === device.serial) ?? {};
    const size = rotated ? '2340x1080' : '1080x2340';
    return `  mWakefulness=${asleep ? 'Dozing' : 'Awake'}\n    init=1080x2340 440dpi cur=${size} app=${size}`;
  };
  if (line.startsWith('dumpsys power')) return say(display());
  if (line.startsWith('while echo "$(dumpsys power')) {
    for (;;) {
      say(`${display()}\n--`);
      await sleep(50);
    }
  }
  if (line.startsWith('screenrecord --help')) {
    const limit = device.recorder === 'old' ? '' : ' Set to 0\n    to remove the time limit.';
    return say(`Options:\n--time-limit TIME\n    Set the maximum recording time, in seconds.${limit}`);
  }
  const recording = /exec screenrecord --time-limit (\d+) (\S+)/.exec(line);
  if (recording) {
    say(process.pid);
    if (device.recorder === 'fails') {
      say('ERROR: unable to create video/avc codec instance');
      process.exit(1);
    }
    const finish = () => {
      if (device.recorder === 'slow') process.exit(0);
      mkdirSync(temporary, { recursive: true });
      writeFileSync(local(recording[2]), video(device.recorder !== 'incomplete'));
      process.exit(0);
    };
    process.on('SIGINT', finish);
    // Seconds are shorter here.
    await sleep(Number(recording[1]) * 10 || 60_000);
    return finish();
  }
  const signalled = /^kill -(INT|0) (\d+)/.exec(line);
  if (signalled) {
    try {
      process.kill(Number(signalled[2]), signalled[1] === '0' ? 0 : 'SIGINT');
      if (signalled[1] === '0') say('running');
    } catch {}
    return;
  }
  if (line.includes('uiautomator dump')) {
    // One screen for each time it is asked, and the last from then on.
    const asked = readFileSync(join(sdk, 'calls.log'), 'utf8').split('uiautomator dump').length - 1;
    return say(device.ui[Math.min(asked, device.ui.length) - 1]);
  }
  die(`/system/bin/sh: ${line}: inaccessible or not found`, 127);
}

async function adb() {
  const { adb: mode } = read();
  if (args[0] === 'start-server')
    return mode === 'no-server'
      ? die('error: cannot connect to daemon at tcp:5037: Connection refused')
      : undefined;
  if (args[0] === 'version') return say('Android Debug Bridge version 1.0.41\nVersion 37.0.3-1');
  if (args[0] === 'devices')
    return mode === 'garbage'
      ? say('\u0000\u0001 nonsense \n\n???')
      : say(`List of devices attached\n${table()}`);
  const { network } = read();
  const wireless = (serial) => ({ ...network.device, serial, state: 'device' });
  if (args[0] === 'connect') {
    if (network?.address !== args[1]) return say(`failed to connect to '${args[1]}': Connection refused`);
    if (read().devices.some(({ serial }) => serial === args[1]))
      return say(`already connected to ${args[1]}`);
    update((state) => state.devices.push(wireless(args[1])));
    return say(`connected to ${args[1]}`);
  }
  if (args[0] === 'disconnect') {
    if (!read().devices.some(({ serial }) => serial === args[1])) die(`error: no such device '${args[1]}'`);
    update((state) => {
      state.devices = state.devices.filter(({ serial }) => serial !== args[1]);
    });
    return say(`disconnected ${args[1]}`);
  }
  if (args[0] === 'mdns')
    return say(
      `List of discovered mdns services\n${network ? `${network.name}\t_adb-tls-connect._tcp\t${network.address}` : ''}`,
    );
  if (args[0] === 'pair') {
    const code = readFileSync(0, 'utf8').trim();
    if (code !== '123456') die('Failed: Wrong password');
    // As the real server does, connects to it by itself.
    if (network?.discovered)
      update((state) => state.devices.push(wireless(`${network.name}._adb-tls-connect._tcp`)));
    return say(
      `Enter pairing code: Successfully paired to ${args[1]}${network ? ` [guid=${network.name}]` : ''}`,
    );
  }
  if (args[0] === 'track-devices') {
    let last;
    for (;;) {
      const text = table();
      if (text !== last) process.stdout.write(Buffer.byteLength(text).toString(16).padStart(4, '0') + text);
      last = text;
      await sleep(50);
    }
  }
  if (args[2] === 'forward' && args[3] === '--list')
    return say(
      read()
        .devices.flatMap(({ serial, forward = [] }) => forward.map((rule) => `${serial} ${rule.join(' ')}\n`))
        .join(''),
    );
  const [, serial, command, ...rest] = args;
  const device = read().devices.find((entry) => entry.serial === serial);
  if (!device) die(`adb: device '${serial}' not found`);
  if (command === 'emu') {
    if (rest[1] === 'snapshot') {
      const directory = join(process.env.HOME, '.android/avd', `${device.avd}.avd`, 'snapshots', rest[3]);
      if (device.snapshots === 'fail') return say("KO: Device 'cache' does not support snapshots");
      if (rest[2] === 'save') {
        mkdirSync(directory, { recursive: true });
        for (const name of ['snapshot.pb', 'ram.bin']) writeFileSync(join(directory, name), 'x');
      }
      if (rest[2] === 'delete') rmSync(directory, { recursive: true });
      return say('OK');
    }
    if (rest[0] === 'avd') return say(`${device.avd}\nOK`);
    update((state) => {
      state.devices = state.devices.filter((entry) => entry.serial !== serial);
    });
    return say('OK: killing emulator, bye bye');
  }
  const state = adbState(device);
  if (state === 'unauthorized')
    die("adb: device unauthorized.\nThis adb server's $ADB_VENDOR_KEYS is not set");
  if (state === 'offline') die('adb: device offline');
  if (command === 'shell') return shell(device, rest.join(' '));
  if (command === 'forward' || command === 'reverse') {
    const rules = device[command] ?? [];
    if (rest[0] === '--list') return say(rules.map((rule) => `host-1 ${rule.join(' ')}\n`).join(''));
    if (rest[0] === '--remove') rest.shift();
    else if (rest[0] === 'tcp:80') die('adb: error: cannot bind listener: Permission denied');
    const change = (state) => {
      const target = state.devices.find((entry) => entry.serial === serial);
      const others = rules.filter(([listen]) => listen !== rest[0]);
      target[command] = rest.length === 2 ? [...others, rest] : others;
    };
    if (rest[0] === 'tcp:0') {
      rest[0] = 'tcp:40123';
      say('40123');
    }
    return update(change);
  }
  if (command === 'push' || command === 'pull') {
    const [from, to] = rest.map(local);
    if (device.transfer === 'fails') {
      writeFileSync(to, 'half');
      die(`adb: error: failed to copy '${rest[0]}' to '${rest[1]}': No space left on device`);
    }
    cpSync(from, to, { recursive: true });
    return say(`${basename(from)}: 1 file ${command}ed, 0 skipped. 1.0 MB/s (3 bytes in 0.003s)`);
  }
  if (command === 'exec-out' && rest[0].startsWith('screenrecord --output-format=h264')) {
    if (device.recorder === 'fails' || (device.recorder === 'picky' && rest[0].includes('--size'))) {
      process.stdout.write('ERROR: unable to configure video/avc codec\n');
      return;
    }
    process.stdout.write(readFileSync(join(sdk, 'screen.h264')));
    return sleep(60_000);
  }
  if (command === 'exec-out') {
    const png = readFileSync(join(sdk, 'screenshot.png'));
    return void process.stdout.write(device.screen === 'truncated' ? png.subarray(0, 500) : png);
  }
  if (command === 'install' || command === 'install-multiple') {
    if (device.installFailure) die(`adb: failed to install app.apk: Failure [${device.installFailure}]`);
    return say('Performing Streamed Install\nSuccess');
  }
  if (command === 'uninstall') {
    update((state) => {
      delete state.devices.find((entry) => entry.serial === serial).packages[rest.at(-1)];
    });
    return say('Success');
  }
  if (command === 'logcat') {
    process.stdout.write(readFileSync(join(sdk, 'logcat.txt')));
    if (rest.includes('-d')) return;
    if (device.logcat === 'dies') die('error: device offline');
    for (let count = 0; ; count++) {
      await sleep(20);
      say(`         179799${2000 + count}.000 10130  2438  2438 I MacaronFixture: tick ${count}`);
    }
  }
  die(`adb: unknown command ${command}`);
}

async function emulator() {
  const { emulator: mode = {} } = read();
  if (args[0] === '-accel-check') {
    say('accel:\n0\nKVM (version 12) is installed and usable.\naccel');
    return;
  }
  const value = (flag) => args[args.indexOf(flag) + 1];
  const avd = value('-avd');
  const port = Number(value('-port'));
  if (mode.exit) {
    say(mode.exit);
    process.exit(1);
  }
  const listen = (number) =>
    new Promise((resolve, reject) =>
      createServer().once('error', reject).listen(number, '127.0.0.1', resolve),
    );
  await listen(port).catch(() => die('FATAL        | port in use'));
  const lock = join(process.env.HOME, '.android/avd', `${avd}.avd`, 'hardware-qemu.ini.lock');
  writeFileSync(lock, String(process.pid));
  // Like the real emulator, leaves its lock file behind.
  const quit = () => process.exit(0);
  process.on('SIGTERM', () => {
    update((state) => {
      state.devices = state.devices.filter((entry) => entry.pid !== process.pid);
    });
    quit();
  });
  const now = Date.now();
  update((state) => {
    state.devices.push({
      serial: `emulator-${port}`,
      state: 'device',
      avd,
      pid: process.pid,
      args,
      adbAt: now + (mode.adbAfter ?? 50),
      bootAt: now + (mode.bootAfter ?? 300),
      servicesAt: now + (mode.servicesAfter ?? 600),
      packages: {},
    });
  });
  if (mode.dieAfter)
    setTimeout(() => {
      say('FATAL        | gfxstream crashed');
      process.kill(process.pid, 'SIGTERM');
    }, mode.dieAfter);
  for (;;) {
    await sleep(50);
    if (!read().devices.some((entry) => entry.pid === process.pid)) {
      // Real emulators vanish from adb some time before they have finished shutting down.
      await sleep(200);
      quit();
    }
  }
}

function avdmanager() {
  if (args[0] === 'list') return say(readFileSync(join(sdk, 'avdmanager-devices.txt'), 'utf8'));
  const home = join(process.env.HOME, '.android/avd');
  const name = args[args.indexOf('--name') + 1];
  if (args[0] === 'delete') {
    rmSync(join(home, `${name}.avd`), { recursive: true });
    return rmSync(join(home, `${name}.ini`));
  }
  const image = args[args.indexOf('--package') + 1];
  const profile = args[args.indexOf('--device') + 1];
  if (profile === 'nope') die('Error: Invalid --device value\nnull');
  mkdirSync(join(home, `${name}.avd`), { recursive: true });
  writeFileSync(
    join(home, `${name}.ini`),
    `path=${join(home, `${name}.avd`)}\npath.rel=avd/${name}.avd\ntarget=android-36\n`,
  );
  const config = `abi.type=x86_64\nhw.device.name=${profile}\nhw.ramSize=2G\nimage.sysdir.1=${image.replaceAll(';', '/')}/\ntag.id=google_apis\n`;
  writeFileSync(join(home, `${name}.avd`, 'config.ini'), config);
}

function android() {
  const [action, ...names] = args.slice(args.indexOf('sdk') + 1);
  if (action === 'list') return say(readFileSync(join(sdk, 'android-sdk-list.txt'), 'utf8'));
  if (action === 'remove') {
    for (const name of names) rmSync(join(sdk, name), { recursive: true });
    return;
  }
  for (const [index, name] of names.entries()) {
    say(`Unzipping ${name}... [####      ] ${(index + 1) * 50}% (1 MB/2 MB) ETA: -----`);
    if (read().install === 'fails') die('Error: connection reset');
    if (read().install === 'incomplete') continue;
    mkdirSync(join(sdk, name), { recursive: true });
    const revision = action === 'update' ? 2 : 1;
    writeFileSync(join(sdk, name, 'source.properties'), `Pkg.Revision=${revision}\nPkg.Desc=Fake\n`);
  }
}

/** Plays the Gradle wrapper of a project, whose answers are the files in its "gradle-fake" directory. */
async function gradlew() {
  const answers = join(process.cwd(), 'gradle-fake');
  const task = args.find((argument) => argument.startsWith(':')) ?? args.at(-1);
  appendFileSync(
    join(sdk, 'gradle.log'),
    `${JSON.stringify({ task, args, java: process.env.JAVA_HOME, serial: process.env.ANDROID_SERIAL })}\n`,
  );
  if (task === ':macaronModel') {
    const model = readFileSync(join(answers, 'model.json'), 'utf8');
    return say(`> Configure project :app\nMACARON-MODEL ${model.replaceAll('$ROOT', process.cwd())}\n`);
  }
  say(`> Task ${task}`);
  if (args.includes('-Pslow')) {
    writeFileSync(join(sdk, 'gradle.pid'), String(process.pid));
    await sleep(60_000);
  }
  // What the task creates, and what it prints when it fails.
  const outputs = join(answers, task.split(':').at(-1));
  if (existsSync(`${outputs}.wait`)) await sleep(Number(readFileSync(`${outputs}.wait`, 'utf8')));
  if (existsSync(outputs)) cpSync(outputs, join(process.cwd(), 'app/build'), { recursive: true });
  if (existsSync(`${outputs}.txt`)) die(readFileSync(`${outputs}.txt`, 'utf8'));
  say('BUILD SUCCESSFUL in 1s');
}

if (!existsSync(statePath)) die('state.json is missing');
/** Writes down which adb it was told to use. */
function scrcpy() {
  writeFileSync(join(sdk, 'scrcpy-adb.txt'), process.env.ADB ?? '');
  if (args.includes('--fail')) {
    say('INFO: starting');
    die('ERROR: Could not find any ADB device');
  }
  return sleep(args.includes('--stay') ? 60_000 : 0);
}

await { adb, emulator, avdmanager, android, gradlew, scrcpy }[tool]();
