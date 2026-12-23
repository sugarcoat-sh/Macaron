# Continuous integration

`--json` and `--non-interactive` never ask anything. Commands that change or delete something need `--yes`, and the exit code is 0
only if everything worked.

## Building and testing

GitHub's Linux runners come with the Android SDK, so there is nothing to set up:

```yaml
name: Android
on: [push, pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with: { distribution: temurin, java-version: 21 }
      - run: curl -fsSL https://raw.githubusercontent.com/sugarcoat-sh/Macaron/main/scripts/install.sh | sh
        env:
          MACARON_VERSION: 0.0.1 # the same one each time
      - run: echo "$HOME/.local/bin" >> "$GITHUB_PATH"
      - run: macaron doctor --strict
      - run: macaron test
      - run: macaron build --release --format aab
```

This works once [version 0.0.1 is released](getting-started.md#install).

## On an emulator

```yaml
      - name: Allow access to KVM
        run: |
          echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules
          sudo udevadm control --reload-rules
          sudo udevadm trigger --name-match=kvm
      - run: macaron sdk install emulator "$IMAGE" --accept-licenses
      - run: macaron emulator create ci --image "$IMAGE"
      - run: macaron emulator start ci --headless --wait --timeout 10m
      - run: macaron test --connected --device ci
      - if: failure()
        run: macaron screenshot failure.png && macaron logs --level warning > failure.txt
```

with `IMAGE: system-images;android-35;default;x86_64` in `env`. `--accept-licenses` says that you accept Google's
[licence agreement](https://developer.android.com/studio/terms).

## On an empty machine

`macaron setup --accept-licenses --yes` installs Java and the SDK. Add `--emulator no` if you only build. Caching the directory that
`macaron sdk info --json` reports saves most of the time.

## Signing and publishing

[Signing in CI](signing.md#signing-in-ci) shows a workflow that keeps the key away from the build, and
[Publishing in CI](publishing.md#in-ci) how to release the result to testers.

## Reading results

```bash
macaron build --json | jq -r '.build.artifacts[].path'
macaron test --json | jq -r '.error.details.failures[]?.name'
```

Errors have a stable `code`, such as `BUILD_FAILED` or `NO_DEVICES`, listed in the [command reference](cli.md#error-codes).
`macaron schema` describes all output.
