# Releasing Macaron

For maintainers.

```bash
node scripts/version.ts 0.2.0         # sets it everywhere
git commit -am "Release 0.2.0" && git tag v0.2.0 && git push origin main v0.2.0
```

The tag starts [`release.yml`](../.github/workflows/release.yml). It builds everything on each system, tries it, and makes a **draft**
release. Nobody sees that until you look through it and publish it on GitHub. The files of a draft can be downloaded and tried first.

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

Without these settings everything is built all the same, but macOS and Windows warn people who download it.

> The signing steps have never run, as there are no certificates yet. Expect to have to fix something the first time, and use a run
> started by hand for that.

**macOS**, as repository secrets. Needs a membership of the Apple Developer Program.

| Secret | |
| --- | --- |
| `APPLE_CERTIFICATE` | A *Developer ID Application* certificate with its key, exported as `.p12`, in Base64 |
| `APPLE_CERTIFICATE_PASSWORD` | The password of that file |
| `APPLE_API_KEY_CONTENT` | The `.p8` file of an App Store Connect API key with the role Developer. For notarisation |
| `APPLE_API_KEY`, `APPLE_API_ISSUER` | Its key ID, and the issuer ID above the list of keys |

The application, the `macaron` in it and the standalone one are signed with the hardened runtime. The only exception they ask for is
[compiling code at run time](../packages/desktop/src-tauri/entitlements.plist), which JavaScript needs. The application and its image are
notarised and stapled. The standalone file is notarised too, but a ticket cannot be attached to a plain executable, so macOS looks it up
online.

**Windows**, with [Azure Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/):

| Setting | |
| --- | --- |
| Variables `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` | From the signing account |
| Secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | An app registration that may sign with that profile |

## npm

Publishing the GitHub release starts [`npm.yml`](../.github/workflows/npm.yml), which does nothing until you:

1. Own the `@sugarcoat.sh` scope on npm.
2. Publish both packages once by hand, `packages/core` first: `npm publish --workspace packages/core`.
3. Add this repository and `npm.yml`, with the environment `npm`, as a trusted publisher of both packages.
4. Create the environment `npm` in the settings of the repository. You can require an approval there.
5. Set the repository variable `PUBLISH_NPM` to `true`.

There is no npm token to keep.

## Homebrew

A tap is a repository named `homebrew-tap`. Copy `macaron.rb` from the release to its `Formula` directory. With one at
`sugarcoat-sh/homebrew-tap`, people install Macaron with `brew install sugarcoat-sh/tap/macaron`.

## A domain

`https://macaron.sh/install` or any other address only has to redirect to
`https://raw.githubusercontent.com/sugarcoat-sh/Macaron/main/scripts/install.sh`.
