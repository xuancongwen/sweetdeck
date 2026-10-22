# SweetDeck marketing site

A single static page: `index.html`, `site.css`, `site.js` and `assets/`.
No build step; open `index.html` in a browser or serve the folder from any
static host (GitHub Pages, Netlify, an S3 bucket).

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

The download buttons point at the latest GitHub release
(`github.com/xuancongwen/sweetdeck/releases/latest`); update them when the
binaries move.
