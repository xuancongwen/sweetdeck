// SweetDeck marketing site. Three jobs, no dependencies:
//  1. fill the mock columns with skeleton posts (deterministic per seed),
//  2. scale the fixed-size window mock to the width it has,
//  3. drive the column-width demo.

(() => {
  // --- 1. skeleton feeds ------------------------------------------------
  const rnd = (seed) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const AV = ["#e8a24a", "#5aa0e8", "#8f6ae8", "#4fb37a", "#e86a6a", "#c0c0c0", "#e8c84a", "#4ac8e8"];
  const IMG = [["#1f3b5c", "#2f6f9f"], ["#4a2f5c", "#9f5fb3"], ["#2f5c3b", "#5fa36f"], ["#5c3b2f", "#b3785f"], ["#2b2b2b", "#5a5a5a"]];

  const post = (r) => {
    const lines = 1 + Math.floor(r() * 3);
    const hasImg = r() < 0.35;
    const av = AV[Math.floor(r() * AV.length)];
    const img = IMG[Math.floor(r() * IMG.length)];
    let html = `<div class="post" style="--av:${av}"><span class="post__av"></span><div>`;
    html += `<div class="post__name" style="--nw:${50 + Math.floor(r() * 60)}px"><b></b><i></i></div>`;
    for (let i = 0; i < lines; i++) {
      const w = i === lines - 1 ? 35 + r() * 55 : 80 + r() * 20;
      html += `<div class="line" style="--lw:${w.toFixed(0)}%"></div>`;
    }
    if (hasImg) html += `<div class="post__img" style="--ih:${120 + Math.floor(r() * 80)}px;--img-a:${img[0]};--img-b:${img[1]}"></div>`;
    html += `<div class="post__acts"><i></i><i></i><i></i><i></i></div></div></div>`;
    return html;
  };

  document.querySelectorAll(".feed").forEach((feed) => {
    const r = rnd(Number(feed.dataset.seed || 1));
    const live = !feed.classList.contains("feed--static");
    const n = live ? 9 : 6;
    let posts = "";
    for (let i = 0; i < n; i++) posts += post(r);
    // Live feeds loop: the track holds the posts twice and slides by half.
    feed.innerHTML = `<div class="feed__track">${posts}${live ? posts : ""}</div>`;
    if (live) {
      feed.style.setProperty("--dur", `${feed.dataset.speed || 40}s`);
      feed.classList.add("is-live");
    }
  });

  // --- 2. scale the window mock -----------------------------------------
  document.querySelectorAll(".stage").forEach((stage) => {
    const design = Number(stage.dataset.scale || 1280);
    const child = stage.firstElementChild;
    const fit = () => {
      const s = Math.min(1, stage.clientWidth / design);
      child.style.transform = `scale(${s})`;
      stage.style.height = `${child.offsetHeight * s}px`;
    };
    new ResizeObserver(fit).observe(stage);
    fit();
  });

  // --- copy the launch code ------------------------------------------------
  const copy = document.getElementById("copy-code");
  const code = document.getElementById("launch-code");
  if (copy && code && navigator.clipboard) {
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code.textContent.trim());
        copy.textContent = "Copied";
        copy.classList.add("is-done");
        setTimeout(() => { copy.textContent = "Copy"; copy.classList.remove("is-done"); }, 1600);
      } catch { /* clipboard blocked: the code is still selectable */ }
    });
  } else if (copy) {
    copy.hidden = true;
  }

  // --- 3. width demo ------------------------------------------------------
  const slider = document.getElementById("demo-width");
  const out = document.getElementById("demo-width-value");
  const deck = document.getElementById("minideck");
  if (slider && deck) {
    const apply = (v) => {
      deck.style.setProperty("--cw", v);
      out.value = v;
      out.textContent = v;
    };
    slider.addEventListener("input", () => { apply(slider.value); stop(); });

    // Until the visitor touches the slider, it sweeps on its own.
    let t = 0, dir = 1, timer = null;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const tick = () => {
      t += dir * 10;
      if (t >= 640) dir = -1; else if (t <= 320) dir = 1;
      slider.value = t;
      apply(t);
    };
    const start = () => { if (!reduce && !timer) { t = Number(slider.value); timer = setInterval(tick, 70); } };
    const stop = () => { clearInterval(timer); timer = null; };
    new IntersectionObserver(([e]) => (e.isIntersecting ? start() : stop()), { threshold: 0.4 }).observe(deck);
  }
})();
