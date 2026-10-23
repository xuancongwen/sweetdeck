# downloads/

Staging area for the release binaries the download cards link to. Nothing
here is committed; `scripts/publish-site.sh` copies the files to the web host
next to the site and refuses to publish while any linked file is missing.

The script fills this folder itself from the local build output: the
universal macOS dmg from `scripts/release-mac.sh`, the Linux packages from
`scripts/release-linux.sh`, the Windows installer from
`scripts/release-windows.sh`, and whatever `npm run app:build` produced here.
Builds from other machines go in by hand, with Tauri's own names:

- `SweetDeck_<version>_universal.dmg`
- `SweetDeck_<version>_x64-setup.exe` (the `.msi` is not built; WiX needs Windows)
- `SweetDeck_<version>_amd64.AppImage`, `SweetDeck_<version>_amd64.deb`,
  `SweetDeck-<version>-1.x86_64.rpm`

Bump the version in `index.html` when it changes.
