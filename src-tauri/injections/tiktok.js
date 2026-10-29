/* ==========================================================================
 * SweetDeck — TikTok runtime cleaner
 *
 * What CSS cannot express on the desktop site:
 *   • sponsored videos: a feed item whose short label reads "Sponsored" /
 *     "Ad" / "Promoted",
 *   • "Open app" / "Get app" prompts: fixed boxes with a short CTA as their
 *     text (app-store links are already covered by common.js).
 *   • sound off by default: a column autoplaying with audio is a deck-wide
 *     nuisance. The player's "Volume" toggle (`aria-pressed` = sound on) is
 *     clicked once, the first time it appears in this column; TikTok keeps
 *     the choice itself across loads, and a user who turns sound back on is
 *     never overridden (the one-shot is recorded in localStorage).
 * The login modal carries a password field; `hide()` refuses it by design.
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const ITEM = '[data-e2e="recommend-list-item-container"], [data-e2e="feed-video"], [data-e2e="explore-item"], article';
  const PROMO_TEXT = /^(get (the )?app|open (in )?(the )?app|open tiktok|use (the )?app|download( now)?|install)$/i;
  const AD_TEXT = /^(sponsored|ad|promoted|paid partnership)$/i;
  const MUTED_ONCE = "sweetdeck.tiktok.mutedOnce";
  // The toggle has no data-e2e; the accessible name is the stable handle.
  const VOLUME_ON = 'button[aria-label="Volume"][aria-pressed="true"]';

  function mutedOnce(set) {
    try {
      if (set) localStorage.setItem(MUTED_ONCE, "1");
      return localStorage.getItem(MUTED_ONCE) === "1";
    } catch {
      return set; // storage unavailable: at most once per page instead
    }
  }
  let muteDone = false;

  SD.register((doc) => {
    // 0. Sound off by default (once per column, see header)
    if (!muteDone) {
      const toggle = doc.querySelector(VOLUME_ON);
      if (toggle) {
        muteDone = true;
        if (!mutedOnce(false)) {
          toggle.click();
          mutedOnce(true);
        }
      }
    }

    // 1. Fixed/sticky boxes: promo bars
    for (const el of SD.fixedBoxes(doc)) {
      const text = (el.innerText || "").trim();
      if (text.length < 40 && PROMO_TEXT.test(text)) SD.hide(el, "promo");
    }

    // 2. Sponsored videos
    for (const item of doc.querySelectorAll(`${ITEM}:not([data-sd-checked])`)) {
      item.dataset.sdChecked = "1";
      if (item.querySelector('[data-e2e="ad-tag"], [data-e2e="sponsored-tag"], a[href*="/ads/"]')) {
        SD.hide(item, "sponsored");
        continue;
      }
      for (const el of item.querySelectorAll("span, div, a")) {
        const t = (el.innerText || "").trim();
        if (t.length <= 20 && AD_TEXT.test(t)) {
          SD.hide(item, "sponsored");
          break;
        }
      }
    }
  });
})();
