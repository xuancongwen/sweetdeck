# Releasing SweetDeck

Releases are built by GitHub Actions, started by hand: see
[Cutting a release](#cutting-a-release). The rest of this file explains what
the builds do, the one-time setup behind them and how to build locally when
GitHub is not an option.

A distributable Mac build is a **universal** (Apple Silicon + Intel) `.app`
inside a `.dmg`, **code-signed with a Developer ID** certificate, **notarized**
by Apple and **stapled** with the notarization ticket. Anything less and
macOS 10.15+ refuses to open it on another Mac ("Apple could not verify
SweetDeck is free of malware").

One script does it, in CI and on a Mac alike:

```bash
scripts/release-mac.sh                  # universal dmg, signed + notarized
scripts/release-mac.sh --arch aarch64   # Apple Silicon only (faster, for testing)
scripts/release-mac.sh --skip-notarize  # sign only
```

Output lands in `src-tauri/target/universal-apple-darwin/release/bundle/`:
`macos/SweetDeck.app` and `dmg/SweetDeck_<version>_universal.dmg`. The script
ends with the `codesign`, `stapler` and `spctl` verdicts; `spctl … accepted
source=Notarized Developer ID` is the line that means other Macs will open it.

## One-time setup

### 1. Rust targets

A universal binary is two builds glued with `lipo`, so the toolchain needs the
standard library for both targets. Homebrew's `rust` ships only the host
target; use a rustup toolchain:

```bash
rustup toolchain install stable-aarch64-apple-darwin
rustup target add x86_64-apple-darwin --toolchain stable-aarch64-apple-darwin
```

The script finds a toolchain that has both targets by itself (it checks the
`cargo` on `PATH` first, then every rustup toolchain) and pins it with
`RUSTUP_TOOLCHAIN` for the build only; your default toolchain is untouched.

### 2. Developer ID certificate

Membership in the Apple Developer Program (paid). In Xcode → Settings →
Accounts → *Manage Certificates…* create a **Developer ID Application**
certificate, or make it at <https://developer.apple.com/account/resources/certificates>.
Check it is in the login keychain:

```bash
security find-identity -v -p codesigning
#  1) … "Developer ID Application: Your Name (TEAMID)"
```

The script picks the single Developer ID Application identity it finds. With
more than one, or on a machine where the cert has a different name, set
`APPLE_SIGNING_IDENTITY` (below).

An *Apple Development* identity (free account) also signs, and is enough for
1Password's Universal Autofill on **your own** Mac (see README), but Gatekeeper
rejects it everywhere else.

### 3. Notarization credentials

You need an app-specific password for your Apple ID
(<https://account.apple.com> → Sign-In and Security → App-Specific Passwords →
*Generate*) and your Team ID, the 10-character code in the identity name
above. Store them once in the keychain as a notarytool profile, so no password
ever sits in a file:

```bash
xcrun notarytool store-credentials sweetdeck \
  --apple-id you@example.com --team-id TEAMID --password xxxx-xxxx-xxxx-xxxx
```

Then `.env.release` in the repo root (gitignored via `.env.*`) only names
things:

```bash
# .env.release
SIGNING_IDENTITY='Developer ID Application: Your Name (TEAMID)'
NOTARY_PROFILE=sweetdeck

# Rule bundle signing (docs/RULES.md); defaults shown
RULES_SIGNING_KEY=~/.tauri/sweetdeck-rules.key
RULES_KEY_PASSWORD=

# In-app updater signing key (see "In-app updates" below)
TAURI_SIGNING_PRIVATE_KEY=/Users/you/.tauri/sweetdeck-updater.key
TAURI_SIGNING_PRIVATE_KEY_PASSWORD=…
```

A profile created for another app of the same team works as well; the
profile is tied to the Apple ID and team, not to an app.

The script also accepts the variables the Tauri CLI reads directly, which is
what CI uses: `APPLE_ID` + `APPLE_PASSWORD` + `APPLE_TEAM_ID`, or an App Store
Connect API key as `APPLE_API_ISSUER` + `APPLE_API_KEY` + `APPLE_API_KEY_PATH`
(Users and Access → Integrations → App Store Connect API → *Team* key with the
*Developer* role; download the `.p8` once). With those, the Tauri CLI
notarizes and staples the `.app` before the dmg is built. With a keychain
profile the script notarizes the finished dmg instead (which covers the app
inside it) and staples both the dmg and the `.app`.

## What the script does

1. Loads `.env.release`, checks that `package.json`, `tauri.conf.json` and
   `Cargo.toml` agree on the version (the dmg is named after it).
2. Selects a toolchain with the needed targets.
3. Runs `tauri build --target universal-apple-darwin`. The Tauri CLI builds
   both halves, `lipo`s them, signs the `.app` with the hardened runtime,
   builds the dmg and signs it (and, with `APPLE_*` credentials, notarizes
   and staples the `.app` in between). `src-tauri/tauri.macos.conf.json` is merged into
   `tauri.conf.json` on macOS and restricts the targets to `app` + `dmg`;
   `src-tauri/Info.plist` adds the camera/microphone/location usage strings
   the embedded sites may trigger (macOS kills an app that reaches for the
   camera without one).
4. Notarizes the `.dmg` (with a keychain profile this is the submission that
   covers the app too) and staples the `.dmg` and the `.app`, so Gatekeeper is
   satisfied before the user even mounts it and without a network round trip.
5. Re-packs `macos/SweetDeck.app.tar.gz` from the stapled app and signs it
   with the updater key (when this script did the notarizing; the Tauri CLI
   already produced it from the stapled app otherwise).
6. Verifies: `codesign --verify --deep --strict`, `stapler validate`,
   `spctl --assess` for the app and the dmg.

Notarization usually takes one to five minutes. If Apple rejects the upload,
`xcrun notarytool log <submission-id>` prints the reasons.

## Cutting a release

Releases are built on GitHub's machines by the *Release* workflow
(`.github/workflows/release.yml`). On a public repository the standard
runners, Mac included, cost nothing, and the workflow only runs when you
start it.

Start from a master whose *CI* run is green (`.github/workflows/ci.yml`): it
also checks that `src-tauri/THIRD-PARTY-NOTICES.md`, which every installer
ships next to the app, matches the locked dependencies. If it doesn't, run
`scripts/third-party-notices.sh` and commit the result first.

```bash
# bump the version in package.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml
npm run build && (cd src-tauri && cargo check)      # Cargo.lock picks up the version
git commit -am "Release 1.2.0" && git push
gh workflow run release.yml --ref master            # or Actions tab → Release → Run workflow
gh run watch                                        # ~15 minutes, most of it notarization
```

The workflow creates the **draft** release `v<version>` and builds the three
platforms side by side: the signed, notarized universal dmg (with
`scripts/release-mac.sh`) plus the updater archive
`SweetDeck_<version>_universal.app.tar.gz`; the AppImage, deb and rpm on
Ubuntu 22.04; the NSIS installer on Windows. Every updater artifact gets its
`.sig`. If one platform fails, fix it and run the workflow again: it reuses
the draft and replaces files of the same name. It refuses to touch a version
that is already published.

Then:

1. Download the dmg, the exe and the AppImage from the draft and open each
   on a clean machine ([Checking a build on another Mac](#checking-a-build-on-another-mac)).
2. Publish the draft (`gh release edit v1.2.0 --draft=false`, or the
   release page). Publishing creates the tag and runs the *Updater manifest*
   workflow, which attaches `latest.json`; installed copies start offering
   the update, and the website's download links serve the new files.

### GitHub Actions secrets

`scripts/set-release-secrets.sh path/to/DeveloperID.p12`, run once on the
Mac, stores all of them from `.env.release`, the updater key file and a few
prompts; the values go to GitHub through `gh` only. By hand they are in
Settings → Secrets and variables → Actions:

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | the Developer ID Application cert + private key as base64: Keychain Access → right-click the certificate → *Export…* as `.p12` with a password, then `base64 -i cert.p12 \| pbcopy` |
| `APPLE_CERTIFICATE_PASSWORD` | the `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID` | the Apple ID, an app-specific password and the team ID (a notarytool keychain profile cannot be read back, so CI needs the password itself) |
| `TAURI_SIGNING_PRIVATE_KEY` | the *contents* of `~/.tauri/sweetdeck-updater.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | its password |

The Tauri CLI imports the certificate into a temporary keychain for the
duration of the build and notarizes the `.app`; the script then notarizes and
staples the dmg.

## The website

The website is `site/`, served by GitHub Pages at
<https://xuancongwen.github.io/sweetdeck/> and deployed by the *Pages*
workflow whenever something under `site/` lands on master. SweetDeck is free:
the page has no price, checkout or account, only download links.

Those links go to `releases/latest/download/SweetDeck_universal.dmg`,
`…/SweetDeck_x64-setup.exe` and `…/SweetDeck_amd64.AppImage`: the Release
workflow uploads a copy of each installer under that versionless name, and
`latest` always resolves to the newest published release. So publishing a
release updates the downloads too, and the site needs no edit. Before the
first release is published those links 404.

## Checking a build on another Mac

Download the dmg through a browser (so it carries the quarantine flag), open
it, drag SweetDeck to Applications and launch. No dialog beyond the standard
"downloaded from the internet, open?" means signing and notarization work.
To check without a second machine:

```bash
xattr -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;" SweetDeck_0.1.0_universal.dmg
open SweetDeck_0.1.0_universal.dmg
```

## Notes

* **Developer ID, not App Store.** `Cargo.toml` enables Tauri's `devtools`
  feature so a column's inspector works in release builds; on macOS that uses
  private WebKit API, which Apple's notary service accepts but App Store
  review would not. Drop the feature before any App Store submission.
* **Minimum macOS** is 12.0 (`tauri.macos.conf.json`); per-column cookie jars
  need 14+ (see README). Both architectures are built with that deployment
  target.
* **Identifier** `com.samwen.sweetdeck` names the app's data folders under
  `~/Library/Application Support/`; changing it orphans users' logins and
  deck layout.
* **Updater**: see [In-app updates](#in-app-updates) below. `tauri build`
  refuses to run without `TAURI_SIGNING_PRIVATE_KEY` now that
  `bundle.createUpdaterArtifacts` is on; `tauri dev` is unaffected.

## In-app updates

SweetDeck updates itself the way Sparkle apps do: `tauri-plugin-updater`
fetches a manifest, compares versions, downloads the matching artifact,
verifies its **minisign** signature against the public key compiled into the
app and swaps the bundle in place (`src-tauri/src/update.rs`; the shell's
banner and version button are `src/update.ts`). Release builds check about
20 s after launch and every six hours; macOS also has *SweetDeck → Check for
Updates…*. Debug builds never check or install unless `SWEETDECK_UPDATER=1`
is set, because an update would overwrite `target/debug`.

### The key pair

One minisign key pair signs every updater artifact. The public half is in
`src-tauri/tauri.conf.json` (`plugins.updater.pubkey`); the private half is
`~/.tauri/sweetdeck-updater.key`, password-protected, referenced from
`.env.release`. **Back the private key and its password up** (a password
manager, not the repo): installed copies only accept artifacts signed with
this key, so losing it means every user downloads the next version by hand.
Rotating it is a manual-download release too.

It was made with `npx tauri signer generate -w ~/.tauri/sweetdeck-updater.key`;
the same command makes a new pair if it ever has to be replaced (then update
`pubkey`).

### What a release needs

1. **Signed artifacts.** With `bundle.createUpdaterArtifacts: true` and
   `TAURI_SIGNING_PRIVATE_KEY` (+ `_PASSWORD`) set, `tauri build` writes a
   `.sig` next to each updater artifact: `macos/SweetDeck.app.tar.gz` on
   macOS; on Linux the AppImage, deb and rpm themselves; on Windows the NSIS
   `-setup.exe` and the `.msi`. The Release workflow and the local scripts
   take care of this (CI reads the key from the two secrets above).
2. **The artifacts and their `.sig` files on the GitHub release**, next to
   the dmg and installers. The Release workflow uploads them; by hand,
   `gh release upload <tag> <files>` (see [Local builds](#linux-and-windows)).
3. **`latest.json` on the release.** `scripts/updater-manifest.sh <tag>`
   reads the release's assets, pairs each `.sig` with its artifact, maps file
   names to the updater's platform keys (`darwin-aarch64`, `darwin-x86_64`,
   `linux-x86_64-appimage`, `linux-x86_64-deb`, `linux-x86_64-rpm`,
   `windows-x86_64-nsis`, `windows-x86_64-msi`, plus the bare fallbacks the
   plugin tries second) and uploads the manifest. The *Updater manifest*
   workflow runs it when a release is **published**, which is also the moment
   the app can see it: the endpoint is
   `releases/latest/download/latest.json`, which resolves to the newest
   published, non-prerelease release.

A universal macOS archive serves both `darwin-*` keys. The manifest's
`version` must match the version the artifacts were signed for
(`requireSignedVersion` is on; `tauri build` embeds it, and the script passes
`--app-version` when it re-signs), so a tampered manifest cannot point an
inflated version number at an older build.

### Checking it works

* `scripts/updater-manifest.sh v0.2.0 --dry-run` prints the manifest it
  would upload; every platform you shipped should be listed.
* Install the *previous* release, launch it, wait ~20 s (or use *Check for
  Updates…*): the banner offers the new version; *Install and relaunch*
  should bring the new version up within a minute. `RUST_LOG=sweetdeck_lib=info,tauri_plugin_updater=debug`
  prints the endpoint, the target it looked for and the outcome.
* Publishing a release with assets missing (say macOS still building) ships
  a manifest without that platform; re-run the *Updater manifest* workflow by hand, or
  `scripts/updater-manifest.sh <tag>`, once the assets are complete.

## Linux and Windows

The Release workflow builds both on GitHub's Linux and Windows machines. The
scripts below are the local fallback, for when GitHub is not an option.

Neither needs the signing dance (the updater key is still required, see
above), and neither needs its own machine: both build from the Mac, or from
a Linux box. They are unsigned; see the README's distribution notes.

Both scripts read `.env.release` like the Mac script, check that the three
version numbers agree and
refuse to run without `TAURI_SIGNING_PRIVATE_KEY`, because the installers
double as the updater artifacts and get a `.sig` each. `--no-updater` builds
them without signatures, for a machine without the key; such a build is fine
for the website but the in-app updater never offers it.

### Linux: `scripts/release-linux.sh`

```bash
scripts/release-linux.sh                  # AppImage, deb, rpm
scripts/release-linux.sh --rebuild-image  # refresh the toolchain image first
```

Needs Docker (Docker Desktop on the Mac). The first run builds an Ubuntu
22.04 image from `scripts/docker/Dockerfile.linux`: WebKitGTK, GTK, the
GStreamer plugins the AppImage bundles, Node 22 and stable Rust, the same
baseline as the CI runner, so the packages run on anything at least that
old. Then `scripts/docker/linux-build.sh` runs inside it with the repository
mounted and writes to

```
src-tauri/target/linux/release/bundle/{appimage,deb,rpm}/
```

a directory of its own, so the Mac's native `target/release` is left alone.
Cargo's registry, the npm cache, linuxdeploy and the container's
`node_modules` live in named volumes (`sweetdeck-linux-*`), so the second
build is incremental. The container is x86_64; on an Apple Silicon Mac it
runs under emulation (turn on Rosetta in Docker Desktop's settings) and a
cold build takes a while (about 20 minutes of compiling on an M-series Mac,
with the image already built).

Rosetta cannot execute static-pie binaries, and the AppImage runtime that
wraps linuxdeploy's `appimage` plugin is one: the symptom is
`failed to run linuxdeploy` and, with `--verbose`, `subprocess
linuxdeploy-plugin-appimage.AppImage --plugin-api-version failed with exit
code 2`. `linux-build.sh` unpacks that plugin once into the cache volume
(`unsquashfs`) and leaves a wrapper script under the file name the bundler
looks for, so the bundler neither downloads nor executes the AppImage. The
same would apply to any other static-pie tool the bundler ever adds; the
`--verbose` flag of `tauri build` is what shows linuxdeploy's own output. Without Docker, `npm run app:build` on a Linux
machine yields the same three packages in `target/release/bundle/` (the
AppImage step needs `patchelf`).

### Windows: `scripts/release-windows.sh`

```bash
scripts/release-windows.sh                # SweetDeck_<version>_x64-setup.exe
```

Cross-compiles for `x86_64-pc-windows-msvc` with
[cargo-xwin](https://github.com/rust-cross/cargo-xwin) (clang + lld, with
Microsoft's SDK and CRT downloaded once to `~/.cache/cargo-xwin`) and
packs the NSIS installer with `makensis`. One-time setup on the Mac:

```bash
brew install llvm lld nsis        # clang-cl, llvm-lib, llvm-rc; lld-link; makensis
cargo install cargo-xwin
```

Homebrew ships `lld` as a formula of its own (the `llvm` bottle has no
`lld-link`), and both are keg-only; the script puts them on `PATH` itself.

On Linux install clang, lld and llvm from the distribution, plus NSIS
(`apt install nsis`; on Arch it is in the AUR, or unpack Debian's `nsis`
and `nsis-common` packages under `~/.local` and wrap `makensis` with
`NSISDIR` pointing at them). The script adds the `x86_64-pc-windows-msvc`
rustup target itself. Output:

```
src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/
```

**No MSI.** WiX runs only on Windows, and the NSIS installer is the one the
website and the updater use (`windows-x86_64-nsis`). The `msi` target stays
in `tauri.conf.json` for a build on a real Windows machine, but nothing
depends on it.

### One machine, every platform

Without GitHub Actions, a complete release from the Mac is three builds,
an upload to a draft release, and the publish:

```bash
scripts/release-mac.sh
scripts/release-linux.sh
scripts/release-windows.sh
v=1.2.0; mac=src-tauri/target/universal-apple-darwin/release/bundle
gh release create v$v --draft --title "SweetDeck $v" \
  $mac/dmg/SweetDeck_${v}_universal.dmg \
  "$mac/macos/SweetDeck.app.tar.gz#SweetDeck_${v}_universal.app.tar.gz" \
  "$mac/macos/SweetDeck.app.tar.gz.sig#SweetDeck_${v}_universal.app.tar.gz.sig" \
  src-tauri/target/linux/release/bundle/{appimage,deb,rpm}/* \
  src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/*_${v}_*
# the versionless copies the website links to
t=$(mktemp -d)
cp $mac/dmg/SweetDeck_${v}_universal.dmg $t/SweetDeck_universal.dmg
cp src-tauri/target/linux/release/bundle/appimage/SweetDeck_${v}_amd64.AppImage $t/SweetDeck_amd64.AppImage
cp src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/SweetDeck_${v}_x64-setup.exe $t/SweetDeck_x64-setup.exe
gh release upload v$v $t/*
gh release edit v$v --draft=false         # after checking the downloads
```

(A `#name` after a path sets the uploaded file's name: the updater manifest
maps `_universal.app.tar.gz` to both Mac architectures.)

A Linux machine can run everything except the first one: nothing but a Mac
builds the Mac version (the SDK, `hdiutil` and the notarization tooling
exist only there).

### Checklist for this Mac

What the three local scripts expect to find, and how to put it there:

| Need | Check | Install |
| --- | --- | --- |
| `.env.release` with the signing identity, notary profile and updater key | `grep -c TAURI_SIGNING_PRIVATE_KEY .env.release` → 2 | copy the block from [One-time setup](#3-notarization-credentials) |
| a current `stable-aarch64-apple-darwin` toolchain with both Apple targets (the Mac and Windows scripts pin the newest stable toolchain; the `rustup default` on this Mac is an old Intel one and is left alone) | `rustup run stable-aarch64-apple-darwin cargo --version`, `rustup target list --installed --toolchain stable-aarch64-apple-darwin` | `rustup toolchain install stable-aarch64-apple-darwin && rustup target add x86_64-apple-darwin --toolchain stable-aarch64-apple-darwin`; `rustup update` when crates start asking for a newer edition |
| Developer ID cert in the login keychain | `security find-identity -v -p codesigning` | Xcode → Settings → Accounts |
| Docker Desktop **running** | `docker info` | `open -a Docker`, wait for the whale |
| `cargo-xwin` | `command -v cargo-xwin` | `cargo install cargo-xwin` |
| `clang-cl`, `lld-link`, `llvm-lib`, `llvm-rc`, `makensis` | `scripts/release-windows.sh` says which is missing | `brew install llvm lld nsis` |

Run the scripts one after another, not in parallel: all three run
`npm run build` into the same `dist/`, and a bundle made while another
script is rewriting it is corrupt. A full round on an M-series Mac is
roughly 10 minutes for the Mac (half of it notarization), 5 for Windows
and, with the Docker image already built, 15–25 for Linux under emulation.
