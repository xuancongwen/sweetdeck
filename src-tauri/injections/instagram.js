/* ==========================================================================
 * SweetDeck — Instagram runtime cleaner
 *
 * Instagram's web app shares Threads' stack, so class names are unusable and
 * this relies on structure and layout facts:
 *   • the desktop rail is a tall, narrow, fixed box hugging the left edge,
 *   • the stories tray is a horizontal list whose items draw their ring on a
 *     <canvas>,
 *   • sponsored posts are <article>s whose header carries the visible word
 *     "Sponsored" (or an "About ads" link),
 *   • suggestion modules carry a heading like "Suggested for you",
 *   • "Open Instagram" / "Use the app" prompts are fixed boxes with a short
 *     CTA as their text (app-store links are already covered by common.js).
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const PROMO_TEXT = /^(get (the )?app|open (in )?(the )?app|open instagram|use (the )?app|switch to (the )?app|install( instagram)?|download)$/i;
  const MODULE_TEXT = /^(suggested for you|suggested posts|suggested reels|suggested accounts|reels|trending|threads for you|you might like|see more from)/i;
  const AD_MARKERS = 'a[href*="/ads/about"], a[href*="ads/about"], [aria-label="Sponsored"], a[aria-label^="Sponsored"]';

  function isLeftRail(el) {
    const r = el.getBoundingClientRect();
    return r.x <= 4 && r.width > 0 && r.width <= 110 && r.height >= innerHeight * 0.6;
  }

  function isSponsored(article) {
    if (article.querySelector(AD_MARKERS)) return true;
    // The label sits in the post header, above any media or caption: only
    // short text nodes near the top count, so a caption that merely contains
    // the word does not hide the post.
    const top = article.getBoundingClientRect().top;
    for (const el of article.querySelectorAll("span, a, div")) {
      const t = (el.innerText || "").trim();
      if (t !== "Sponsored" && t !== "Paid partnership") continue;
      if (el.getBoundingClientRect().top - top < 120) return true;
    }
    return false;
  }

  /** The row to hide for a heading: its article, else a box that holds no posts. */
  function rowOf(h) {
    const article = h.closest("article");
    if (article) return article;
    let box = h;
    for (let i = 0; i < 8 && box.parentElement && box.parentElement.getAttribute("role") !== "main"; i++) {
      const parent = box.parentElement;
      // Never swallow the feed itself: stop below a box that contains posts
      // or spans most of the viewport.
      if (parent.querySelector("article") || parent.getBoundingClientRect().height > innerHeight * 0.7) break;
      box = parent;
    }
    return box;
  }

  SD.register((doc) => {
    const navHidden = !doc.documentElement.classList.contains("sd-nav-visible");

    // 1. Fixed/sticky boxes: desktop left rail, promo bars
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

    // 2. Stories tray: a list of at least three items drawing canvas rings,
    //    laid out side by side (the carousel is wider than it is tall).
    for (const list of doc.querySelectorAll("ul:not([data-sd-hidden])")) {
      const rings = list.querySelectorAll(":scope > li canvas").length;
      if (rings < 3) continue;
      const r = list.getBoundingClientRect();
      if (r.width > r.height * 2) SD.hide(list.closest('[role="presentation"], section') || list, "stories");
    }

    // 3. Sponsored posts
    for (const article of doc.querySelectorAll("article:not([data-sd-checked])")) {
      article.dataset.sdChecked = "1";
      if (isSponsored(article)) SD.hide(article, "sponsored");
    }

    // 4. Suggestion modules by heading text
    for (const h of doc.querySelectorAll('h2:not([data-sd-hidden]), h3:not([data-sd-hidden]), h4:not([data-sd-hidden]), [role="heading"]:not([data-sd-hidden])')) {
      const text = h.textContent && h.textContent.trim();
      if (!text || text.length > 40 || !MODULE_TEXT.test(text)) continue;
      SD.hide(rowOf(h), "module");
    }
  });
})();
