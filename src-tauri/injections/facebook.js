/* ==========================================================================
 * SweetDeck — Facebook runtime cleaner
 *
 * Handles what CSS cannot express on Facebook's mobile web app:
 *   • sponsored posts: an "About ads" link, a "Sponsored" label or an ad
 *     preview container inside a feed unit,
 *   • suggestion modules identified only by heading text ("People you may
 *     know", "Suggested for you", "Reels and short videos", …),
 *   • fixed "Open in app" / "Install" prompts (app-store links are already
 *     covered by common.js; this catches the text-only variants).
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const UNIT = '[role="article"], [data-pagelet^="FeedUnit"], [data-tracking-duration-id]';
  const AD_MARKERS =
    'a[href*="/ads/about"], a[href*="ads/about"], [aria-label="Sponsored"], a[aria-label^="Sponsored"], [data-ad-preview], [data-ad-comet-preview], [data-ad-rendering-role]';
  const MODULE_TEXT =
    /^(people you may know|suggested for you|suggested groups|groups you might like|pages you might like|reels and short videos|reels|stories|sponsored|try the facebook app|get the facebook app|install facebook)$/i;
  const PROMO_TEXT = /^(get (the )?app|open (in )?(the )?app|install( facebook)?|use (the )?app|download)$/i;

  function unitOf(el) {
    return el.closest(UNIT) || el;
  }

  function isSponsored(unit) {
    if (unit.querySelector(AD_MARKERS)) return true;
    // Facebook scrambles the "Sponsored" label into several spans with
    // hidden filler characters; compare the visible text of short links in
    // the post header instead of a single node's textContent.
    for (const a of unit.querySelectorAll("a[role=\"link\"], a[href*=\"__cft__\"]")) {
      const t = (a.innerText || "").trim();
      if (t === "Sponsored") return true;
    }
    return false;
  }

  SD.register((doc) => {
    // 1. Sponsored posts
    for (const unit of doc.querySelectorAll(`${UNIT}:not([data-sd-checked])`)) {
      unit.dataset.sdChecked = "1";
      if (isSponsored(unit)) SD.hide(unitOf(unit), "sponsored");
    }

    // 2. Modules with a recognisable heading
    for (const h of doc.querySelectorAll("h2:not([data-sd-hidden]), h3:not([data-sd-hidden]), [role=\"heading\"]:not([data-sd-hidden])")) {
      const text = h.textContent && h.textContent.trim();
      if (!text || !MODULE_TEXT.test(text)) continue;
      const unit = h.closest(UNIT);
      if (unit) {
        SD.hide(unit, "module");
        continue;
      }
      // No feed-unit ancestor: walk up to the first child of the feed region.
      let box = h;
      for (let i = 0; i < 8 && box.parentElement && box.parentElement.getAttribute("role") !== "main"; i++) {
        box = box.parentElement;
      }
      SD.hide(box, "module");
    }

    // 3. Fixed/sticky prompts whose visible text is an app CTA
    for (const el of doc.querySelectorAll("body *:not([data-sd-hidden])")) {
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") continue;
      const text = (el.innerText || "").trim();
      if (text.length < 40 && PROMO_TEXT.test(text)) SD.hide(el, "promo");
    }
  });
})();
