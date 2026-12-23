# Releasing Macaron

For maintainers.

```bash
node scripts/version.ts 0.2.0         # sets it everywhere
git commit -am "Release 0.2.0" && git tag v0.2.0 && git push origin main v0.2.0
```

The tag starts [`release.yml`](../.github/workflows/release.yml). It builds everything on each system, tries it, and makes a **draft**
release. Nobody sees that until you look through it and publish it on GitHub. Leave *Set as a pre-release* off,
as `install.sh` only finds full releases unless it is given a version. The files of a draft can be downloaded and tried first.

Starting the workflow by hand builds the same files without making a release.

| File | For |
| --- | --- |
| `macaron-<system>-<arch>.tar.gz`, `.zip` | The command line tool, for `install.sh` and Homebrew |
| `Macaron-macos-<arch>.dmg` | The application |
| `Macaron-linux-<arch>.deb`, `.rpm`, `.AppImage` | The application. Needs WebKitGTK 4.1, which the packages depend on, and the AppImage contains |
| `Macaron-windows-x64-setup.exe` | The application. Installs WebView2 where it is missing |
| `SHA256SUMS`, `macaron.rb` | Checksums, and the Homebrew formula |

Each file is attested: `gh attestation verify <file> --repo sugarcoat-sh/Macaron` proves that this repository built it.

## Signing

The macOS builds are signed and notarised once the repository has these secrets, which have the same names as those of Patisserie. With
none of them everything is built all the same, but macOS refuses to open what people download until they allow it in its settings.

| Secret | |
| --- | --- |
| `APPLE_CERTIFICATE` | A *Developer ID Application* certificate with its key, exported from Keychain Access as `.p12`, in Base64: `base64 -i certificate.p12 \| pbcopy` |
| `APPLE_CERTIFICATE_PASSWORD` | The password you gave that file |
| `APPLE_ID` | The email address of the Apple account |
| `APPLE_PASSWORD` | An app-specific password of that account, from <https://account.apple.com> |

The team ID comes from the name of the certificate.

The application, the `macaron` in it and the standalone one are signed with the hardened runtime. The only exception they ask for is
[compiling code at run time](../packages/desktop/src-tauri/entitlements.plist), which JavaScript needs. The application and its image are
notarised and stapled. The standalone file is notarised too, but a ticket cannot be attached to a plain executable, so macOS looks it up
online.

The Windows builds are not signed, so SmartScreen warns people who download them.

## npm

Publishing the GitHub release starts [`npm.yml`](../.github/workflows/npm.yml), which publishes both packages. npm trusts that
workflow, in the environment `npm`, so there is no token to keep. If a release was missed, start the workflow by hand with its tag.

It only runs while the variable `PUBLISH_NPM` is `true`. That has to be a variable of the repository, not of the environment, as it
decides whether the job starts at all.

npm only trusts a workflow for packages that exist, so a new package needs a token for its first version:

1. Add the secret `NPM_BOOTSTRAP_TOKEN` to the environment `npm`: a granular access token that may stage packages in the scope
   `@sugarcoat.sh`.
2. Publish the GitHub release, and approve the package under *Staged Packages* on npmjs.com. If others need it, approve it first.
3. In the settings of the package, add this repository, `npm.yml` and the environment `npm` as a trusted publisher that may run
   `npm publish`. npm forgets a trusted publisher that does not publish within two days, so do this shortly before the next release.
4. Delete `NPM_BOOTSTRAP_TOKEN`, here and on npm.

## Homebrew

A tap is a repository named `homebrew-tap`. Copy `macaron.rb` from the release to its `Formula` directory. With one at
`sugarcoat-sh/homebrew-tap`, people install Macaron with `brew install sugarcoat-sh/tap/macaron`.

## A domain

`https://macaron.sh/install` or any other address only has to redirect to
`https://raw.githubusercontent.com/sugarcoat-sh/Macaron/main/scripts/install.sh`.
