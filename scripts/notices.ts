/** Collects the licences of everything that ends up in what is distributed, most of which require being passed on. */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface Component {
  name: string;
  version: string;
  /** As the package states it, such as `MIT OR Apache-2.0`. */
  license: string;
  texts: string[];
}

const LICENCE_FILE = /^(licen[cs]e|copying|notice|unlicense)/i;

function texts(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENCE_FILE.test(entry.name))
    .map((entry) => readFileSync(join(directory, entry.name), 'utf8').replaceAll('\r\n', '\n').trim());
}

/** The npm package in a directory. */
function npmPackage(directory: string): Component {
  const { name, version, license } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  return { name, version, license: license ?? 'unknown', texts: texts(directory) };
}

/** The npm packages that files belong to, apart from those of this repository. */
export function npmPackages(files: string[]): Component[] {
  const directories = files.flatMap((file) => {
    const path = resolve(file).replaceAll('\\', '/');
    return /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(path)?.[0] ?? [];
  });
  return [...new Set(directories)].map(npmPackage);
}

/** The packages that some need at run time, and those that these need. */
export function npmDependencies(names: string[], from: string): Component[] {
  const found = new Map<string, Component>();
  const visit = (name: string, base: string): void => {
    let parent = base;
    while (!existsSync(join(parent, 'node_modules', name, 'package.json'))) {
      if (dirname(parent) === parent) throw new Error(`${name} is not installed.`);
      parent = dirname(parent);
    }
    const directory = realpathSync(join(parent, 'node_modules', name));
    if (found.has(directory)) return;
    found.set(directory, npmPackage(directory));
    const { dependencies = {} } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(dependencies)) visit(dependency, directory);
  };
  for (const name of names) visit(name, from);
  return [...found.values()];
}

/** Node.js itself, whose licence also covers what it is made of. */
export function nodeRuntime(): Component {
  const directory = dirname(realpathSync(process.execPath));
  const file = [join(directory, 'LICENSE'), join(directory, '../LICENSE')].find(existsSync);
  return {
    name: 'Node.js',
    version: process.versions.node,
    license: 'MIT',
    texts: [
      file
        ? readFileSync(file, 'utf8').trim()
        : `See https://github.com/nodejs/node/blob/v${process.versions.node}/LICENSE`,
    ],
  };
}

interface CargoMetadata {
  packages: { id: string; name: string; version: string; license: string | null; manifest_path: string }[];
  resolve: {
    root: string;
    nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[];
  };
}

/** The crates that are compiled into a program, but not those that only help building it. */
export function crates(manifest: string, target: string): Component[] {
  const args = ['metadata', '--format-version', '1', '--locked', '--filter-platform', target];
  const output = execFileSync('cargo', [...args, '--manifest-path', manifest], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const { packages, resolve: graph } = JSON.parse(output) as CargoMetadata;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node.deps]));
  const reached = new Set<string>();
  const visit = (id: string): void => {
    if (reached.has(id)) return;
    reached.add(id);
    for (const { pkg, dep_kinds } of nodes.get(id) ?? [])
      if (dep_kinds.some(({ kind }) => kind === null)) visit(pkg);
  };
  visit(graph.root);
  return packages
    .filter(({ id }) => reached.has(id) && id !== graph.root)
    .map(({ name, version, license, manifest_path }) => ({
      name,
      version,
      license: license ?? 'unknown',
      texts: texts(dirname(manifest_path)),
    }));
}

/** Lists every component, then every text once, with the components it applies to. */
export function formatNotices(product: string, components: Component[]): string {
  const sorted = components.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const label = ({ name, version }: Component) => `${name} ${version}`;
  const byText = new Map<string, string[]>();
  for (const component of sorted) {
    for (const text of component.texts) byText.set(text, [...(byText.get(text) ?? []), label(component)]);
  }
  const rule = '='.repeat(80);
  return [
    `${product} contains the following software.\n`,
    ...sorted.map((component) => `${label(component)}: ${component.license}`),
    ...[...byText].map(([text, names]) => `\n${rule}\n${names.join(', ')}\n${rule}\n\n${text}`),
    '',
  ].join('\n');
}
