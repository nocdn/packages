# record

Record the primary Mac display, system audio, microphone, and mouse cursor from
a single npm command. The package bundles a headless native `Record.app`, so
runtime dependencies are only macOS 15+, Node.js, and npm.

## Install and run

Run without installing:

```bash
npx @nocdn/record
```

## Usage

```bash
npx @nocdn/record [what] [output] [options]
npx @nocdn/record                          # screen, internal audio, and mic
npx @nocdn/record --audio-only --internal  # only internal audio
npx @nocdn/record --only-mic               # only the microphone
npx @nocdn/record --both                   # internal audio and mic, no video
npx @nocdn/record --internal --mic mac     # the same, with that microphone
npx @nocdn/record --screen --internal      # screen with internal audio, no mic
npx @nocdn/record --window Safari --only-mic
npx @nocdn/record --video-only             # screen without sound
npx @nocdn/record --camera-only --mic      # camera with sound
npx @nocdn/record --region --for 30s --in 3
npx @nocdn/record talk.mp3                 # only sound, saved as ./talk.mp3
npx @nocdn/record mic 30s                  # words work without dashes
npx @nocdn/record mics                     # also cameras, displays, windows
npx @nocdn/record permissions
```

### Choosing what to record

Name what you want and that is what gets recorded:

- **Only sounds named:** there is no video. `--internal`, `--only-mic`, and
  `--both` work alone, and `--audio-only` can go with any of them.
  `--audio-only` by itself records both sources.
- **Part of the picture named too** (`--screen`, `--window`, `--region`,
  `--display`, or `--camera`): the picture is recorded with only the sounds you
  named, or with both sources when you named none.
- **`--no-...` flags** take something away: `--no-mic`, `--no-system-audio`,
  `--no-audio`, `--no-video`.

Order does not matter, and flags that mean the same thing count once, so
`--audio-only --internal-only --no-mic` is simply internal audio. When an option
is given two different values, the last one wins. Only real contradictions are
refused, such as `--only-mic --only-system-audio` or `--audio-only --window`.

`--mic <name>` is the one flag that adds instead of narrowing: it picks which
microphone to use, so `--audio-only --mic airpods` still includes internal
audio. Use `--only-mic airpods` for just that microphone. The
`Recording [...]` line always lists what is being captured.

### Options

