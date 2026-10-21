/* ==========================================================================
 * SweetDeck — Bluesky runtime cleaner
 *
 * Mostly a no-op: Bluesky has no ads and good test ids. We only hide the
 * floating compose button when nav is hidden (it has no testid on web) and
 * suggestion modules ("Suggested follows", "Discover feeds").
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const MODULE_TEXT = /^(suggested (for you|follows|accounts)|discover (new )?feeds|feeds for you)$/i;

  SD.register((doc) => {
    const navHidden = !doc.documentElement.classList.contains("sd-nav-visible");

    if (navHidden) {
      // Floating "New post" button: a fixed box with aria-label "New post".
      doc.querySelectorAll('[aria-label="New post"], [aria-label="Compose new post"]').forEach((el) => {
        const box = SD.fixedAncestor(el) || el;
        SD.hide(box, "fab");
      });
    }

    for (const h of doc.querySelectorAll("h2:not([data-sd-hidden]), h3:not([data-sd-hidden]), [role=\"heading\"]:not([data-sd-hidden])")) {
      const text = h.textContent && h.textContent.trim();
      if (text && MODULE_TEXT.test(text)) {
        let box = h;
        for (let i = 0; i < 6 && box.parentElement && !box.parentElement.matches("[data-testid$='Feed'], [data-testid='homeScreen'], main"); i++) {
          box = box.parentElement;
        }
        SD.hide(box, "module");
      }
    }
  });
})();
