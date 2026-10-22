/* ==========================================================================
 * SweetDeck — TikTok runtime cleaner
 *
 * What CSS cannot express on the desktop site:
 *   • sponsored videos: a feed item whose short label reads "Sponsored" /
 *     "Ad" / "Promoted",
 *   • "Open app" / "Get app" prompts: fixed boxes with a short CTA as their
 *     text (app-store links are already covered by common.js).
 * The login modal carries a password field; `hide()` refuses it by design.
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const ITEM = '[data-e2e="recommend-list-item-container"], [data-e2e="feed-video"], [data-e2e="explore-item"], article';
  const PROMO_TEXT = /^(get (the )?app|open (in )?(the )?app|open tiktok|use (the )?app|download( now)?|install)$/i;
  const AD_TEXT = /^(sponsored|ad|promoted|paid partnership)$/i;

  SD.register((doc) => {
    // 1. Fixed/sticky boxes: promo bars
    for (const el of doc.querySelectorAll("body *:not([data-sd-hidden])")) {
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") continue;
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