| flag                      | description                                                                                                       | also                                                                                              |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `-h`, `--help`            | show help                                                                                                         | `help`                                                                                            |
| `-v`, `--version`         | show version                                                                                                      | `-V`, `version`                                                                                   |
| `--only-mic [name]`       | record only the microphone as MP3                                                                                 | `--mic-only`, `--microphone`, `--voice`                                                           |
| `-i`, `--internal`        | record only system/application audio as MP3                                                                       | `--internal-only`, `--system-audio`, `--only-system-audio`, `--computer-audio`, `--desktop-audio` |
| `--both`                  | record internal audio and the built-in Mac microphone as one MP3                                                  | `--mic-and-internal`                                                                              |
| `-a`, `--audio-only`      | record sound without video: both sources, or the ones you name                                                    | `--only-audio`, `--audio`, `--sound-only`, `--no-video`, `--no-screen`                            |
| `-m`, `--mic [name]`      | select a microphone by full, partial, or fuzzy name (default: built-in mic); without a name, same as `--only-mic` | `--mic-name`, `--mic-device`                                                                      |
| `--no-mic`                | disable microphone capture                                                                                        | `--mute-mic`, `--mic=off`                                                                         |
| `--no-system-audio`       | disable system/application audio                                                                                  | `--no-internal`, `--mute-system`                                                                  |
| `--no-audio`              | disable all sound                                                                                                 | `--mute`, `--muted`, `--silent`, `--no-sound`                                                     |
| `--separate-audio-tracks` | store system audio and microphone as separate editable tracks instead of mixing them                              | `--separate-audio`, `--split-audio`, `--split-tracks`, `--multi-track`                            |
| `--screen [number]`       | record the screen along with the sounds you name                                                                  | `--video`, `--monitor`                                                                            |
| `--video-only`            | record the screen without sound                                                                                   | `--screen-only`, `--only-video`                                                                   |
| `--display <number>`      | select a display, starting at `1` (`main` also works)                                                             | `--screen 2`, `--monitor 2`                                                                       |
| `-w`, `--window <name>`   | capture a window by app or title instead of the whole display                                                     | `--app`, `--application`, `--only-window`                                                         |
| `--region [x,y,w,h]`      | capture a rectangle; omit the value to click-drag one                                                             | `--area`, `--rect`, `--selection`, `--crop`                                                       |
| `-c`, `--camera [name]`   | overlay a face cam in the recording                                                                               | `--webcam`, `--cam`, `--face-cam`                                                                 |
| `--only-camera [name]`    | record only the camera, silent unless you add `--mic`                                                             | `--camera-only`, `--webcam-only`                                                                  |
| `--camera-size <0-1>`     | face-cam width as a fraction of the video (`0.25` or `25%`); turns the face cam on                                | `--webcam-size`                                                                                   |
| `--camera-position <pos>` | `bottom-right`, `bottom-left`, `top-right`, or `top-left`; turns the face cam on                                  | `--camera-corner`; `br`, `bl`, `tr`, `tl`                                                         |
| `--no-cursor`             | hide the mouse cursor                                                                                             | `--hide-cursor`, `--no-mouse`                                                                     |
| `-t`, `--for <length>`    | stop and save after this long (`30`, `30s`, `1m30s`, `5 minutes`, `1:30`)                                         | `--duration`, `--time`, `--length`, `--limit`, `--stop-after`, plain `30s`                        |
| `--in <length>`           | wait this long before recording starts                                                                            | `--delay`, `--countdown`, `--wait`, `--start-in`                                                  |
| `-o`, `--output <path>`   | save to an exact path, or into it when it is a directory                                                          | `--out`, `--file`, `--save-as`, `--save-to`, plain `demo.mp4`                                     |
| `--name <name>`           | name the file instead of using a timestamp                                                                        | `--filename`                                                                                      |
| `--location <dir>`        | save into this directory with a timestamped name (`--location .`, `--location ~/Pictures`)                        | `--dir`, `--directory`, `--folder`, `--output-dir`                                                |
| `--here`                  | save into the current directory (same as `--location .`)                                                          | `--cwd`, `--current-dir`                                                                          |
| `-f`, `--format <format>` | `mp4` or `mov` for video; `mp3`, `m4a`, `wav`, `aiff`, or `caf` for sound                                         | `--mp4`, `--mov`, `--mp3`, `--m4a`, `--wav`, `--container`                                        |
| `--quality <low\|high>`   | simple quality preset; the fine flags override it (`medium` is the default)                                       | `--hq`, `--lq`, `--high-quality`, `--low-quality`, `--preset`                                     |
| `--hevc`                  | encode video with HEVC instead of H.264                                                                           | `--h265`, `--x265`                                                                                |
| `--codec <h264\|hevc>`    | video codec                                                                                                       | `--video-codec`, `--h264`; `h265`, `avc`                                                          |
| `--scale <n>`             | scale video (`0.5`, `50`, or `50%`)                                                                               | `--resize`                                                                                        |
| `--fps <number>`          | set the frame rate, from greater than `0` through `120`                                                           | `--framerate`, `--30fps`                                                                          |
| `--video-bitrate <rate>`  | video bitrate (`8m`, `8000k`, `8mbps`)                                                                            | `--bitrate`                                                                                       |
| `--audio-bitrate <rate>`  | audio bitrate (`192k`)                                                                                            |                                                                                                   |
| `--list-mics`             | list microphones that `--mic` can select                                                                          | `mics`, `--mics`, `--list-microphones`                                                            |
| `--list-cameras`          | list cameras                                                                                                      | `cameras`, `--cameras`, `webcams`                                                                 |
| `--list-displays`         | list displays with their numbers                                                                                  | `displays`, `screens`, `monitors`                                                                 |
| `--list-windows`          | list windows                                                                                                      | `windows`, `apps`                                                                                 |
| `--list-devices`          | list microphones and cameras                                                                                      | `devices`, `list`                                                                                 |
| `--permissions`           | check permissions without recording                                                                               | `permissions`, `perms`                                                                            |

The `also` column is not complete, because spelling is forgiving:

- `--only-x`, `--x-only`, and `--just-x` are the same, as are `--no-x`,
  `--without-x`, `--disable-x`, `--exclude-x`, and `--x-off`. `--with-x`,
  `--include-x`, and `--add-x` add to the default sources instead of narrowing.
- Case, dashes, and underscores are ignored: `--audioOnly`, `--audio_only`, and
  `--audio-only` are one option. A long dash pasted from Notes or Slack works.
- Values can follow a space or `=`, and short flags combine: `-ai` is
  `--audio-only --internal`.
- The main names work without dashes: `record mic`, `record audio only`,
  `record window Safari`, `record screen 2 for 5 minutes`.
- A mistyped flag gets a suggestion: `Did you mean --internal?`

