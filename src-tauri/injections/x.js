/* ==========================================================================
 * SweetDeck — X (x.com) runtime cleaner
 *
 * Handles what CSS cannot express:
 *   • promoted posts that carry no placementTracking wrapper but show an
 *     "Ad" label in the post header,
 *   • dynamically inserted "Get the app" sheets (covered by common.js),
 *   • "Trending now" / "Who to follow" modules identified only by heading text.
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const CELL = 'div[data-testid="cellInnerDiv"]';
  const MODULE_HEADINGS = /^(who to follow|trending now|what.s happening|subscribe to premium|you might like|more tweets|discover more)$/i;

  function cellOf(el) {
    return el.closest(CELL) || el.closest("article") || el;
  }

  function isAdArticle(article) {
    if (article.querySelector('[data-testid="placementTracking"]')) return true;
    // "Ad" badge: a short span in the header area, not inside the post text.
    for (const span of article.querySelectorAll("span")) {
      if (span.closest('[data-testid="tweetText"]')) continue;
      const t = span.textContent && span.textContent.trim();
      if (t === "Ad" || t === "Promoted") return true;
    }
    return false;
  }

  SD.register((doc) => {
    // 1. Promoted posts
    for (const article of doc.querySelectorAll('article[data-testid="tweet"]:not([data-sd-checked])')) {
      article.dataset.sdChecked = "1";
      if (isAdArticle(article)) SD.hide(cellOf(article), "promoted");
    }

    // 2. Feed modules with a recognisable heading
    for (const h of doc.querySelectorAll(`${CELL}:not([data-sd-hidden]) h2`)) {
      const text = h.textContent && h.textContent.trim();
      if (text && MODULE_HEADINGS.test(text)) {
        const cell = cellOf(h);
        SD.hide(cell, "module");
        // Modules usually span several cells: the heading, N items, "Show more".
        let next = cell.nextElementSibling;
        for (let i = 0; i < 6 && next && next.matches(CELL); i++) {
          if (next.querySelector('article[data-testid="tweet"]')) break;
          SD.hide(next, "module");
          next = next.nextElementSibling;
        }
      }
    }
  });
})();
