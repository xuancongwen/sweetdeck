# downloads/

Release binaries are served from here, next to the site. Copy the files the
download cards link to, with these exact names (bump the version in
`index.html` when it changes):

- `SweetDeck_<version>_universal.dmg` — from `scripts/release-mac.sh`
- `SweetDeck_<version>_x64-setup.exe`, `SweetDeck_<version>_x64_en-US.msi` — from
  `npm run app:build` on Windows
- `sweetdeck_<version>_amd64.AppImage`, `sweetdeck_<version>_amd64.deb`,
  `sweetdeck-<version>-1.x86_64.rpm` — from `npm run app:build` on Linux

Binaries are ignored by git; upload them to the host together with the site.
