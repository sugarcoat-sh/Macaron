/**
 * Prints a Homebrew formula for a release: node scripts/homebrew.ts 0.2.0 SHA256SUMS > macaron.rb
 */
import { readFileSync } from 'node:fs';

const [version = '', sums = ''] = process.argv.slice(2);
if (!version || !sums) {
  console.error('Usage: node scripts/homebrew.ts <version> <SHA256SUMS>');
  process.exit(2);
}
const checksums = new Map(
  readFileSync(sums, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(/\s+\*?/, 2).toReversed() as [string, string]),
);

const source = (platform: string): string => {
  const file = `macaron-${platform}.tar.gz`;
  const checksum = checksums.get(file);
  if (!checksum) throw new Error(`${sums} does not list ${file}.`);
  return `      url "https://github.com/sugarcoat-sh/Macaron/releases/download/v${version}/${file}"
      sha256 "${checksum}"`;
};
const forProcessor = (name: string, platform: string): string => `    on_${name} do
${source(platform)}
    end`;

console.log(`class Macaron < Formula
  desc "Android development, made sweet"
  homepage "https://github.com/sugarcoat-sh/Macaron"
  version "${version}"
  license "MIT"

  on_macos do
${forProcessor('arm', 'macos-arm64')}
${forProcessor('intel', 'macos-x64')}
  end

  on_linux do
    depends_on arch: :x86_64
${forProcessor('intel', 'linux-x64')}
  end

  def install
    bin.install "macaron"
    generate_completions_from_executable(bin/"macaron", "completion", "script")
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/macaron --version")
  end
end`);
