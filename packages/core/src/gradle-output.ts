import type { BuildProblem, TestFailure } from './models.ts';

const PATH = String.raw`((?:/?[A-Za-z]:)?[^:\s][^:\r\n]*\.\w+)`;

/** Compilers and resource tools each have their own way to say where an error is. */
const PROBLEMS: readonly RegExp[] = [
  // Kotlin: e: file:///app/Main.kt:12:5 Unresolved reference 'x'.
  new RegExp(String.raw`^\s*e: (?:file://)?${PATH}:(\d+):(?:(\d+):?)? (.*)$`),
  // Android resources: ERROR: /app/AndroidManifest.xml:3:5-10:19: AAPT: error: resource mipmap/x not found.
  new RegExp(String.raw`^\s*ERROR: ?${PATH}:(\d+):(?:(\d+)(?:-[\d:]+)?:)? (?:AAPT: error: )?(.*)$`),
  // Java and C++: /app/Main.java:16: error: cannot find symbol
  new RegExp(String.raw`^\s*${PATH}:(\d+):(?:(\d+):)? (?:fatal )?error: (.*)$`),
];

/** Collects the errors that point at a line of source code. Gradle prints most of them twice. */
export function parseBuildProblems(output: string): BuildProblem[] {
  const problems = new Map<string, BuildProblem>();
  let last: BuildProblem | undefined;
  for (const line of output.split(/\r?\n/)) {
    // javac names the missing symbol a few lines below the error itself.
    const symbol = /^\s*symbol: +(.+)$/.exec(line)?.[1];
    if (symbol && last?.message === 'cannot find symbol') last.message += `: ${symbol}`;
    for (const pattern of PROBLEMS) {
      const match = pattern.exec(line);
      if (!match?.[1] || !match[4]) continue;
      const file = match[1].replace(/^\/([A-Za-z]:)/, '$1');
      const problem = {
        file,
        line: Number(match[2]),
        column: match[3] === undefined ? null : Number(match[3]),
        message: match[4].trim(),
      };
      const key = `${file}:${problem.line}:${problem.message}`;
      last = problems.get(key) ?? problem;
      problems.set(key, last);
      break;
    }
  }
  return [...problems.values()];
}

/** The reasons Gradle gives under "What went wrong", without the wrapping it adds around them. */
export function parseWhatWentWrong(output: string): string[] {
  const blocks = output.matchAll(
    /^\* What went wrong:\r?\n([\s\S]*?)(?=^\* (?:Try|Exception is|Where):|^BUILD FAILED|(?![\s\S]))/gm,
  );
  return [...blocks].map(([, block = '']) =>
    block
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:> )?/, '').trimEnd())
      .filter((line) => line !== '' && !/^A failure occurred while executing /.test(line))
      .map((line) => line.replace(/ \(registered by plugin '[^']*'\)/, ''))
      .join('\n'),
  );
}

/** Known causes with a fix that Gradle itself does not suggest. */
export function adviseOnBuildFailure(output: string): string | undefined {
  if (/SDK location not found/.test(output)) return 'Install the Android SDK with "macaron setup".';
  if (/licen[cs]es have not been accepted/.test(output)) {
    const names = [...output.matchAll(/^\s*((?:platforms|build-tools|ndk|cmake|platform-tools)[;\w.-]*) /gm)];
    const packages = [...new Set(names.map((match) => `"${match[1]}"`))].join(' ');
    return packages
      ? `Install what is missing: macaron sdk install ${packages}`
      : 'Install the missing SDK packages with "macaron sdk install".';
  }
  const java =
    /invalid source release: (\d+)|release version (\d+) not supported|requires Java (\d+) to run/.exec(
      output,
    );
  if (java) {
    const version = java[1] ?? java[2] ?? java[3];
    return `This project needs Java ${version}. Install it and switch to it with: macaron java install ${version} --use`;
  }
  if (/Unsupported class file major version|incompatible with the Java/.test(output)) {
    return 'This Gradle or Android Gradle Plugin needs another Java version. See "macaron java list" and "macaron java install".';
  }
  if (
    /Could not (?:GET|HEAD|resolve host)|UnknownHostException|Connection (?:refused|timed out)|Network is unreachable/.test(
      output,
    )
  ) {
    return 'Check your network connection.';
  }
  if (/Java heap space|OutOfMemoryError|GC overhead limit/.test(output)) {
    return 'Give Gradle more memory with org.gradle.jvmargs in gradle.properties, such as -Xmx4g.';
  }
  return undefined;
}

/** What Gradle is doing, read from a line of `--console=plain` output. */
export function parseGradleProgress(line: string): string | undefined {
  const task = /^> (?:Task|Transform|Configure project) (\S+)/.exec(line);
  if (task?.[1]) return line.startsWith('> Configure') ? `Configuring ${task[1]}` : task[1];
  if (/^Starting a Gradle Daemon/.test(line)) return 'Starting Gradle';
  return /^Downloading (https?:\S+)/.test(line) ? 'Downloading Gradle' : undefined;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(?:#x([\da-fA-F]+)|#(\d+)|(\w+));/g, (entity, hex, decimal, name) => {
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    if (decimal) return String.fromCodePoint(Number(decimal));
    return ENTITIES[name] ?? entity;
  });
}

export interface TestReport {
  total: number;
  failed: number;
  skipped: number;
  failures: TestFailure[];
}

/** Reads a JUnit XML report as Gradle and the Android test runner write it. */
export function parseTestReport(xml: string): TestReport {
  const report: TestReport = { total: 0, failed: 0, skipped: 0, failures: [] };
  const attribute = (text: string, name: string) =>
    decodeXml(new RegExp(`\\s${name}="([^"]*)"`).exec(text)?.[1] ?? '');
  for (const [, attributes = '', body = ''] of xml.matchAll(
    /<testcase((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/testcase>)/g,
  )) {
    report.total++;
    if (/<skipped\b/.test(body)) report.skipped++;
    const failure =
      /<(?:failure|error)((?:\s+[\w:.-]+="[^"]*")*)\s*(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body);
    if (!failure) continue;
    report.failed++;
    const text = (failure[2] ?? '').replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1');
    const trace = decodeXml(text).trim();
    report.failures.push({
      className: attribute(attributes, 'classname'),
      name: attribute(attributes, 'name'),
      message: attribute(failure[1] ?? '', 'message') || (trace.split('\n')[0] ?? ''),
      trace,
    });
  }
  return report;
}
