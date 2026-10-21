/* ==========================================================================
 * SweetDeck — Mastodon runtime cleaner
 *
 * Mastodon is well-behaved; CSS does all the heavy lifting. This script
 * only hides the "Download the app" / "Install Mastodon" prompts that some
 * instances inject as dismissable banners.
 * ========================================================================== */
(() => {
  const SD = window.__sweetdeck;
  const PROMO_TEXT = /(get the app|download the app|install mastodon|mobile apps)/i;

  SD.register((doc) => {
    for (const el of doc.querySelectorAll(".dismissable-banner:not([data-sd-hidden]), .notification-banner:not([data-sd-hidden])")) {
      if (PROMO_TEXT.test(el.textContent || "")) SD.hide(el, "promo");
    }
  });
})();
