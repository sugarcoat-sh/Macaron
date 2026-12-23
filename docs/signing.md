# Signing

Android installs only signed apps, and updates an app only with a file signed by the same key. `macaron build --release` leaves
signing to you, unless the Gradle project is set up to do it.

```bash
macaron key create release --purpose app-signing --owner "Ada Lovelace"
macaron key backup release /media/usb/release.p12
macaron build --release
macaron sign app/build/outputs/apk/release/app-release-unsigned.apk --key release
```

The signed copy is `app-release-signed.apk`, next to the original, which stays as it is. Macaron verifies the copy before giving it
that name, so a file that exists is a file that works.

## Which kind of key

| Kind | Signs | If you lose it |
| --- | --- | --- |
| `app-signing` | What users install: from your website, F-Droid, or another store that does not sign for you | The app can never be updated again |
| `upload` | Bundles you upload to Google Play, which replaces the signature with that of its own key | Google can register a new one |
| `debug` | Development builds. Its password is public, and every computer makes its own | Nothing: a new one is made. Reinstall the app |

Macaron shows the kind of each key in `macaron key list`, and says so when you sign something users cannot use, such as an APK with an
upload key.

Apps signed with different keys cannot replace each other on a device. If `app install` fails with
`INSTALL_FAILED_UPDATE_INCOMPATIBLE`, that is why.

## Google Play

New apps on Google Play are uploaded as App Bundles, and Google signs what users get (Play App Signing).

```bash
macaron key create upload --purpose upload --owner "Acme"
macaron build --release --format aab
macaron sign app/build/outputs/bundle/release/app-release.aab --key upload
```

Then [publish it](publishing.md). The first bundle you upload registers the key. If you lose it, create another, write its public certificate to a file with
`macaron key export upload upload_certificate.pem`, and request a reset of the upload key in the Play Console, under
**App integrity**.

Firebase, Google Sign-In and app links ask for the fingerprint of the key that signs *what users have*. For apps from Google Play
that is not your upload key, but the one shown in the Play Console. For debug builds, use `macaron key info debug`.

## Existing keys

```bash
macaron key import my-release-key.jks --name release --purpose app-signing
```

This copies the keystore as it is, JKS or PKCS12, and leaves the original alone. If it holds several keys, choose one with
`--alias`.

## Where keys and passwords are

Keystores are in the `keys` directory of the [configuration directory](configuration.md#what-macaron-stores), readable only by you.
**Deleting that directory deletes your keys.** Make a backup with `macaron key backup`, and keep the password somewhere
else: one is useless without the other.

Macaron finds the password of a key in the first of these:

1. `MACARON_KEYSTORE_PASSWORD`, and `MACARON_KEY_PASSWORD` if a JKS key has a password of its own
2. The credential store of the operating system, if you put it there with `--remember` or `macaron key remember`
3. A prompt

The credential store is the Keychain on macOS, the Credential Manager on Windows, and on Linux the keyring of the desktop, for which
`secret-tool` has to be installed (`libsecret-tools` on Debian and Ubuntu). If there is none, Macaron says so and stores nothing. It
never writes a password to a file, and there is no option that takes one, as other programs can read the arguments of a
command.

The credential store protects passwords from other people and from someone who takes your disk, not from other programs that you run
yourself. For a key that matters more than the typing it saves, leave it out.

## What Macaron refuses

- Writing over a key, or over a file that exists. For files, `--overwrite` allows it.
- Signing a file that is signed already. `--replace-signature` allows it, and drops the old signature.
- Signing with an expired certificate, or with an unspecified key. It never creates a key because one is missing.
- Deleting a key without a confirmation or `--yes`.

## Checking a file

```bash
macaron sign info app.apk        # by whom, with which schemes, and whether it is aligned for 16 KB pages
macaron sign verify app.apk      # the same as an exit code, for scripts
```

APKs are signed with the schemes that their `minSdk` calls for, usually v2 and v3. App Bundles have a JAR signature, which is what
Google Play expects.

## Signing in CI

Keep the keystore and its password as secrets of the CI service. The keystore is binary, so encode it first:

```bash
base64 < release.p12 | tr -d '\n'
```

With GitHub Actions, and the secrets `KEYSTORE` and `KEYSTORE_PASSWORD`:

```yaml
name: Release build
on:
  push:
    tags: ['v*']
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    environment: release # lets you require an approval, and limit which branches and tags get the secrets
    steps:
      - uses: actions/checkout@v4
      # Install Macaron here. It is not published yet: see the README for building it.
      - run: macaron build --release --format aab
      - name: Sign
        env:
          KEYSTORE: ${{ secrets.KEYSTORE }}
          MACARON_KEYSTORE_PASSWORD: ${{ secrets.KEYSTORE_PASSWORD }}
        run: |
          trap 'rm -f "$RUNNER_TEMP/release.p12"' EXIT
          printf %s "$KEYSTORE" | base64 --decode > "$RUNNER_TEMP/release.p12"
          macaron sign app/build/outputs/bundle/release/app-release.aab \
            --keystore "$RUNNER_TEMP/release.p12" --output app-release.aab --non-interactive
      - uses: actions/upload-artifact@v4
        with:
          name: app
          path: app-release.aab
```

`--keystore` uses the key without importing it. Only the signing step gets the secrets, so the build, and everything it downloads,
never sees them. Do not run this for pull requests: whoever can change the workflow can read the secrets.

## From code

```ts
const { signature } = await macaron.signing.sign('app-release-unsigned.apk', {
  key: 'release',
  askPasswords: async ({ what }) => ({ keystore: await askSomehow(`Password of ${what}`) }),
});
console.log(signature.file, signature.certificates[0]?.sha256);
```

`askPasswords` is called only when the password is neither in the environment nor in the credential store. Without it, `sign` fails
with `PASSWORD_REQUIRED`.
