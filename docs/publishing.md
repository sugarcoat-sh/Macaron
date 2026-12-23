# Publishing to Google Play

```bash
macaron build --release --format aab
macaron sign app/build/outputs/bundle/release/app-release.aab --key upload
macaron publish app/build/outputs/bundle/release/app-release-signed.aab --notes "Faster start"
```

This releases the app to your internal testers. Whom it goes to is up to `--track`:

| Track | Who gets it |
| --- | --- |
| `internal` | Up to 100 testers. The default |
| `alpha` | Closed testing. Other closed tracks go by their own names |
| `beta` | Open testing: anyone who joins |
| `production` | Everybody |

> So far this was only tested against a simulated Google Play. Try it with `--validate-only` or the internal track first, and please
> [report](https://github.com/sugarcoat-sh/Macaron/issues) what does not work.

## What Macaron will not do

- Release anything without confirmation. In scripts, that is `--yes`. `--dry-run` shows what a command would do without contacting Google.
- Go to production, unless you name it.
- End a rollout or draft that is on the track. It fails with `ROLLOUT_ACTIVE`, unless you add `--replace`.
- Cancel a review that is going on, which Google's API does by default. It fails instead.
- Upload a file that is not signed, was changed after signing, or is signed with a debug key.
- Leave things half done. All changes are prepared first, checked by Google, and then take effect at once. If anything fails before that,
  nothing has changed.

## Setting up

The app has to exist in the [Play Console](https://play.google.com/console), and its first release has to be made there. For the rest,
Macaron acts as a service account, which is an account for programs:

1. In the [Google Cloud console](https://console.cloud.google.com), choose or create a project, and enable the
   [Google Play Android Developer API](https://console.cloud.google.com/apis/library/androidpublisher.googleapis.com) in it.
2. Under **IAM & Admin › Service accounts**, create a service account. It needs no roles there.
3. Open it, and under **Keys** add a key of type JSON. Your browser downloads the file.
4. In the Play Console, under **Users and permissions**, invite the email address of the service account. Give it access to this app only,
   with the permission to release to testing tracks, and to production only if it should. It can take a day until this works.
5. Tell Macaron where the file is:

   ```bash
   macaron config set play.credentials ~/keys/play.json
   macaron publish status com.example.app
   ```

Whoever has that file can release your app. Keep it out of the project, and readable only by you. Macaron reads it when it needs it, and
does not copy it.

## Testing first, then everybody

```bash
macaron publish app-release-signed.aab --notes-dir release-notes
macaron publish promote com.example.app --from internal --to production --rollout 10
macaron publish rollout com.example.app 50
macaron publish rollout com.example.app 100
```

`promote` releases the very file that was tested, with its notes. If there is a problem, `macaron publish rollout com.example.app --halt`
stops it from reaching more users. Those who have it keep it: Google Play has no way back, other than a release with a higher version
code. A rollout can be continued, but not made smaller.

`--notes-dir` takes a directory with a file for each language, such as `en-US.txt` and `de-DE.txt`, of up to 500 characters each.

`--draft` uploads a release for someone to look at and finish in the Play Console.

## In CI

Store the content of the key file as a secret, and pass it in `MACARON_PLAY_CREDENTIALS_JSON`. It then never touches the disk.

```yaml
- run: macaron publish app-release-signed.aab --track internal --yes
  env:
    MACARON_PLAY_CREDENTIALS_JSON: ${{ secrets.PLAY_CREDENTIALS }}
```

`--validate-only` uploads the file and has Google check the release, then discards it. [Signing in CI](signing.md) describes the step
before.

## If Google refuses

| Message | Cause |
| --- | --- |
| Version code has already been used | Raise `versionCode`. Uploaded ones cannot be used again, even if they were not released |
| The caller does not have permission | Step 4 above. New permissions can take a day |
| Package not found | The app has no release yet, or the service account no access to it |
| Changes cannot be sent for review automatically | Add `--hold-review`, then send them for review in the Play Console |
| Only releases with status draft may be created on draft app | The app itself was never published. Use `--draft`, or finish its setup in the Play Console |
