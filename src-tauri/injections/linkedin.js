/* ==========================================================================
 * SweetDeck — LinkedIn runtime cleaner
 *
 * Handles what CSS cannot express:
 *   • promoted posts: a feed update whose actor line reads "Promoted",
 *   • modules identified only by heading text ("Add to your feed",
 *     "People you may know", "Try Premium", "LinkedIn News"),
 *   • the floating messaging dock and fixed "Open in app" prompts on the
 *     mobile layout.
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const UNIT = '[data-id^="urn:li:"], [data-urn^="urn:li:"], .feed-shared-update-v2, [role="article"], article';
  const MODULE_TEXT =
    /^(add to your feed|people you may know|try premium( for free)?|linkedin news|today.s news and views|recommended for you|suggested for you|follow these|people also viewed|get the linkedin app|open in app)$/i;
  const PROMO_TEXT = /^(get (the )?app|open (in )?(the )?app|install|use (the )?app|download( the app)?)$/i;

  function isPromoted(unit) {
    const sub = unit.querySelector(".update-components-actor__sub-description, .update-components-actor__description");
    if (sub && /^\s*promoted\b/i.test(sub.textContent || "")) return true;
    for (const span of unit.querySelectorAll("span")) {
      const t = span.textContent && span.textContent.trim();
      if (t === "Promoted" || t === "Sponsored") return true;
    }
    return false;
  }

  SD.register((doc) => {
    const navHidden = !doc.documentElement.classList.contains("sd-nav-visible");

    // 1. Promoted posts
    for (const unit of doc.querySelectorAll(`${UNIT}:not([data-sd-checked])`)) {
      unit.dataset.sdChecked = "1";
      if (isPromoted(unit)) SD.hide(unit, "promoted");
    }

    // 2. Modules by heading text
    for (const h of doc.querySelectorAll("h2:not([data-sd-hidden]), h3:not([data-sd-hidden]), [role=\"heading\"]:not([data-sd-hidden])")) {
      const text = h.textContent && h.textContent.trim();
      if (!text || !MODULE_TEXT.test(text)) continue;
      const box = h.closest(`${UNIT}, section, aside`) || h.parentElement;
      if (box) SD.hide(box, "module");
    }

    // 3. Fixed/sticky boxes: messaging dock, app prompts, mobile FAB
    for (const el of doc.querySelectorAll("body *:not([data-sd-hidden])")) {
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") continue;
      const label = (el.getAttribute("aria-label") || "").trim();
      if (/^messaging/i.test(label)) {
        SD.hide(el, "messaging");
        continue;
      }
      if (navHidden && /^(start a post|create a post|post)$/i.test(label)) {
        SD.hide(el, "fab");
        continue;
      }
      const text = (el.innerText || "").trim();
      if (text.length < 40 && PROMO_TEXT.test(text)) SD.hide(el, "promo");
    }
  });
})();