With no flags, the command records the primary display at native resolution,
system audio, and the built-in Mac microphone (not whichever input macOS
currently has set as default), with a visible cursor, at 60 fps, H.264/AAC,
MP4, and a timestamped file in `~/Downloads`. `--no-mic` and `--no-system-audio`
turn those audio sources off.

Everything saves to `~/Downloads` by default, audio and video alike.
`--location <dir>` picks another directory (keeping the timestamped name),
`--here` saves into the current working directory, `--name <name>` replaces the
timestamp, and `-o <path>` picks an exact file path, or a directory when the path
is one. They combine: `--location ~/Desktop -o demo.mp4` saves
`~/Desktop/demo.mp4`. They are refused only when they point at different places.

The file name also decides the format. An audio name such as `talk.mp3` records
only sound, and `demo.mov` writes a MOV. The microphone alone can be saved as
`.mp3`, `.m4a`, `.wav`, `.aiff`, or `.caf`, internal audio alone as `.mp3` or
`.m4a`, and the two mixed together as `.mp3`.

`--only-camera` writes a silent camera movie. Add `--mic` to include a
microphone, or start from `--camera --no-screen`, which includes it already.
Internal audio cannot be recorded with the camera alone.

`--separate-audio-tracks` keeps internal audio and microphone audio on two
independently editable tracks in the same file. With a screen recording, the
output remains MP4 or MOV. With `--only-audio`, the default output is an
audio-only MOV because MP3 cannot contain multiple tracks. An exact output path
may instead use `.mov`, `.mp4`, or `.m4a` for audio-only multi-track recording.
For example:

```bash
npx @nocdn/record --separate-audio-tracks
npx @nocdn/record --only-audio --separate-audio-tracks
npx @nocdn/record --only-audio --separate-audio-tracks --mic "AirPods"
```

`--window Safari` captures that app's window. `--region` with no value lets you
click-drag a rectangle; `--region 120,80,1280,720` uses display points from the
top-left of the selected display.

`--for 30s` stops and saves automatically. `--in 3` counts down before capture
starts. `--camera` puts a face cam in the corner. `--hevc` and `--quality high`
are the simple video knobs; `--codec`, `--scale`, `--video-bitrate`, and
`--audio-bitrate` override them.

Combine `--only-mic`, `--internal`, or `--both` with `--mic <name>` to pick a
microphone, or `-o` to choose a path. The name can be the full device name or
any part of it, in any case: `--mic mac` finds "MacBook Air Microphone" and
`--mic iphone` finds "Sam’s iPhone Microphone". Letters typed in order also
match as a last resort, so `--mic mbam` still finds the MacBook microphone.
`built-in` and `default` always mean the built-in Mac microphone, and
`system default` means the input chosen in System Settings.

When one microphone matches, recording starts with it. When several match, or
none do, the command lists them and asks you to choose:

```text
"airpods" matches 2 microphones:
  [1] AirPods Pro
  [2] AirPods Pro - Find My
Select device:
```

Type a number and press `Enter`. Anything else shows an error and asks again;
`Esc` or `Ctrl+C` cancels. Without a terminal (in scripts or agents), an
ambiguous or unknown name fails with exit code 2 and lists the matching devices
instead of asking.

List the devices `--mic` can use:

```bash
npx @nocdn/record mics
```

Stop with `Enter` or `Ctrl+C` to finalize and save. `Ctrl+D` or `Esc` discards
the recording and deletes the output file. A second `Ctrl+C` is an emergency
force quit and may leave an unusable file.

MP3 recordings are encoded at 48 kHz during capture and written to a hidden
`.record-*.mp3` file in the destination folder. With both internal audio and a
microphone, the two sources are resampled, aligned by timestamp, and mixed as
they arrive, holding back only the last half-second to absorb out-of-order
buffers. Saving flushes that remainder and renames the file to its final name,
which takes well under a second however long the recording is. Discarding
removes the temporary file. A force quit can leave the temporary file behind.

While saving, the terminal shows `Finalizing… 45%`, counting the share of the
captured audio already encoded. Video and multi-track recordings are finished by
macOS in one step that reports no percentage, so they show the elapsed seconds
instead.

The recorder runs capture and encoding at the highest scheduling priority and
opts out of App Nap, timer coalescing, background CPU priority, and disk I/O
throttling until the recording is saved, so it keeps up in the background. It
also keeps the Mac from idle-sleeping during a recording.

