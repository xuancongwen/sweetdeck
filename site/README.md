# SweetDeck marketing site

A single static page: `index.html`, `site.css`, `site.js` and `assets/`.
No build step and no CI: open `index.html` in a browser to check it, then
`scripts/publish-site.sh` copies the folder into the CASA Labs site checkout,
which serves it at casa.samwen.com/sweetdeck/. Release binaries travel with
it from `downloads/` (see `downloads/README.md`); the script refuses to
publish while a linked binary is missing, so the site and the builds move
together.

## Imagery

The app imagery is a CSS recreation of the shell, built from the real tokens
in `src/style.css`, so it stays sharp at any size and never shows anyone's
timeline. To use a real capture instead:

1. Capture the running app window (on macOS, `screencapture -l <windowID>`;
   `scripts/` has no helper yet, so find the id with `swift` or Quartz).
2. Save it as `assets/hero.png` (2x, ~2560 px wide) and replace the
   `<div class="stage">…</div>` block in `index.html` with
   `<img class="shot" src="assets/hero.png" alt="SweetDeck with four columns">`.

`assets/og.png` is the social preview card, rendered from `og.html`:

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \
  --window-size=1200,630 --hide-scrollbars --screenshot=site/assets/og.png \
  "file://$PWD/site/og.html"
```

## Links

"Get SweetDeck" buttons go to the Polar checkout link
(`buy.polar.sh/polar_cl_6jFUqJsxCdJr5qwhBnX3pQbB9Mz5PwotToi4e2ps2Su`); the
download cards link to files in `downloads/`. The price is $10 one-time. The launch offer (first 20 copies free with code
`FIRST20FREE`) appears twice: the `.hero__price` line under the hero buttons
and the `.offer` card in the download section. When the 20 redemptions are
gone, delete both in one commit and leave the `.price` card.
