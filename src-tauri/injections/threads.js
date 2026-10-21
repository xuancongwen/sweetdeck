/* ==========================================================================
 * SweetDeck — Threads runtime cleaner
 *
 * Because class names are unusable, this relies on layout facts:
 *   • the desktop rail is a tall, narrow, fixed box hugging the left edge,
 *   • "Get the app" prompts are fixed boxes that contain app-store links
 *     (handled by common.js) or the text "Get app"/"Download",
 *   • suggestion modules carry a heading like "Suggested for you".
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const PROMO_TEXT = /^(get (the )?app|download|open (in )?app|install)$/i;
  const MODULE_TEXT = /^(suggested for you|trending|threads for you|you might like)$/i;

  function isLeftRail(el) {
    const r = el.getBoundingClientRect();
    return r.x <= 4 && r.width > 0 && r.width <= 110 && r.height >= innerHeight * 0.6;
  }

  SD.register((doc) => {
    const navHidden = !doc.documentElement.classList.contains("sd-nav-visible");

    // 1. Fixed/sticky boxes: left rail, promo bars
    for (const el of doc.querySelectorAll("body *:not([data-sd-hidden])")) {
      const pos = getComputedStyle(el).position;
      if (pos !== "fixed" && pos !== "sticky") continue;
      if (navHidden && isLeftRail(el)) {
        el.dataset.sdRail = "1";
        SD.hide(el, "left-rail");
        continue;
      }
      // Promo buttons: small fixed boxes whose visible text is a CTA
      const text = (el.innerText || "").trim();
      if (text.length < 24 && PROMO_TEXT.test(text)) SD.hide(el, "promo");
    }

    // 2. Suggestion modules by heading text
    for (const h of doc.querySelectorAll("h2:not([data-sd-hidden]), h3:not([data-sd-hidden])")) {
      const text = h.textContent && h.textContent.trim();
      if (!text || !MODULE_TEXT.test(text)) continue;
      // Walk up to the first ancestor that is a direct child of the feed list.
      let box = h;
      for (let i = 0; i < 8 && box.parentElement && box.parentElement.getAttribute("role") !== "main"; i++) {
        box = box.parentElement;
      }
      SD.hide(box, "module");
    }
  });
})();
