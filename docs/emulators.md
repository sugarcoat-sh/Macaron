# Emulators

Macaron manages the same virtual devices as Android Studio. What you create in one appears in the other.

## Creating

```bash
macaron emulator create                                       # asks
macaron emulator create pixel-9 --profile pixel_9 --api 36
macaron emulator create big --profile pixel_tablet --ram 4096 --cores 4 --storage 16384
```

`macaron emulator profiles` lists phones, tablets, watches and TVs. An emulator needs a *system image*, which is the Android it runs.
Macaron picks the newest one that is installed and matches the processor of your computer. To get others:

```bash
macaron sdk search system-images
macaron sdk install "system-images;android-35;google_apis;arm64-v8a"      # x86_64 on Intel and AMD
```

| Kind of image | Contains |
| --- | --- |
| `default` | Android alone |
| `google_apis` | Google Play services. The usual choice |
| `google_apis_playstore` | The Play Store too. Behaves like a phone from a shop, so there is no root access |

## Starting

```bash
macaron emulator start pixel-9 --wait     # returns once apps can be installed
macaron emulator start pixel-9 --headless # no window
macaron run --emulator pixel-9            # starts it if needed, then your app
```

The emulator keeps running when the terminal closes. `macaron emulator stop pixel-9` ends it. An emulator that is running already is
used as it is.

`--wait` is worth using in scripts: an emulator is listed as connected long before Android can install anything. Macaron waits for
the package manager and the other services, not only for the boot animation to end. It gives up after five minutes, or
`--timeout`.

## Prepared states

```bash
macaron emulator snapshot save pixel-9 logged-in
macaron emulator snapshot load pixel-9 logged-in      # back to that moment, within seconds
macaron emulator start pixel-9 --snapshot logged-in
```

A snapshot has the memory, apps and data. That makes it a fast way to begin every test in the same place. A snapshot may stop working
when the emulator or its configuration is updated.

## Changing and copying

```bash
macaron emulator configure pixel-9 --ram 4096         # keeps apps and data
macaron emulator clone pixel-9 pixel-9-b              # the same hardware, without the apps
macaron emulator reset pixel-9                        # like new
macaron emulator delete pixel-9
```

`reset` and `delete` say what will be lost, and ask first.

## Slow, or not starting

Emulators need the virtualisation of your processor. `macaron doctor` says whether it is available:

- **Linux**: `/dev/kvm` has to exist and be accessible to you, usually by joining the group: `sudo usermod -aG kvm "$USER"`. If it
  does not exist, enable virtualisation in the firmware of the computer.
- **macOS**: works out of the box. On Apple silicon, use `arm64-v8a` images.
- **Windows**: turn on **Windows Hypervisor Platform** in *Turn Windows features on or off*.
- **Virtual machines and most CI**: only with nested virtualisation.

Without it, `--acceleration off` works, but booting takes many minutes. Add `--timeout 15m`.

If an emulator hangs while booting, `macaron emulator start pixel-9 --cold-boot` ignores the state it saved when it was last stopped. If
that does not help, the error message names the log of the emulator.