During recording, the terminal keeps one live duration line above the controls
hint. Each active audio source also gets a responsive ASCII peak meter, labeled
`System` or `Mic`. A microphone-only or system-only recording shows one meter,
recordings with both sources show two, and recordings without audio show none.
Meters use `░`, `▒`, `▓`, and `█` density steps for finer changes between each
character position.
The recording header lists the active sources, for example
`Recording [microphone, screen]`.

While recording, a square menu-bar stop control appears using the native
`stop.circle.fill` symbol. Click it to stop and save.

## Permissions

The first run may ask for Screen Recording and Microphone access. If Screen
Recording access is granted while a recording is being prepared, the command
may need to be run again so macOS restarts the native recorder with the new
permission.

Check the current state without starting a recording:

```bash
npx @nocdn/record permissions
```

Permissions are assigned to the bundled `Record.app`, which is deliberately a
background-only app with no window, Dock icon, or menu-bar item.

## Develop

```bash
# from the repository root
npm install
npm run build --workspace packages/record
npm test --workspace packages/record
npm start --workspace packages/record -- --help
```

The CLI entry point lives in [`bin/cli.js`](./bin/cli.js), every option and its
aliases in [`src/options.js`](./src/options.js), and the native source in [`native/record-native.swift`](./native/record-native.swift). `npm run
build` compiles arm64 and x86_64 helpers, combines them into a universal binary,
creates `vendor/Record.app`, and applies an ad-hoc signature by default. Set
`RECORD_SIGNING_IDENTITY` to a Developer ID Application identity for a signed
distribution build; non-ad-hoc builds use the Hardened Runtime and a secure
timestamp. After a Developer ID build, `npm run notarize` submits the app to
Apple and staples the ticket.

The package is intentionally built with plain ESM JavaScript and native Apple
frameworks; it has no npm runtime dependencies and does not require FFmpeg,
Homebrew, Xcode, or a virtual audio driver on the recording machine.
Audio-only MP3 encoding uses the Shine encoder (LGPL-2.0) in
`native/third_party/shine`.

## Publishing

[`record.yml`](../../.github/workflows/record.yml) builds the Swift helper on a
GitHub-hosted `macos-26` runner. On `main`, when `package.json` has a version
that is not already on npm, it signs `Record.app` with Developer ID, notarizes
it, staples the ticket, and a separate job publishes it with
[trusted publishing](https://docs.npmjs.com/trusted-publishers) (no npm token;
the Apple secrets never share a job with the npm credentials). Pull requests
only compile and test; they do not notarize or publish.

Signing and notarization are what stop Gatekeeper from showing “Apple could
not verify” / “malware” when someone runs the helper from npm. They do **not**
skip macOS Screen Recording or Microphone prompts. Those are separate Privacy
& Security permissions and still appear on first use.

To enable a release once:

1. Push the repository to GitHub.
2. Add a `repository.url` field to `package.json` that exactly matches the
   GitHub repository URL.
3. On npmjs.com, configure the package as a GitHub Actions trusted publisher:
   use this repository owner/name, workflow filename `publish.yml`, and allow
   `npm publish`.

On npmjs.com, `@nocdn/record` trusts the `nocdn/packages` repository with
workflow filename `record.yml`. Releases need these repository secrets
(Settings → Secrets and variables → Actions):

| secret                            | value                                                           |
| --------------------------------- | --------------------------------------------------------------- |
| `APPLE_DEVELOPER_ID_P12`          | base64 of the exported Developer ID Application `.p12`          |
| `APPLE_DEVELOPER_ID_P12_PASSWORD` | password for that `.p12`                                        |
| `APPLE_API_KEY`                   | contents of the App Store Connect API `.p8` key                 |
| `APPLE_API_KEY_ID`                | the key id, for example `AB12CD34EF`                            |
| `APPLE_API_ISSUER`                | the issuer UUID from App Store Connect (required for team keys) |

Instead of the API key trio you can set `APPLE_ID` and
`APPLE_APP_SPECIFIC_PASSWORD`. The workflow already uses team id
`7CAU3XFRLQ` and identity `Developer ID Application: Bartosz Bak (7CAU3XFRLQ)`.

Export the certificate from Keychain Access → My Certificates →
**Developer ID Application: Bartosz Bak**. Include the private key, set a
password, then:

```bash
base64 -i developer-id.p12 | pbcopy
```

Create an App Store Connect API key at
[Users and Access → Integrations → App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api)
with at least the Developer role. The `.p8` file can be downloaded only
once.

To release, bump the version in `package.json` and push to `main`.

`npm publish` would normally run `prepack`, which rebuilds the helper and drops
the stapled ticket, so the workflow publishes with `--ignore-scripts` and ships
the notarized `vendor/Record.app` from the macOS job as-is.
