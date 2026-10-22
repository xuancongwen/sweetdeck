/* ==========================================================================
 * SweetDeck — TikTok runtime cleaner
 *
 * What CSS cannot express on the desktop site:
 *   • the left rail: the box that holds the nav links (`[data-e2e^="nav-"]`)
 *     and is tall and narrow — or any fixed/sticky box hugging the left edge,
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

  function isLeftRail(el) {
    const r = el.getBoundingClientRect();
    return r.x <= 4 && r.width > 0 && r.width <= 260 && r.height >= innerHeight * 0.6;
  }

  SD.register((doc) => {
    const navHidden = !doc.documentElement.classList.contains("sd-nav-visible");

    // 1. The rail that holds the nav links, whatever element it is.
    if (navHidden) {
      const link = doc.querySelector('[data-e2e="nav-home"], [data-e2e="nav-foryou"], a[href="/foryou"]');
      let box = link;
      for (let i = 0; box && i < 8; i++) {
        if (isLeftRail(box)) {
          SD.hide(box, "left-rail");
          break;
        }
        box = box.parentElement;
      }
    }

    // 2. Fixed/sticky boxes: left rail fallback, promo bars
    for (const el of doc.querySelectorAll("body *:not([data-sd-hidden])")) {
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") continue;
      if (navHidden && isLeftRail(el)) {
        SD.hide(el, "left-rail");
        continue;
      }
      const text = (el.innerText || "").trim();
      if (text.length < 40 && PROMO_TEXT.test(text)) SD.hide(el, "promo");
    }

    // 3. Sponsored videos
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
