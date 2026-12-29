(function () {
  "use strict";

  // ---------------------------------------------------------------
  // Auth — same pattern as public/app/app.js: cookie-first (same-
  // origin tab, credentials:'include' just works), bearer token
  // stored/sent if we ever get one back, forward-compatible with a
  // future Capacitor wrap. Shared `users`/`sessions` table with
  // N38YO per the locked scoping decision — a reader signed in on
  // one product is signed in on both.
  // ---------------------------------------------------------------
  const TOKEN_KEY = "source_app_token";

  function getToken() { return localStorage.getItem(TOKEN_KEY) || ""; }
  function setToken(t) {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  }

  // The service worker answers these data endpoints from its cache straight away and only
  // refreshes the cache for the NEXT request, so a plain re-fetch shows the previous copy.
  // The Refresh button turns forceFresh on, and a no-cache request makes the worker step aside
  // and let the request go to the network.
  const SWR_DATA_PATHS = new Set(["/api/dispatches", "/api/actions-feed", "/api/nerve-center/bluesky", "/api/nerve-center/chatter", "/api/sources", "/api/video-feed"]);
  let forceFresh = false;
  async function api(path, opts = {}) {
    // Revalidate instead of busting the URL: the service worker steps aside for a
    // no-cache request and the browser sends the ETag, so a Refresh with nothing new
    // costs a 304 with no body instead of a full re-download of the wire.
    if (forceFresh && SWR_DATA_PATHS.has(path) && !opts.method) opts = Object.assign({}, opts, { cache: "no-cache" });
    const headers = Object.assign({}, opts.headers || {});
    const token = getToken();
    if (token) headers["Authorization"] = "Bearer " + token;
    if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    const res = await fetch(path, Object.assign({}, opts, { headers, credentials: "include" }));
    let data = null;
    try { data = await res.json(); } catch (e) { /* not all responses are JSON */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let currentUser = null;
  async function refreshSession() {
    try {
      const data = await api("/api/me");
      currentUser = (data && data.user) || null;
    } catch (e) { currentUser = null; }
    if (sprayBarData && sprayBarData._fallback) sprayBarData = null; // re-read pills for whoever is signed in now
    if (currentUser && localStorage.getItem("source_onboarding_pending")) {
      setTimeout(() => { applyPendingOnboarding(); }, 0);
    }
    myFeedPromise = null; // re-read My Feed state for whoever is signed in now
    if (currentUser && (localStorage.getItem(FEED_EDITS_KEY) || localStorage.getItem(FEED_MUTES_KEY))) {
      setTimeout(() => { applyHeldFeedEdits(); }, 0);
    }
    if (currentUser && localStorage.getItem("source_support_local")) {
      setTimeout(() => { applySupportLocal(); }, 0);
    }
    return currentUser;
  }

  // ---------------------------------------------------------------
  // Capacitor Universal Link handoff — the in-app counterpart to
  // Android/iOS "open this link in the app instead of the browser".
  // iOS hands the app the ORIGINAL emailed verify URL (token=..., not
  // yet exchanged), NOT the server's 302 redirect target, because a
  // Universal Link is intercepted client-side before any network
  // request happens. So unlike the plain `?auth_token=` capture below
  // (used when a plain browser tab follows the real redirect chain),
  // this path has to call /api/auth/verify itself to exchange the raw
  // magic-link token for a real session token. Wired up from the
  // Capacitor App plugin listener registered in DOMContentLoaded,
  // below — see that block for why this only ever fires natively.
  // ---------------------------------------------------------------
  // Links the iPhone widget opens: source://story?id=<id> opens that story in Full coverage (or its page),
  // source://read?top=1 (or ?unread=1) opens Read from the top. Anything else is ignored.
  let pendingWidgetStory = null;
  function consumePendingWidgetStory() {
    const id = pendingWidgetStory;
    if (!id || !lastAllShown || !lastAllShown.length) return;
    pendingWidgetStory = null;
    let sid = null;
    topClusters.forEach((c, key) => { if (!sid && c.items.some(x => String(x.id) === id)) sid = key; });
    if (sid) openFullCoverage(sid);
    else location.assign(`/source/?story=${encodeURIComponent(id)}`);
  }
  function handleSourceSchemeUrl(raw) {
    let u;
    try { u = new URL(raw); } catch (_) { return false; }
    if (u.protocol !== "source:") return false;
    const where = (u.hostname || u.pathname || "").replace(/\//g, "");
    if (where === "story") {
      const id = u.searchParams.get("id") || "";
      if (/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        // Open the whole story (Full coverage) when it is in a Top Stories group on Read;
        // otherwise fall back to the story page. Waits for Read to load its stories.
        pendingWidgetStory = id;
        try { if (lensName()) toggleActiveSpray("all"); } catch (_) {}
        try { switchTab("read"); window.scrollTo(0, 0); } catch (_) {}
        setTimeout(() => { if (pendingWidgetStory === id) { pendingWidgetStory = null; location.assign(`/source/?story=${encodeURIComponent(id)}`); } }, 7000);
        consumePendingWidgetStory();
      }
      return true;
    }
    if (where === "read") {
      try { switchTab("read"); window.scrollTo(0, 0); } catch (_) {}
      return true;
    }
    return true; // our scheme, nothing to do
  }

  async function handleIncomingAuthUrl(urlString) {
    let incoming;
    try { incoming = new URL(urlString); } catch (e) { return; }
    const sessionToken = incoming.searchParams.get("auth_token");
    const magicToken = incoming.searchParams.get("token");
    if (sessionToken) {
      setToken(sessionToken);
    } else if (magicToken) {
      try {
        const data = await api(`/api/auth/verify?token=${encodeURIComponent(magicToken)}&format=json`);
        if (data && data.token) setToken(data.token);
      } catch (e) {
        toast("That sign-in link didn't work — try requesting a new one.");
        return;
      }
    } else {
      return; // not an auth-related link, nothing for us to do
    }
    await refreshSession();
    renderActiveTab();
    renderDesktopSidePanel();
    toast(currentUser ? `Signed in as ${currentUser.email}` : "That sign-in link didn't work.");
  }

  // ---------------------------------------------------------------
  // In-app browser (native Capacitor app only) — the in-app counterpart
  // to Bluesky/Twitter's own in-app link handling (SFSafariViewController
  // on iOS, Chrome Custom Tabs on Android): tapping ANY outbound
  // target="_blank" link opens it in the OS's own secure browser overlay
  // instead of exiting to the system browser app, then dismisses back
  // into SOURCE! on close. Deliberately shows the raw third-party page
  // with no added chrome — this does NOT route through SOURCE!'s own
  // reader-mode extraction, matching the Bluesky/Twitter precedent and
  // keeping this a separate, deliberate feature from reader mode.
  //
  // Implemented as a single delegated click listener rather than
  // touching each of the ~30 target="_blank" anchor call sites
  // individually — safer (nothing to miss or mismatch across a large,
  // repeated markup pattern) and automatically covers any future
  // target="_blank" link added anywhere in the app without needing to
  // remember to wire it up. On plain web/PWA (window.Capacitor absent
  // or not native), this listener attaches but its native-platform
  // check always fails, so target="_blank" anchors behave completely
  // untouched — normal new-tab behavior, zero change.
  // ---------------------------------------------------------------
  function isNativeApp() {
    return !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  }

  // ---------------------------------------------------------------
  // "Get the app" strip. Web visitors only: hidden inside the native app
  // and the installed home-screen app, and after a dismissal. iPhone
  // Safari already gets Apple's own Smart App Banner from the
  // apple-itunes-app meta tag, so the strip stays out of its way there.
  // ---------------------------------------------------------------
  let getAppInlineHtml = "";
  function placeGetAppInline() {
    if (!getAppInlineHtml || document.querySelector(".get-app-inline")) return;
    const lastTop = Array.from(document.querySelectorAll("#main .mc-list .mc-row.mc-top")).pop();
    if (!lastTop) return;
    const d = document.createElement("div");
    d.className = "get-app-inline";
    d.innerHTML = getAppInlineHtml;
    lastTop.insertAdjacentElement("afterend", d);
    const x = d.querySelector(".get-app-x");
    if (x) x.addEventListener("click", () => {
      getAppInlineHtml = "";
      d.remove();
      try { localStorage.setItem("sourceGetAppDismissed", "1"); } catch (e) { /* ignore */ }
    });
  }
  function initGetAppStrip() {
    const el = document.getElementById("getAppStrip");
    if (!el) return;
    if (isNativeApp() || isStandaloneApp()) return;
    try { if (localStorage.getItem("sourceGetAppDismissed") === "1") return; } catch (e) { /* storage blocked: just show it */ }
    const ua = navigator.userAgent || "";
    const isIOS = /iPhone|iPad|iPod/.test(ua);
    const isIOSSafari = isIOS && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    if (isIOSSafari) return;
    let href, label;
    if (isIOS) {
      href = "https://apps.apple.com/us/app/source-news-reader/id6814234005";
      label = "Get the app";
    } else if (/Android/.test(ua)) {
      href = "https://play.google.com/store/apps/details?id=com.newsfor38yearolds.source";
      label = "Get it on Google Play";
    } else {
      href = "/home/#get";
      label = "Get the app";
    }
    el.innerHTML = `<a class="get-app-link" href="${href}" ${href.startsWith("http") ? 'target="_blank" rel="noopener"' : ""}>${label} &rarr;</a>` +
      `<button type="button" class="get-app-x" aria-label="Dismiss">&times;</button>`;
    el.hidden = true; // shown inline under the three Top Stories instead (see placeGetAppInline)
    getAppInlineHtml = el.innerHTML;
    el.querySelector(".get-app-x").addEventListener("click", () => {
      getAppInlineHtml = "";
      document.querySelectorAll(".get-app-inline").forEach(n => n.remove());
      try { localStorage.setItem("sourceGetAppDismissed", "1"); } catch (e) { /* ignore */ }
    });
  }

  function setupInAppBrowserLinkHandling() {
    document.addEventListener("click", (e) => {
      if (!isNativeApp()) return; // plain web/PWA: leave target="_blank" behavior untouched
      if (!(window.Capacitor.Plugins && window.Capacitor.Plugins.Browser)) return; // plugin not available for some reason — fall back to default
      const link = e.target.closest && e.target.closest('a[target="_blank"]');
      if (!link || !link.href) return;
      e.preventDefault();
      window.Capacitor.Plugins.Browser.open({ url: link.href }).catch(() => {
        // Fallback if the native Browser plugin call itself fails for
        // any reason — still let the reader get to the page somehow.
        window.open(link.href, "_blank", "noopener");
      });
    }, true); // capture phase — runs before any other click handler on the link
  }

  // ---------------------------------------------------------------
  // Layout mode — Mobile (bottom tab bar, single column) vs Desktop
  // (top nav, reader pane + feed). Same theme/components either
  // way — this swaps ARRANGEMENT, not color scheme. Defaults to
  // Mobile. REVIEW-ONLY control now: it doesn't live inside the app
  // header anymore, it's rendered into #layoutReview, a fixed-to-
  // viewport element that sits outside the phone-frame preview so
  // it never shows up as an in-product control for a real reader —
  // it's here for looking at both arrangements during development.
  // ---------------------------------------------------------------
  const LAYOUT_KEY = "source_layout_mode";
  const LAYOUT_REVIEW_BREAKPOINT = 700; // matches the CSS breakpoint that hides the review toggle below this width

  // iOS Safari has no scroll anchoring, so taking a picture out of the list while
  // it is above the visible area shoves everything up under the reader's finger.
  // Remove it and scroll by the same amount so what is on screen stays put.
  window.n38DropPicture = function (el) {
    try {
      if (!el || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      const above = r.top < 0 && (window.scrollY || 0) > 0;
      const h = r.height;
      el.remove();
      if (above && h) window.scrollBy(0, -h);
    } catch (e) { try { el.remove(); } catch (e2) { /* gone */ } }
  };
  function getLayoutMode() {
    const stored = localStorage.getItem(LAYOUT_KEY);
    // No explicit choice yet (first visit, or nothing ever saved) ->
    // default based on actual screen width: a genuinely wide screen
    // gets the Desktop experience out of the box, a real phone still
    // gets Mobile. Once a reader explicitly picks one via the PREVIEW
    // toggle, that stored choice always wins over this width guess.
    const resolved = stored || (window.innerWidth >= LAYOUT_REVIEW_BREAKPOINT ? "desktop" : "mobile");
    // The Desktop preview toggle only exists (visually) at >=700px — it's a review tool for
    // wide screens, not a real reader-facing setting. If a narrow viewport somehow has
    // "desktop" stored (e.g. localStorage carried over from testing on a wider screen, or a
    // resize), never actually render Desktop there: there'd be no way to switch back, since
    // the only control for it is hidden below this width. Mobile is always safe/correct below
    // the breakpoint regardless of what's stored.
    if (resolved === "desktop" && window.innerWidth < LAYOUT_REVIEW_BREAKPOINT) {
      return "mobile";
    }
    return resolved;
  }

  function setLayoutMode(mode) {
    localStorage.setItem(LAYOUT_KEY, mode);
    document.body.dataset.layout = mode;
    renderLayoutReview();
    renderViewMenu();
    renderActiveTab();
    renderDesktopSidePanel();
  }

  function renderLayoutReview() {
    const el = document.getElementById("layoutReview");
    if (!el) return;
    const mode = getLayoutMode();
    el.innerHTML = `
      <span class="layout-review-label">PREVIEW</span>
      <button class="layout-review-btn${mode === "mobile" ? " active" : ""}" data-mode="mobile">MOBILE</button>
      <button class="layout-review-btn${mode === "desktop" ? " active" : ""}" data-mode="desktop">DESKTOP</button>`;
    el.querySelectorAll(".layout-review-btn").forEach(btn => {
      btn.addEventListener("click", () => setLayoutMode(btn.dataset.mode));
    });
  }

  // ---------------------------------------------------------------
  // Read display — Headlines Only (compact, RSS-style) vs Expanded
  // (image + excerpt, post/social-style). Doubles as the Desktop
  // reader's feed-list style, per Jason's spec: the right-hand feed
  // can be "rss style or post/notes/social media style" — same
  // toggle, one control, both surfaces read it.
  // ---------------------------------------------------------------
  const READ_DISPLAY_KEY = "source_read_display";

  function getReadDisplay() {
    // Classic (the 3-pane Google Reader layout) is now the default —
    // it only actually renders on Desktop layout though; the existing
    // trap-avoidance check in renderRead() downgrades to "expanded" and
    // persists that the moment a reader is on Mobile layout, same as it
    // already does for anyone who explicitly picked Classic and then
    // opened the app on a phone.
    // Default by layout: phones open in Headlines Only (the dense,
    // Google-Reader-style RSS list); desktop keeps Classic. An explicit
    // pick in the VIEW menu always wins.
    // One-time (Oct 2026): phones move to Classic, the Google-Reader-style
    // list. Overrides an earlier saved pick exactly once; any pick made in
    // the VIEW menu afterwards is respected.
    if (!localStorage.getItem("source_display_v2")) {
      localStorage.setItem("source_display_v2", "1");
      if (getLayoutMode() !== "desktop") localStorage.setItem(READ_DISPLAY_KEY, "classic");
    }
    // Nov 2026: phones default to Scroll (a picture under each headline), desktop
    // keeps Classic. One-time: phones still on the Oct migration's Classic move to
    // Scroll once; any pick made in the VIEW menu afterwards is respected.
    if (!localStorage.getItem("source_display_v3")) {
      localStorage.setItem("source_display_v3", "1");
      if (getLayoutMode() !== "desktop" && localStorage.getItem(READ_DISPLAY_KEY) === "classic") {
        localStorage.setItem(READ_DISPLAY_KEY, "scroll");
      }
    }
    const saved = localStorage.getItem(READ_DISPLAY_KEY);
    if (saved) return saved;
    return getLayoutMode() === "desktop" ? "classic" : "scroll";
  }

  function setReadDisplay(mode) {
    localStorage.setItem(READ_DISPLAY_KEY, mode);
    renderViewMenu();
    if (activeTab === "read") renderRead();
    if (activeTab === "buzz") renderBuzz();
    renderDesktopSidePanel();
  }

  // ---------------------------------------------------------------
  // Columns — Desktop-only VIEW mode: several independent Scroll-style
  // feeds side by side, each tied to its own RSS Pack you pick when you
  // open it (not the Read toggle bar's selection — these are separate).
  // Starts at 2 empty columns, "+" opens more (capped), "×" closes one
  // back down (never below 1, so there's always something to look at).
  // Column choices persist locally the same way the toggle bar's order
  // does — this is a personal layout preference, not shared/synced data.
  // ---------------------------------------------------------------
  const READ_COLUMNS_KEY = "source_read_columns";
  const MAX_READ_COLUMNS = 4;
  let readColumns = null; // array of RSS Pack slugs (or null = unassigned), lazy-loaded
  let columnPickerOpenIndex = null;

  function loadReadColumns() {
    try {
      const raw = JSON.parse(localStorage.getItem(READ_COLUMNS_KEY));
      if (Array.isArray(raw) && raw.length > 0) return raw.slice(0, MAX_READ_COLUMNS);
    } catch (e) { /* fall through to default */ }
    return [null, null];
  }

  function saveReadColumns() {
    localStorage.setItem(READ_COLUMNS_KEY, JSON.stringify(readColumns));
  }

  // ---------------------------------------------------------------
  // Display sheet (sliders icon in the header). Replaces the old VIEW menu.
  // Row width only exists on tablets and desktop; phones never see that row.
  // ---------------------------------------------------------------
  const ROW_WIDTH_KEY = "source_row_width";
  const IMAGES_OFF_KEY = "source_images_off";
  function getRowWidth() {
    try { const v = localStorage.getItem(ROW_WIDTH_KEY); if (v === "wide" || v === "full") return v; } catch (_) {}
    return "comfortable";
  }
  function applyDisplayPrefs() {
    document.body.dataset.rowwidth = getRowWidth();
    let off = false;
    try { off = localStorage.getItem(IMAGES_OFF_KEY) === "1"; } catch (_) {}
    document.body.classList.toggle("imgs-off", off);
  }
  function openDisplaySheet(part) {
    applyDisplayPrefs();
    const mode = getReadDisplay();
    const imgsOff = document.body.classList.contains("imgs-off");
    const seg = (items, cur, attr) => `<div class="disp-seg">${items.map(([v, l]) => `<button type="button" class="disp-opt${v === cur ? " on" : ""}" data-${attr}="${v}">${l}</button>`).join("")}</div>`;
    const styles = [["headlines", "Headlines"], ["expanded", "Expanded"], ["scroll", "Scroll"], ["classic", "Classic"]];
    if (getLayoutMode() === "desktop") styles.splice(3, 0, ["columns", "Columns"]);
    const relOk = relevanceAvailable();
    const el = openOpmlSheet(`
      <div class="spray-picker-head"><span><strong>Display</strong></span><button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button></div>
      <div class="disp-row"><div class="disp-label">Row view<span>For stories below Top Stories</span></div>${seg(styles, mode, "ls")}</div>
      <div class="disp-row disp-inline"><div class="disp-label">Top Stories<span>The ${topSize()} topics most of your sources cover</span></div><button type="button" class="disp-switch${topN > 0 ? " on" : ""}" id="dispTop" role="switch" aria-checked="${topN > 0}">${topN > 0 ? "On" : "Off"}</button></div>
      <div class="disp-row"><div class="disp-label">Top Stories look<span>Pictures use the post\u2019s own image, then the outlet\u2019s logo</span></div>${seg([["picture", "With pictures"], ["compact", "Compact"]], topStyle(), "tss")}</div>
      <div class="disp-row"><div class="disp-label">Stories shown<span>At a time, then Next</span></div>${seg([["3", "3"], ["5", "5"]], String(topSize()), "tsn")}</div>
      <div class="disp-row disp-inline"><div class="disp-label">Images<span>Show pictures on stories</span></div><button type="button" class="disp-switch${imgsOff ? "" : " on"}" id="dispImgs" role="switch" aria-checked="${!imgsOff}">${imgsOff ? "Off" : "On"}</button></div>
      <div class="disp-row"><div class="disp-label">Order below Top Stories<span>${oldestChosen() ? "Oldest first." : relevanceOn ? "Stories your sources agree on come first, then newest first." : "Newest first."}</span></div>${seg([["time", "Newest first"], ["old", "Oldest first"], ["rel", "Relevance"]], oldestChosen() ? "old" : relevanceOn ? "rel" : "time", "sort")}</div>
      <button type="button" class="disp-link" id="dispMutes">Muted words and hidden sources</button>
      <button type="button" class="disp-link" id="dispImport">Bring your sources from another reader</button>`);
    const again = () => { openDisplaySheet(part); if (activeTab === "you") renderYou(); };
    // From a sentence on You, show only that part of the same sheet.
    if (part) {
      const keep = part === "top" ? ["Top Stories", "Top Stories look", "Stories shown", "Order below Top Stories"] : ["Row view", "Images"];
      el.querySelectorAll(".disp-row").forEach(r => { const l = r.querySelector(".disp-label"); if (!keep.includes(l.firstChild.textContent)) r.remove(); });
      el.querySelectorAll(".disp-link").forEach(b => b.remove());
    }
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    el.addEventListener("click", (ev) => { if (ev.target === el) closeTuneSheet(); });
    el.querySelectorAll("[data-ls]").forEach(b => b.addEventListener("click", () => { closeTuneSheet(); setReadDisplay(b.dataset.ls); if (activeTab === "you") renderYou(); }));
    el.querySelectorAll("[data-sort]").forEach(b => b.addEventListener("click", () => { setOldestFirst(b.dataset.sort === "old"); setRelevance(b.dataset.sort === "rel"); again(); }));
    el.querySelectorAll("[data-tss]").forEach(b => b.addEventListener("click", () => { try { localStorage.setItem(TS_STYLE_KEY, b.dataset.tss); } catch (_) {} topPage = 0; renderReadBody(lastAllShown, lastTrending); again(); }));
    el.querySelectorAll("[data-tsn]").forEach(b => b.addEventListener("click", () => { try { localStorage.setItem(TS_SIZE_KEY, b.dataset.tsn); } catch (_) {} topPage = 0; renderReadBody(lastAllShown, lastTrending); again(); }));
    el.querySelector("#dispTop")?.addEventListener("click", () => { setTopN(topN > 0 ? 0 : 3); again(); });
    el.querySelector("#dispImgs")?.addEventListener("click", () => { try { localStorage.setItem(IMAGES_OFF_KEY, imgsOff ? "0" : "1"); } catch (_) {} applyDisplayPrefs(); again(); });
    el.querySelector("#dispMutes")?.addEventListener("click", () => { closeTuneSheet(); openYourFeedScreen(); });
    el.querySelector("#dispImport")?.addEventListener("click", () => { closeTuneSheet(); openImportSheet(); });
  }
  applyDisplayPrefs();

  function renderViewMenu() {
    const el = document.getElementById("viewMenu");
    if (!el) return;
    const mode = getReadDisplay();
    el.innerHTML = `
      <button class="view-menu-btn" id="viewMenuBtn" aria-haspopup="true" aria-expanded="false">VIEW ▾</button>
      <div class="view-menu-list" id="viewMenuList" hidden>
        <button class="view-menu-item${mode === "headlines" ? " active" : ""}" data-action="headlines">Headlines Only</button>
        <button class="view-menu-item${mode === "expanded" ? " active" : ""}" data-action="expanded">Expanded</button>
        <button class="view-menu-item${mode === "scroll" ? " active" : ""}" data-action="scroll">Scroll</button>
        ${getLayoutMode() === "desktop" ? `<button class="view-menu-item${mode === "columns" ? " active" : ""}" data-action="columns">Columns</button>` : ""}
        <button class="view-menu-item${mode === "classic" ? " active" : ""}" data-action="classic">Classic</button>
        <div class="view-menu-sep"></div>
        <button class="view-menu-item" data-action="customize">Feeds and RSS Packs</button>
      </div>`;
    const btn = document.getElementById("viewMenuBtn");
    const list = document.getElementById("viewMenuList");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const opening = list.hidden;
      list.hidden = !opening;
      btn.setAttribute("aria-expanded", String(opening));
    });
    list.querySelectorAll(".view-menu-item").forEach(item => {
      item.addEventListener("click", () => {
        list.hidden = true;
        btn.setAttribute("aria-expanded", "false");
        const action = item.dataset.action;
        if (action === "customize") { switchTab("sources"); return; }
        setReadDisplay(action);
      });
    });
  }

  // ---------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------
  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function relTime(dateStr) {
    if (!dateStr) return "";
    const diffMs = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "now";
    if (mins < 60) return mins + "m";
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + "h";
    return Math.floor(hrs / 24) + "d";
  }

  // Deterministic small color for an outlet's initial-avatar chip — no
  // per-outlet icon assets exist in this codebase yet, so this gives
  // each source a stable, distinct visual identity for free.
  function outletHue(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return h % 360;
  }

  function outletChip(name) {
    const label = (name || "Unknown").trim();
    const initial = label.charAt(0).toUpperCase() || "?";
    return `<span class="outlet-chip"><span class="outlet-avatar" style="background:hsl(${outletHue(label)} 55% 42%)">${escapeHtml(initial)}</span>${escapeHtml(label)}</span>`;
  }

  // Play > Videos: real channel logos. A video's channel logo is the YouTube channel avatar the server passes
  // along (curated channels); otherwise the outlet logo the server already collects; initials if neither loads.
  function channelLogoUrl(d) {
    const n = (d.outlet || d.source || "").trim();
    return d.channel_logo || (n ? `/api/logo?o=${encodeURIComponent(n)}` : "");
  }
  function outletChipD(d) {
    if (!d.is_video) return outletChipD(d);
    const label = (d.outlet || d.source || "Unknown").trim();
    const src = channelLogoUrl(d);
    if (!src) return outletChip(label);
    const ini = `<span class=&quot;outlet-avatar&quot; style=&quot;background:hsl(${outletHue(label)} 55% 42%)&quot;>${escapeHtml(label.charAt(0).toUpperCase() || "?")}</span>`;
    return `<span class="outlet-chip"><img class="outlet-avatar outlet-logo" src="${escapeHtml(src)}" alt="" loading="lazy" onerror="this.outerHTML='${ini}'">${escapeHtml(label)}</span>`;
  }
  // The lead video picture: ask for the largest YouTube still, fall back to the one we were given.
  function ytBig(u) {
    return /^https:\/\/i\d?\.ytimg\.com\/vi\//.test(u || "") ? u.replace(/\/(default|mqdefault|hqdefault|sddefault)\.jpg(\?.*)?$/, "/maxresdefault.jpg") : u;
  }

  // Per-article tip/subscribe support link. Tip beats subscribe — only
  // one ever shown, since a tip_url usually implies a subscribe path
  // exists too and showing both is redundant (same priority rule
  // already used by the homepage Sources box and the Bluesky headline
  // bot's post format). Returns null when a dispatch has neither, so
  // callers can skip rendering entirely rather than showing an empty/
  // disabled state.
  function tipSubscribeInfo(d) {
    const outlet = (d.outlet || d.source || "").trim();
    if (d.tip_url) return { url: d.tip_url, label: outlet ? `Support ${outlet}` : "Support" };
    if (d.subscribe_url) return { url: d.subscribe_url, label: outlet ? `Support ${outlet}` : "Support" };
    return null;
  }

  // Video cards: a band across the top with Save | Share | Support, per the
  // approved wireframe. Support opens tip_url, falls back to subscribe_url,
  // hidden if neither exists — one fixed label ("Support") whichever link
  // it resolves to. Share shows whenever the video has a shareable link.
  // Class-based (not the reader pane's fixed-id #readerShareBtn) since many
  // video cards render on screen at once.
  function videoShareButton(d) {
    if (!d.link) return "";
    return `<button class="video-share-btn vq-share" type="button" aria-label="Share" data-share-url="${escapeHtml(d.link)}" data-share-title="${escapeHtml(d.title || d.headline || "")}"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M8 7l4-4 4 4M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/></svg></button>`;
  }

  function wireVideoShareButtons(root) {
    root.querySelectorAll(".video-share-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        doShare(btn.dataset.shareUrl, btn.dataset.shareTitle);
      });
    });
  }

  // Videos no longer get a Save / Share / Support band above the picture. The same actions sit as a quiet
  // icon row under the headline (see videoQuietActions).
  function videoSupportBand(d) { return ""; }

  function videoQuietActions(d, cls) {
    const url = d.tip_url || d.subscribe_url;
    const support = url ? `<a class="video-support-btn vq-support" href="${escapeHtml(url)}" target="_blank" rel="noopener">Support</a>` : "";
    return `<div class="vq-actions ${cls || ""}">${support}${tuneButton(d, "video-tune")}</div>`;
  }

  // ---------- In-app podcast player (iPhone app only) ----------
  // The audio itself runs in the native PodcastPlayer plugin, so it keeps going
  // with the phone locked. Without the plugin (web, Android, older app builds)
  // nothing here shows. The listening position stays on the phone.
  const podState = { url: "", title: "", show: "", state: "idle" };

  function podPlayer() {
    const p = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.PodcastPlayer;
    return p && p.play ? p : null;
  }

  function podIsOn(url) { return podState.url === url && (podState.state === "playing" || podState.state === "loading"); }

  function podButtonLabel(url, secs) {
    if (podIsOn(url)) return "❚❚ Pause";
    const mins = Math.round(Number(secs) / 60);
    return mins > 0 ? `▶ Play · ${mins} min` : "▶ Play";
  }

  function podPlayButton(d) {
    if (!podPlayer() || !/^https?:\/\//i.test(d.audio_url || "")) return "";
    return `<button type="button" class="pod-play" data-pod-url="${escapeHtml(d.audio_url)}" data-pod-title="${escapeHtml(d.headline || d.title || "")}" data-pod-show="${escapeHtml(d.outlet || "")}" data-pod-art="${escapeHtml(d.image_url || "")}" data-pod-secs="${Number(d.duration) || 0}">${podButtonLabel(d.audio_url, d.duration)}</button>`;
  }

  function paintPodcastPlayer() {
    document.querySelectorAll(".pod-play").forEach((b) => {
      b.textContent = b.classList.contains("pod-round") ? (podIsOn(b.dataset.podUrl) ? "❚❚" : "▶") : podButtonLabel(b.dataset.podUrl, b.dataset.podSecs);
    });
    let bar = document.getElementById("podMini");
    const active = !!podState.url && podState.state !== "idle";
    document.body.classList.toggle("has-pod-mini", active);
    if (!active) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "podMini";
      bar.className = "pod-mini";
      bar.innerHTML = `<div class="pod-mini-text"><strong></strong><span></span></div>
        <button type="button" data-pod-cmd="back" aria-label="Back 15 seconds">−15</button>
        <button type="button" data-pod-cmd="toggle"></button>
        <button type="button" data-pod-cmd="ahead" aria-label="Ahead 30 seconds">+30</button>
        <button type="button" data-pod-cmd="stop" aria-label="Close player">✕</button>`;
      document.body.appendChild(bar);
    }
    bar.querySelector("strong").textContent = podState.title;
    bar.querySelector("span").textContent = podState.state === "failed" ? "Couldn't play. Tap ▶ to retry."
      : podState.state === "loading" ? "Loading" : podState.show;
    const on = podIsOn(podState.url);
    const t = bar.querySelector('[data-pod-cmd="toggle"]');
    t.textContent = on ? "❚❚" : "▶";
    t.setAttribute("aria-label", on ? "Pause" : "Play");
  }

  function initPodcastPlayer() {
    const player = podPlayer();
    if (!player) return;
    const take = (s) => { if (s && typeof s.state === "string") { Object.assign(podState, s); paintPodcastPlayer(); } };
    player.addListener("state", take);
    player.getState().then(take).catch(() => {}); // audio may still be running after a page reload
    document.addEventListener("click", (e) => {
      const row = e.target.closest(".pod-play");
      const cmd = e.target.closest("[data-pod-cmd]");
      if (!row && !cmd) return;
      e.preventDefault();
      e.stopPropagation();
      if (row && podIsOn(row.dataset.podUrl)) player.pause();
      else if (row) player.play({ url: row.dataset.podUrl, title: row.dataset.podTitle, show: row.dataset.podShow, artwork: row.dataset.podArt });
      else if (cmd.dataset.podCmd === "toggle") player.toggle();
      else if (cmd.dataset.podCmd === "back") player.seekBy({ seconds: -15 });
      else if (cmd.dataset.podCmd === "ahead") player.seekBy({ seconds: 30 });
      else player.stop();
    }, true);
  }

  initPodcastPlayer();

  // Bottom action row for every card shape. Videos get Save/Support in the
  // top band instead, so only the Follow control stays down here.
  function cardActionsHtml(d, withShare) {
    if (d.is_podcast) return `${podPlayButton(d)}${videoQuietActions(d)}`;
    return d.is_video ? videoQuietActions(d) : `${tipSubscribeBadge(d)}${sprayAddButton(d)}${saveButton(d)}${withShare ? storyShareButton(d) : ""}${tuneButton(d)}`;
  }

  // Headlines Only is the one view that shows no excerpt, so a tap on the
  // headline expands the card in place instead of leaving for the outlet
  // (same behavior as Classic). The expanded area holds the excerpt, Read,
  // Share and a button to the SOURCE! story page. Cmd/Ctrl/Shift/Alt-click
  // and middle-click still open the article natively.
  function cardExpandHtml(d) {
    const excerpt = (d.excerpt || "").trim().slice(0, 600);
    const storyUrl = isStoredId(d.id) ? `/source/?story=${encodeURIComponent(d.id)}` : "";
    return `<div class="card-expand" hidden>
      ${excerpt ? `<p class="mc-excerpt">${escapeHtml(excerpt)}</p>` : ""}
      <div class="mc-actions">
        ${d.link ? `<a class="mc-open" href="${escapeHtml(d.link)}" target="_blank" rel="noopener">Read ↗</a>` : ""}
        ${didReadButton(d)}
        ${talkButton(d)}
        ${storyShareButton(d)}
        ${storyUrl ? `<a class="mc-support" href="${storyUrl}">Story page</a>` : ""}
      </div>
    </div>`;
  }
  function wireCardExpand(root) {
    root.querySelectorAll(".card-headlines-only .card-link").forEach(a => {
      a.addEventListener("click", (ev) => {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button === 1) return;
        const body = a.parentElement.querySelector(".card-expand");
        if (!body) return;
        ev.preventDefault();
        const open = body.hidden;
        body.hidden = !open;
        a.parentElement.classList.toggle("open", open);
        if (open) a.querySelector(".new-dot")?.remove();
      });
    });
  }

  // Block-style badge for card lists (mobile cards, matches the visual
  // language of the existing .buzz-badge trending pill).
  function newDotHtml(d) {
    return dispatchIsNew(d) ? `<span class="new-dot" aria-hidden="true"></span>` : "";
  }

  function tipSubscribeBadge(d) {
    const info = tipSubscribeInfo(d);
    if (!info) return "";
    return `<a class="tip-badge" href="${escapeHtml(info.url)}" target="_blank" rel="noopener">${escapeHtml(info.label)}</a>`;
  }

  // Resolves a dispatch back to a source an RSS Pack can actually hold. Custom
  // (reader-private) items get their custom_source_id decoded straight out
  // of the synthetic dispatch id built in GET /api/dispatches and
  // resolveMixSources() — no backend/dispatch-shape change needed, both
  // already encode it as "custom-<id>-..." / "mix-custom-<id>-...". Every
  // other dispatch (curated outlets, videos — video creators are stored as
  // normal outlet rows with a youtube_channel_id, so this covers Best of
  // YouTube too) maps off its plain outlet name. Returns null when neither
  // shape matches, so callers can skip rendering the control entirely.
  function sprayableSource(d) {
    const customMatch = /^(?:mix-)?custom-(\d+)-/.exec(d.id || "");
    if (customMatch) {
      const label = (d.outlet || d.source || "").trim() || "this source";
      return { source_type: "custom", custom_source_id: Number(customMatch[1]), label };
    }
    const outlet = (d.outlet || d.source || "").trim();
    if (outlet) return { source_type: "admin_outlet", outlet, label: outlet };
    return null;
  }

  // "+ Follow [source]" control — a sibling element next to the
  // tip/subscribe badge, not nested inside the card's outbound <a>, same
  // pattern already used for the trending badge. Renders nothing when the
  // dispatch can't be mapped to a real source (sprayableSource returns
  // null).
  //
  // Label deliberately says "Follow [outlet]", not "+ RSS Pack" — this
  // control adds the SOURCE (the whole outlet/individual/feed) to a
  // RSS Pack, not just this one article. "+ RSS Pack" alone read as if it
  // saved the specific item, which it never did; the title attribute on
  // hover/long-press spells out the distinction fully.
  //
  // When the reader is currently viewing exactly ONE of their own,
  // non-official RSS Packs (see quickRemoveContext below), every item shown
  // is — by construction, since it was fetched FROM that RSS Pack's own
  // source list — already a member of it. In that context the button
  // flips to a one-tap "− Remove" instead of opening the picker, so
  // removing is exactly as fast as adding was: one click, no dialog.
  function sprayAddButton(d) {
    const src = sprayableSource(d);
    if (!src) return "";
    const label = src.label || "this source";
    const shortLabel = label.length > 22 ? label.slice(0, 21) + "…" : label;
    if (quickRemoveContext) {
      return `<button class="spray-add-btn spray-remove-btn" data-spray-source='${escapeHtml(JSON.stringify(src))}' data-remove-slug="${escapeHtml(quickRemoveContext.slug)}" title="Stop following ${escapeHtml(label)} in ${escapeHtml(quickRemoveContext.name)}">− ${escapeHtml(quickRemoveContext.name)}</button>`;
    }
    return `<button class="spray-add-btn" data-spray-source='${escapeHtml(JSON.stringify(src))}' title="Follow ${escapeHtml(label)} in one of your RSS Packs — you'll get all of their future posts there too, not just this one">+ Follow ${escapeHtml(shortLabel)}</button>`;
  }

  // "Save" control — a lightweight personal bookmark, distinct from
  // RSS Packs (an RSS Pack is a collection of SOURCES; a save is a single ITEM).
  // Snapshotted at click time (title/excerpt/image/outlet frozen into the
  // payload right here) since the reader may not still be looking at this
  // dispatch by the time they check My Saves later, and the underlying
  // wire item can age out entirely. Renders nothing without a real link —
  // there's nothing to save an item as a bookmark to point at otherwise.
  function saveButton(d) {
    if (!d.link) return "";
    const payload = {
      link: d.link,
      title: d.title || d.headline || "",
      excerpt: (d.excerpt || "").trim().slice(0, 500) || null,
      image_url: d.image_url || null,
      outlet: (d.outlet || d.source || "").trim() || null,
      published_at: d.date || null,
    };
    return `<button class="save-btn" data-save-payload='${escapeHtml(JSON.stringify(payload))}' title="Save for later">☆ Save</button>`;
  }

  // Wires every ".save-btn" inside `root` — shared by both card grids and
  // the reader pane so the click/toast/disabled behavior never drifts
  // between the two surfaces. Flips to a plain "★ Saved" label on success
  // (including the already-saved case — a reader tapping Save twice
  // should see a friendly confirm, not an error) rather than being
  // removed, so the reader gets visible confirmation without a re-render.
  function wireSaveButtons(root) {
    root.querySelectorAll(".save-btn").forEach(btn => {
      btn.addEventListener("click", async () => {
        if (!requireSignIn("Sign in to save this.", () => btn.click())) return;
        btn.disabled = true;
        try {
          const payload = JSON.parse(btn.dataset.savePayload);
          await api("/api/my/saves", { method: "POST", body: JSON.stringify(payload) });
          btn.textContent = "★ Saved";
          btn.classList.add("save-btn-done");
          toast("Saved");
        } catch (e) {
          btn.disabled = false;
          toast(e.message || "Couldn't save that");
        }
      });
    });
  }

  // Removes a source from the RSS Pack the reader is currently viewing, with
  // no picker round-trip — the direct counterpart to sprayAddButton's
  // quick-remove state above. Always re-renders Read on success (via
  // `onSuccess`) rather than pulling just the clicked card, since one
  // outlet/source can back several cards in the same view and a source
  // removal should clear all of them, not just the one that was clicked.
  async function quickRemoveFromActiveSpray(source, slug, btnEl, onSuccess) {
    if (btnEl) btnEl.disabled = true;
    try {
      const body = source.source_type === "custom"
        ? { source_type: "custom", custom_source_id: source.custom_source_id }
        : { source_type: "admin_outlet", outlet: source.outlet };
      const result = await api(`/api/my/mixes/${encodeURIComponent(slug)}/toggle-source`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (result.added) {
        // Unexpected — it should have been present since it came from
        // this RSS Pack's own list. Toggle it back off rather than leave a
        // silent mismatch between what's shown and what's actually saved.
        await api(`/api/my/mixes/${encodeURIComponent(slug)}/toggle-source`, { method: "POST", body: JSON.stringify(body) });
      }
      toast(`Removed from ${quickRemoveContext ? quickRemoveContext.name : "that RSS Pack"}.`);
      if (onSuccess) onSuccess();
    } catch (e) {
      if (btnEl) btnEl.disabled = false;
      toast(e.message || "Couldn't remove that.");
    }
  }

  // Inline .btn-style link for the reader pane's action row, alongside
  // Open original / Try reader view.
  function tipSubscribeButton(d) {
    const info = tipSubscribeInfo(d);
    if (!info) return "";
    return `<a class="btn tip-btn" href="${escapeHtml(info.url)}" target="_blank" rel="noopener">${escapeHtml(info.label)}</a>`;
  }

  // Share — deliberately lives ONLY in the reader pane, never on a card.
  // A share button on the card would nudge someone to forward a headline
  // before they've actually read the piece, which is the exact
  // react-to-the-headline behavior this app exists to opt out of. Putting
  // it here means it only ever appears once a reader has opened the item.
  // Shares the real article URL via the native OS share sheet (whatever's
  // installed — Bluesky, Messages, copy link, etc.) rather than a
  // SOURCE!-specific composer, so it works the same everywhere and needs
  // no new backend.
  //
  // UPDATE (Oct 28 2026, Jason's call): Share also appears in the EXPANDED
  // area of a row (storyShareButton below), not only here. An expanded row
  // has at least shown the excerpt, which was the point of the original rule.
  // Stored items share the SOURCE! story page (/source/?story=<id>); custom
  // feed / Bluesky / YouTube items have no stored id, so they share the
  // article link as before.
  function isStoredId(id) { return /^\d{1,12}$/.test(String(id ?? "")); }
  function storyShareUrl(d) {
    // Share the real article link (Jason, Oct 29): the story page stays reachable
    // from its own button, but Share sends the outlet's URL. Fall back to the
    // story page only when an item has no link.
    if (d.link) return d.link;
    return isStoredId(d.id) ? `${location.origin}/source/?story=${encodeURIComponent(d.id)}` : "";
  }
  function shareButton(d) {
    const url = storyShareUrl(d);
    if (!url) return "";
    return `<button class="btn" id="readerShareBtn" data-share-url="${escapeHtml(url)}" data-share-title="${escapeHtml(d.title || d.headline || "")}">Share ↗</button>`;
  }
  // Class-based version for rows (many on screen at once).
  function storyShareButton(d) {
    const url = storyShareUrl(d);
    if (!url) return "";
    return `<button type="button" class="mc-share story-share-btn" data-share-url="${escapeHtml(url)}" data-share-title="${escapeHtml(d.title || d.headline || "")}">Share ↗</button>`;
  }
  function wireStoryShareButtons(root) {
    root.querySelectorAll(".story-share-btn").forEach(btn => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        doShare(btn.dataset.shareUrl, btn.dataset.shareTitle);
      });
    });
  }

  // Shared by the reader-pane Share button and the video-card Share button
  // below, so the native-share-sheet-or-clipboard-copy behavior never
  // drifts between the two surfaces.
  async function doShare(url, title) {
    if (navigator.share) {
      // Link goes INSIDE the text and there is no separate url field: many share
      // targets (Messages, Bluesky, Notes) keep only the text and silently drop url.
      try { await navigator.share(title ? { title, text: `${title}\n${url}` } : { text: url }); }
      catch (e) { /* reader cancelled the share sheet — not an error */ }
      return;
    }
    try {
      await navigator.clipboard.writeText(title ? `${title}\n${url}` : url);
      toast("Link copied");
    } catch (e) {
      toast(url);
    }
  }

  function wireShareButton(root) {
    const btn = root.querySelector("#readerShareBtn");
    if (!btn) return;
    btn.addEventListener("click", () => {
      doShare(btn.dataset.shareUrl, btn.dataset.shareTitle);
    });
  }

  // ---------------------------------------------------------------
  // Per-article paywall labels — batched, lazy-loaded the same way
  // thumbnails are: render a hidden placeholder span for each dispatch
  // up front, then fill in whichever ones turn out to be soft/hard-
  // paywalled once the batched lookup resolves. A dispatch with no
  // detected paywall just never gets its placeholder filled in.
  // ---------------------------------------------------------------
  let paywallStatusMap = {};

  function paywallBadgePlaceholder(id) {
    return `<span class="paywall-badge" id="paywall-${id}" hidden></span>`;
  }

  function applyPaywallBadge(id, status) {
    const el = document.getElementById(`paywall-${id}`);
    if (!el || !status) return;
    el.hidden = false;
    el.textContent = status === "hard" ? "PAYWALL" : "SOFT PAYWALL";
    el.classList.add(status === "hard" ? "paywall-hard" : "paywall-soft");
  }

  async function loadPaywallStatus(ids) {
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20).filter(id => !(id in paywallStatusMap));
      if (batch.length === 0) continue;
      try {
        const map = await api(`/api/dispatches/paywall?ids=${batch.join(",")}`);
        batch.forEach(id => { paywallStatusMap[id] = map[id] || null; });
        Object.entries(map).forEach(([id, status]) => applyPaywallBadge(id, status));
      } catch (e) {
        // fail soft — a missing badge is fine, never blocks reading
      }
    }
  }

  // SOURCE! loader: the "!" holds still while a lens scans across it and lands
  // (brand spec, "scan, then land"). Motion lives in CSS and only runs when the
  // reader has not asked for reduced motion; otherwise this is the settled frame.
  function lensLoaderSvg(size) {
    return `<svg class="ldr" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true"><g transform="translate(50 50) scale(.8) rotate(28) translate(-44 -46)"><polygon points="38,25 50,25 47,50 41,50" fill="#FF3E1D" stroke="#FF3E1D" stroke-width="2" stroke-linejoin="round"/><circle cx="44" cy="61" r="6.5" fill="#FF3E1D"/></g><g class="ldr-lens"><circle cx="50" cy="50" r="24" fill="none" stroke="#14161B" stroke-width="5"/><path d="M67 67L80 80" stroke="#14161B" stroke-width="7" stroke-linecap="round" fill="none"/></g></svg>`;
  }
  function stateBlock({ glyph, title, body, spin }) {
    // Every loading state is the blinking eye and nothing else. The label is for
    // screen readers only.
    if (spin) return `<div class="state-block eye-loading" role="status" aria-label="Loading">${lensLoaderSvg(88)}</div>`;
    return `<div class="state-block"><div class="terminal-glyph">${glyph || ">_"}</div>
      <h3>${escapeHtml(title)}</h3><p>${escapeHtml(body)}</p></div>`;
  }

  // ---------------------------------------------------------------
  // Tab shell
  // ---------------------------------------------------------------
  // Read | Videos | Buzz | You. Sources is no longer a tab: it is a
  // sub-screen reached from the You tab (activeTab "sources" still exists
  // internally so every existing switchTab("sources") jump keeps working),
  // and the bar lights up You whenever Sources is on screen.
  // Keyboard fix (Android WebView): when the soft keyboard opens, a focused
  // field could end up hidden behind it or scrolled off screen, so readers
  // couldn't see what they typed (sign-in email box). Scroll the focused
  // field into the middle of the visible area once the keyboard is up, and
  // hide the fixed bottom tab bar while it is open so it can't cover or
  // float over the form.
  (function setupKeyboardFix() {
    const vv = window.visualViewport;
    let maxH = Math.max(window.innerHeight, vv ? vv.height : 0);
    const isField = (el) => !!el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    function reveal() {
      const el = document.activeElement;
      if (!isField(el)) return;
      // A field can name its submit button (data-reveal-next) so the
      // button, not just the field, ends up above the keyboard.
      const next = el.dataset && el.dataset.revealNext ? document.getElementById(el.dataset.revealNext) : null;
      try { (next || el).scrollIntoView({ block: next ? "end" : "center" }); } catch (e) { /* ignore */ }
    }
    document.addEventListener("focusin", (e) => {
      if (!isField(e.target)) return;
      setTimeout(reveal, 300);
      setTimeout(reveal, 700);
    });
    window.addEventListener("orientationchange", () => {
      maxH = 0;
      setTimeout(() => { maxH = Math.max(window.innerHeight, vv ? vv.height : 0); }, 500);
    });
    if (vv) {
      vv.addEventListener("resize", () => {
        maxH = Math.max(maxH, window.innerHeight, vv.height);
        const open = maxH - vv.height > 150;
        document.body.classList.toggle("kb-open", open);
        if (open) setTimeout(reveal, 100);
      });
    }
  })();

  const TAB_ICONS = {
    read: '<svg class="tab-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5.5c3-1.2 6-1.2 9 .6 3-1.8 6-1.8 9-.6V19c-3-1.2-6-1.2-9 .6-3-1.8-6-1.8-9-.6z M12 6.1V19.6"/></svg>',
    videos: '<svg class="tab-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M10 8.5l6 3.5-6 3.5z"/></svg>',
    buzz: '<svg class="tab-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/></svg>',
    you: '<svg class="tab-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 20c1-4 4-6 8-6s7 2 8 6"/></svg>'
  };
  const TABS = [
    { key: "read", label: "READ", prompt: ">" },
    { key: "videos", label: "PLAY", prompt: ">" },
    { key: "buzz", label: "SHARE", prompt: ">" },
    { key: "you", label: "YOU", prompt: ">" },
  ];
  // Sources lives under You now (a sub-screen reached from the You tab),
  // so the You tab stays highlighted while a reader is inside it.
  const YOU_TAB_SCREENS = ["you", "sources"];

  let activeTab = "read";

  function renderTabBar() {
    const bar = document.getElementById("tabBar");
    bar.innerHTML = TABS.map(t => {
      const isActive = t.key === activeTab || (t.key === "you" && YOU_TAB_SCREENS.includes(activeTab));
      return `
      <button class="tab-btn${isActive ? " active" : ""}" data-tab="${t.key}">
        <span class="tab-prompt">${t.prompt}</span>${TAB_ICONS[t.key] || ""}${t.label}
      </button>`;
    }).join("");
    bar.querySelectorAll(".tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        // Tapping You from inside Sources goes back up to the You page.
        switchTab(btn.dataset.tab);
      });
    });
  }

  function switchTab(key) {
    coverageView = null;
    activeTab = key;
    if (key !== "read") lastShown = [];
    if (key !== "sources") yourFeedState = null; // leaving the Your feed screen by any other tab closes it
    renderTabBar();
    // Returns the render promise (renderSources/renderRead/etc. are all
    // async) so a caller that needs to act after the new tab has actually
    // painted — e.g. jumping straight to a specific control on it — can
    // await this. Existing callers that don't care just ignore the
    // return value, so this is a safe, backward-compatible addition.
    return renderActiveTab();
  }

  // Used by both the "+ Add a Feed" pill and the Classic sidebar's
  // equivalent button: jumps to Sources and drops the reader straight
  // into the quick-add-feed input (same one built for the Sources tab's
  // own "Add a Feed" box) instead of just landing on the tab and making
  // them scroll/hunt for it themselves.
  async function jumpToAddFeed() {
    if (getLayoutMode() !== "desktop") yourPacksAddOpen = true;
    await switchTab("sources");
    const input = document.getElementById("quickAddFeedInput");
    if (input) {
      input.scrollIntoView({ behavior: "smooth", block: "center" });
      input.focus();
    }
    // Signed-out readers see the sign-in hint instead of the input on
    // Sources — nothing to focus, and that hint already explains why.
  }

  function renderActiveTab() {
    const main = document.getElementById("main");
    // Lets CSS style the Read tab's list (flat hairline rows) without
    // touching the boxed cards other screens still use.
    document.body.dataset.tab = activeTab;
    // Every read-mode class that gets ADDED to #main somewhere in the
    // Read display modes above (read-layout, read-scroll-desktop,
    // read-classic, read-columns) needs to be removed here — leaving one
    // stuck (e.g. read-classic's grid-template-columns) breaks any other
    // screen that writes plain linear content into #main afterward, same
    // failure class as the .source-single-col-screen grid-overlap bug.
    if (main) main.classList.remove("read-layout", "read-scroll-desktop", "read-classic", "read-columns", "read-mobile-classic");
    // Fullscreen reader is a per-visit toggle, not a saved preference —
    // switching away from Read (or to a different story list) always
    // starts back in the normal split view.
    readerFullscreen = false;
    const toggle = document.getElementById("sprayToggle");
    if (toggle && activeTab !== "read") toggle.hidden = true;
    const liveStrip = document.getElementById("liveStrip");
    if (liveStrip && activeTab !== "read") liveStrip.hidden = true;
    // Unlike the pill bar (which hides itself in Classic mode — that view
    // has its own sidebar for the same picker), this caption is a general
    // reminder of the Read tab's core promise and should hold across every
    // display mode, so its visibility is keyed on the tab alone.
    const promiseCaption = document.getElementById("readPromiseCaption");
    if (promiseCaption) promiseCaption.hidden = activeTab !== "read" && activeTab !== "videos";
    refreshFeedCaption();
    renderDesktopSidePanel();
    if (activeTab === "read") return renderRead();
    if (activeTab === "videos") return renderVideos();
    if (activeTab === "sources") return renderSources();
    if (activeTab === "buzz") return renderBuzz();
    if (activeTab === "you") return renderYou();
  }

  // ---------------------------------------------------------------
  // VIDEOS — dedicated top-level tab for Best of YouTube, promoted out
  // of Read's toggle bar (nav restructure). Reuses fetchItemsForSprayKey
  // ("__youtube") for data and renderDispatchCard() for rendering, so
  // Follow/Save/tip-badge and the reader's chosen display density
  // (Headlines Only/Expanded/Scroll) all come along for free — see
  // sprayableSource()'s own comment confirming video creators resolve
  // to a real followable source. Deliberately single-column on every
  // layout (no Desktop two-pane split, no Columns/Classic) — Videos is
  // a browse-and-watch list, not a full reading surface with its own
  // reader pane.
  // ---------------------------------------------------------------
  // ----- Video tweaks: saved on this device only, never on the shared list. -----
  const VIDEO_EDITS_KEY = "source_video_edits";
  const VIDEO_TOP_CAP = 10;
  let videoTopShown = false;
  // Videos | Podcasts pill. Podcast tweaks use their own device-held list so the
  // two never mix. Not remembered between launches: Videos is always the default.
  let videosPill = "all";
  const PODCAST_EDITS_KEY = "source_podcast_edits";
  const PODCAST_PACK_SLUG = "progressive-podcasts";
  let tuneKind = null; // set while acting on a row in the All list
  function onPodcasts() { return (tuneKind || videosPill) === "podcasts"; }
  function editsFor(kind) {
    const was = tuneKind; tuneKind = kind;
    const edits = readVideoEdits();
    tuneKind = was;
    return edits;
  }
  const playKind = (d) => (d.is_podcast ? "podcasts" : "videos");
  function videoEditsKey() { return onPodcasts() ? PODCAST_EDITS_KEY : VIDEO_EDITS_KEY; }
  function readVideoEdits() {
    try { const v = JSON.parse(localStorage.getItem(videoEditsKey()) || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch (e) { return {}; }
  }
  function writeVideoEdits(m) { try { localStorage.setItem(videoEditsKey(), JSON.stringify(m)); } catch (e) { /* storage blocked */ } }
  function videoModeFor(ch) { return readVideoEdits()[ch] || "on"; }
  function videoEditCounts() {
    const v = Object.values(readVideoEdits());
    return { hidden: v.filter(m => m === "hidden").length, fold: v.filter(m => m === "fold").length, top: v.filter(m => m === "top").length };
  }
  function setVideoMode(ch, mode) {
    const m = readVideoEdits();
    if (mode === "on") delete m[ch];
    else {
      if (mode === "top" && m[ch] !== "top" && Object.values(m).filter(x => x === "top").length >= VIDEO_TOP_CAP) {
        toast(`You can have up to ${VIDEO_TOP_CAP} top ${onPodcasts() ? "shows" : "channels"}. Turn one off first.`);
        return false;
      }
      m[ch] = mode;
    }
    writeVideoEdits(m);
    return true;
  }
  function afterVideoChange() {
    if (activeTab === "buzz") renderBuzz();
    if (activeTab === "videos") renderVideos({ quiet: true });
    refreshFeedCaption();
  }
  function videoChannelOf(d) { return (d.outlet || d.source || "").trim(); }
  const VIDEO_MODE_LABEL = { top: "Top channel", fold: "Showing fewer", hidden: "Hidden" };
  const PODCAST_MODE_LABEL = { top: "Top show", fold: "Showing fewer", hidden: "Hidden" };
  function modeLabel(m) { return (onPodcasts() ? PODCAST_MODE_LABEL : VIDEO_MODE_LABEL)[m] || m; }

  async function applyVideoMode(src, mode) {
    const ch = src.outlet || src.label || "";
    const prev = videoModeFor(ch);
    closeTuneSheet();
    if (prev === mode) return;
    if (!setVideoMode(ch, mode)) return;
    let msg;
    if (mode === "hidden") msg = `${ch} hidden from your ${onPodcasts() ? "podcasts" : "videos"}.`;
    else if (mode === "top") msg = onPodcasts() ? `${ch} is a top show. Its last 24 hours go first.` : `${ch} is a top channel. Its last 24 hours go first.`;
    else if (mode === "fold") msg = `Showing fewer ${onPodcasts() ? "episodes" : "videos"} from ${ch}.`;
    else msg = `Showing all ${onPodcasts() ? "episodes" : "videos"} from ${ch}.`;
    const kind = tuneKind;
    toastAction(msg, "Undo", () => { tuneKind = kind; setVideoMode(ch, prev); afterVideoChange(); });
    afterVideoChange();
  }

  async function saveFromSheet(item) {
    if (!currentUser) { requireSignIn("Sign in to save this.", () => saveFromSheet(item)); return; }
    try {
      await api("/api/my/saves", { method: "POST", body: JSON.stringify(item) });
      toast("Saved.");
    } catch (e) { toast("Couldn't save that. Try again."); }
  }

  function openVideoTuneSheet(src) {
    closeTuneSheet();
    tuneKind = src.podcast ? "podcasts" : "videos";
    const pod = !!src.podcast;
    const ch = src.outlet || src.label || (pod ? "this show" : "this channel");
    const cur = videoModeFor(ch);
    const el = document.createElement("div");
    el.id = "tuneOverlay";
    el.className = "spray-picker-overlay";
    const opt = (mode, title, sub) => `<button type="button" class="tune-opt${cur === mode ? " on" : ""}" data-mode="${mode}"><span class="tune-opt-title">${title}${cur === mode ? " \u2713" : ""}</span><span class="tune-opt-sub">${sub}${cur === mode && mode !== "on" ? " Tap again to turn it off." : ""}</span></button>`;
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span><strong>${escapeHtml(ch)}</strong> in your ${pod ? "podcasts" : "videos"}</span>
          <button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button>
        </div>
        <p class="spray-picker-sub">Changes only your own ${pod ? "podcasts" : "videos"}. Saved on this device.</p>
        ${src.item && src.item.link ? `<div class="tune-row"><button type="button" class="tune-opt" id="tuneSaveBtn"><span class="tune-opt-title">\u2606 Save</span></button><button type="button" class="tune-opt" id="tuneShareBtn"><span class="tune-opt-title">Share \u2197</span></button></div>` : ""}
        ${opt("top", pod ? "Top show" : "Top channel", pod ? "Their episodes from the last 24 hours go first, in their own labeled section." : "Their videos from the last 24 hours go first, in their own labeled section.")}
        ${opt("on", pod ? "Show all their episodes" : "Show all their videos", pod ? "Every episode, newest first." : "Everything they post, newest first.")}
        ${opt("fold", "Show fewer", pod ? "Their newest episode each day shows. The rest fold into one row." : "Their newest video each day shows. The rest fold into one row.")}
        ${opt("hidden", "Hide " + escapeHtml(ch), "Never shown here. Bring it back from the line under the header.")}
        <div class="tune-mute">
          <div class="tune-opt-title" style="margin-top:14px;">Mute a word</div>
          <div class="spray-picker-newrow">
            <input type="text" id="tuneMuteInput" placeholder="Word or phrase" maxlength="40" autocomplete="off">
            <button class="btn" id="tuneMuteBtn" type="button">Mute</button>
          </div>
          <div class="tune-opt-sub">Leaves out ${pod ? "episodes" : "videos"} with that whole word in the title. The same list as your stories.</div>
        </div>
        ${src.reader_added ? "" : (/^https?:\/\//i.test(src.support_url || "")
          ? `<a class="tune-opt tune-support" href="${escapeHtml(src.support_url)}" target="_blank" rel="noopener noreferrer"><span class="tune-opt-title">Support ${escapeHtml(ch)}</span><span class="tune-opt-sub">Opens their own page.</span></a>`
          : `<button type="button" class="tune-opt" id="tuneSuggestBtn"><span class="tune-opt-title">Know their Support page?</span><span class="tune-opt-sub">Suggest it. A person checks it before it shows.</span></button>`)}
        ${src.reader_added
          ? `<button type="button" class="tune-opt" id="tuneRemoveBtn" style="margin-top:12px;"><span class="tune-opt-title">${pod ? "Remove show" : "Remove channel"}</span><span class="tune-opt-sub">Takes ${escapeHtml(ch)} out of your ${pod ? "podcasts" : "videos"} for good. You can add it again any time.</span></button>`
          : `<button type="button" class="tune-opt" id="tunePackBtn" style="margin-top:12px;"><span class="tune-opt-title">Add to an RSS Pack</span><span class="tune-opt-sub">Put this ${pod ? "show" : "channel"} in one of your own RSS Packs.</span></button>`}
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeTuneSheet(); });
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    el.querySelectorAll(".tune-opt[data-mode]").forEach(b => b.addEventListener("click", () => applyVideoMode(src, b.dataset.mode)));
    const share = el.querySelector("#tuneShareBtn");
    if (share) share.addEventListener("click", () => { closeTuneSheet(); doShare(src.item.link, src.item.title); });
    const save = el.querySelector("#tuneSaveBtn");
    if (save) save.addEventListener("click", () => { closeTuneSheet(); saveFromSheet(src.item); });
    const mi = el.querySelector("#tuneMuteInput");
    const doMute = async () => {
      const word = await addMute(mi.value);
      if (!word) return;
      closeTuneSheet();
      toastAction(`Muted \u201c${word}\u201d in ${pod ? "episode" : "video"} titles.`, "Undo", () => removeMute(word));
    };
    el.querySelector("#tuneMuteBtn").addEventListener("click", doMute);
    mi.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doMute(); } });
    const sugBtn = el.querySelector("#tuneSuggestBtn");
    if (sugBtn) sugBtn.addEventListener("click", () => {
      if (!requireSignIn("Sign in to suggest a link.", () => openVideoTuneSheet(src))) { closeTuneSheet(); return; }
      sugBtn.outerHTML = `<div class="tune-suggest"><div class="tune-opt-title" style="margin-top:14px;">Their Support page</div><div class="spray-picker-newrow"><input type="url" id="tuneSugInput" placeholder="https://" inputmode="url" autocomplete="off" maxlength="300"><button class="btn" id="tuneSugBtn" type="button">Send</button></div><div class="tune-opt-sub">Use a page on their own site, or one they link to.</div></div>`;
      const inp = el.querySelector("#tuneSugInput");
      const send = async () => {
        const v = (inp.value || "").trim();
        if (!v) return;
        try {
          await api("/api/my/suggest-fix", { method: "POST", body: JSON.stringify({ outlet: ch, kind: "tip_url", value: v }) });
          closeTuneSheet();
          toast("Thanks. A person will check it before it shows.");
        } catch (e) { toast(e.message || "Couldn't send that."); }
      };
      el.querySelector("#tuneSugBtn").addEventListener("click", send);
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); send(); } });
    });
    const packBtn = el.querySelector("#tunePackBtn");
    if (packBtn) packBtn.addEventListener("click", () => {
      closeTuneSheet();
      const plain = Object.assign({}, src); delete plain.video; delete plain.podcast; delete plain.support_url; delete plain.item;
      openSprayPicker(plain);
    });
    const rmBtn = el.querySelector("#tuneRemoveBtn");
    if (rmBtn) rmBtn.addEventListener("click", () => removeVideoChannel(src.custom_source_id, ch));
  }

  // ----- Reader-added YouTube channels (private to the reader) -----
  async function removeVideoChannel(id, name) {
    if (!id) return;
    const what = onPodcasts() ? "podcasts" : "videos";
    if (!confirm(`Remove ${name} from your ${what}?`)) return;
    closeTuneSheet();
    try {
      await api(`/api/my/custom-sources/${encodeURIComponent(id)}`, { method: "DELETE" });
      setVideoMode(name, "on"); // drop any leftover tweak for it
      toast(`${name} removed from your ${what}.`);
      afterVideoChange();
    } catch (e) { toast(e.message || `Couldn't remove that ${onPodcasts() ? "show" : "channel"}.`); }
  }

  function startAddPodcast(prefill) {
    if (!requireSignIn("Sign in to add a podcast.", () => openAddPodcastSheet(prefill))) return;
    openAddPodcastSheet(prefill);
  }
  // Same shape as Add a channel: one field, a Check step showing the show and its
  // newest episode, then Add. Only you see the shows you add.
  function openAddPodcastSheet(prefill) {
    closeTuneSheet();
    const el = document.createElement("div");
    el.id = "tuneOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span><strong>Add a podcast</strong></span>
          <button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button>
        </div>
        <p class="spray-picker-sub">Paste a podcast's RSS link, or the address of its website. It joins your podcasts, newest first. Only you see it.</p>
        <div class="spray-picker-newrow">
          <input type="text" id="addPodInput" placeholder="RSS link or website" maxlength="500" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go">
          <button class="btn" id="addPodCheck" type="button">Check</button>
        </div>
        <div id="addPodResult" class="tune-opt-sub" style="margin-top:12px;" aria-live="polite"></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeTuneSheet(); });
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    const input = el.querySelector("#addPodInput");
    const check = el.querySelector("#addPodCheck");
    const out = el.querySelector("#addPodResult");
    const run = async () => {
      const value = input.value.trim();
      if (!value) { out.textContent = "Paste a podcast's RSS link or website first."; return; }
      check.disabled = true; input.disabled = true;
      out.textContent = "Checking\u2026";
      try {
        const r = await api("/api/my/podcasts", { method: "POST", body: JSON.stringify({ input: value }) });
        out.innerHTML = `<strong>${escapeHtml(r.title)}</strong>${r.newest_title ? `<br>Newest: ${escapeHtml(r.newest_title)}` : ""}<div style="margin-top:10px;"><button class="btn" id="addPodConfirm" type="button">Add ${escapeHtml(r.title)}</button></div>`;
        el.querySelector("#addPodConfirm").addEventListener("click", async (ev) => {
          ev.target.disabled = true;
          try {
            const added = await api("/api/my/podcasts", { method: "POST", body: JSON.stringify({ input: r.feed_url, confirm: true }) });
            closeTuneSheet();
            toast(`${added.name} added to your podcasts.`);
            afterVideoChange();
          } catch (err) { ev.target.disabled = false; out.textContent = err.message || "Couldn't add that show."; }
        });
      } catch (err) {
        out.textContent = err.message || "We couldn't find a podcast feed there.";
      } finally { check.disabled = false; input.disabled = false; }
    };
    check.addEventListener("click", run);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); run(); } });
    if (prefill) { input.value = prefill; run(); } else { setTimeout(() => { try { input.focus(); } catch (e) { /* ignore */ } }, 50); }
  }

  // One field, a Check step that shows what was found, then Add.
  function openAddChannelSheet(prefill) {
    closeTuneSheet();
    const el = document.createElement("div");
    el.id = "tuneOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span><strong>Add a channel</strong></span>
          <button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button>
        </div>
        <p class="spray-picker-sub">Paste a YouTube channel link or @handle. It joins your videos, newest first. Only you see it.</p>
        <div class="spray-picker-newrow">
          <input type="text" id="addChInput" placeholder="Channel link or @handle" maxlength="300" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go">
          <button class="btn" id="addChCheck" type="button">Check</button>
        </div>
        <div id="addChResult" class="tune-opt-sub" style="margin-top:12px;" aria-live="polite"></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeTuneSheet(); });
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    const input = el.querySelector("#addChInput");
    const check = el.querySelector("#addChCheck");
    const out = el.querySelector("#addChResult");
    let found = null;
    const run = async () => {
      const value = input.value.trim();
      if (!value) { out.textContent = "Paste a channel link or @handle first."; return; }
      check.disabled = true; input.disabled = true; found = null;
      out.textContent = "Checking\u2026";
      try {
        const r = await api("/api/my/video-channels", { method: "POST", body: JSON.stringify({ input: value }) });
        found = value;
        out.innerHTML = `<strong>${escapeHtml(r.title)}</strong>${r.newest_title ? `<br>Newest: ${escapeHtml(r.newest_title)}` : ""}<div style="margin-top:10px;"><button class="btn" id="addChConfirm" type="button">Add ${escapeHtml(r.title)}</button></div>`;
        el.querySelector("#addChConfirm").addEventListener("click", async (ev) => {
          ev.target.disabled = true;
          try {
            const added = await api("/api/my/video-channels", { method: "POST", body: JSON.stringify({ input: found, confirm: true }) });
            closeTuneSheet();
            toast(`${added.name} added to your videos.`);
            afterVideoChange();
          } catch (err) { ev.target.disabled = false; out.textContent = err.message || "Couldn't add that channel."; }
        });
      } catch (err) {
        out.textContent = err.message || "We couldn't find that channel.";
      } finally { check.disabled = false; input.disabled = false; }
    };
    check.addEventListener("click", run);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); run(); } });
    if (prefill) { input.value = prefill; run(); } else { setTimeout(() => { try { input.focus(); } catch (e) { /* ignore */ } }, 50); }
  }
  function startAddChannel(prefill) {
    if (!requireSignIn("Sign in to add a channel.", () => openAddChannelSheet(prefill))) return;
    openAddChannelSheet(prefill);
  }

  function openVideoReviewSheet() {
    closeTuneSheet();
    const rows = Object.entries(readVideoEdits());
    const el = document.createElement("div");
    el.id = "tuneOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span><strong>Your ${onPodcasts() ? "podcasts" : "videos"}</strong></span>
          <button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button>
        </div>
        <p class="spray-picker-sub">Only what you changed. Saved on this device. Everything else shows newest first.</p>
        ${rows.length ? rows.map(([ch, mode]) => `<div class="vr-row"><span><strong>${escapeHtml(ch)}</strong><br><span class="tune-opt-sub">${escapeHtml(modeLabel(mode))}</span></span><button type="button" class="btn vr-restore" data-ch="${escapeHtml(ch)}">Restore</button></div>`).join("") : `<p class="tune-opt-sub">No ${onPodcasts() ? "shows" : "channels"} changed.</p>`}
        <div id="vrChannels"></div>
        <button type="button" class="tune-opt" id="vrWords" style="margin-top:12px;"><span class="tune-opt-title">Muted words</span><span class="tune-opt-sub">See, peek at and remove the words you muted.</span></button>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeTuneSheet(); });
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    el.querySelectorAll(".vr-restore").forEach(b => b.addEventListener("click", () => {
      setVideoMode(b.dataset.ch, "on");
      afterVideoChange();
      openVideoReviewSheet();
    }));
    el.querySelector("#vrWords").addEventListener("click", () => { closeTuneSheet(); openYourFeedScreen(); });
    if (currentUser) {
      const podList = onPodcasts();
      api("/api/my/custom-sources").then((list) => {
        const mine = (Array.isArray(list) ? list : []).filter(c => podList ? c.is_podcast : c.is_video);
        const box = el.querySelector("#vrChannels");
        if (!box || !mine.length) return;
        box.innerHTML = `<div class="tune-opt-title" style="margin-top:14px;">${podList ? "Your shows" : "Your channels"}</div>` + mine.map(c => `<div class="vr-row"><span><strong>${escapeHtml(c.name)}</strong></span><button type="button" class="btn vr-restore" data-rm="${escapeHtml(String(c.id))}" data-name="${escapeHtml(c.name)}">Remove</button></div>`).join("");
        box.querySelectorAll("[data-rm]").forEach(b => b.addEventListener("click", () => removeVideoChannel(b.dataset.rm, b.dataset.name)));
      }).catch(() => { /* the list is optional */ });
    }
  }

  // Splits a newest-first list into normal / head / folded entries for channels set to "Show fewer".
  const newestFirst = (a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0);
  const oncePerLink = (list) => { const seen = new Set(); return list.filter((d) => d && d.link && !seen.has(d.link) && seen.add(d.link)); };
  const normTitle = (t) => String(t || "").split("|")[0].toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  // Top Stories that have a matching video or episode: the newest one of each.
  async function playStories(videos, shows) {
    let items = lastAllShown;
    if (!items || !items.length) items = await fetchReadItems().catch(() => []);
    let groups = [];
    for (const hours of [6, 12, 24, 48]) {
      const found = relCluster(topPoolFor(items, hours)).clusters;
      if (found.length > groups.length) groups = found;
      if (groups.length >= 3) break;
    }
    const used = new Set();
    const out = [];
    for (const c of groups.slice(0, TOP_STORIES_CAP)) {
      const lead = c.items.slice().sort(newestFirst)[0];
      const pick = (list) => {
        const hits = [];
        c.items.forEach((story) => relatedMatches(story, list).forEach((m) => { if (!used.has(m.item.link)) hits.push(m.item); }));
        return hits.sort(newestFirst)[0];
      };
      const video = pick(videos);
      const episode = pick(shows);
      if (!video && !episode) continue;
      [video, episode].forEach((d) => { if (d) used.add(d.link); });
      out.push({ lead, sources: c.outlets.length, video, episode });
      if (out.length === 3) break;
    }
    return { out, used };
  }

  function playRow(d, storyTitle) {
    const pod = !!d.is_podcast;
    const name = pod ? d.outlet : videoChannelOf(d);
    const title = String(d.headline || "").trim();
    const link = escapeHtml(d.link || "#");
    const mins = Math.round(Number(d.duration) / 60);
    const meta = [pod ? "Podcast" : "Video", name, pod && mins > 0 ? `${mins} min` : "", storyTitle ? "" : relTime(d.date)].filter(Boolean).join(" \u00b7 ");
    // A video titled like the headline above it would just repeat it.
    const showTitle = !storyTitle || normTitle(title) !== normTitle(storyTitle);
    const words = showTitle ? `<a class="pl-title" href="${link}" target="_blank" rel="noopener">${escapeHtml(title)}</a>` : "";
    let art;
    if (!pod) {
      art = `<a class="pl-thumb" href="${link}" target="_blank" rel="noopener" aria-label="Play video">${d.image_url ? `<img src="${escapeHtml(d.image_url)}" alt="" loading="lazy">` : ""}<span aria-hidden="true">\u25b6</span></a>`;
    } else if (podPlayer() && /^https?:\/\//i.test(d.audio_url || "")) {
      art = `<button type="button" class="pod-play pod-round" aria-label="Play or pause episode" data-pod-url="${escapeHtml(d.audio_url)}" data-pod-title="${escapeHtml(title)}" data-pod-show="${escapeHtml(d.outlet || "")}" data-pod-art="${escapeHtml(d.image_url || "")}" data-pod-secs="${Number(d.duration) || 0}">${podIsOn(d.audio_url) ? "\u275a\u275a" : "\u25b6"}</button>`;
    } else {
      art = `<a class="pod-round" href="${link}" target="_blank" rel="noopener" aria-label="Open episode">\u25b6</a>`;
    }
    return `<div class="pl-row${pod ? " pl-audio" : ""}">${art}<div class="pl-text"><div class="pl-meta">${escapeHtml(meta)}</div>${words}${videoQuietActions(d, "pl-actions")}</div></div>`;
  }

  async function renderPlayAll(quiet) {
    const main = document.getElementById("main");
    tuneKind = null;
    if (!quiet) main.innerHTML = stateBlock({ spin: true });
    const [rawVideos, rawShows] = await Promise.all([
      fetchItemsForSprayKey("__youtube").catch(() => []),
      fetchItemsForSprayKey("__podcasts").catch(() => [])
    ]);
    if (videosPill !== "all" || activeTab !== "videos") return;
    const edits = { videos: editsFor("videos"), podcasts: editsFor("podcasts") };
    const nameOf = (d) => (d.is_podcast ? d.outlet : videoChannelOf(d));
    const modeOf = (d) => edits[playKind(d)][nameOf(d)];
    const visible = (list) => oncePerLink(list).filter((d) => modeOf(d) !== "hidden").sort(newestFirst);
    const videos = visible(rawVideos);
    const shows = visible(rawShows);
    let all = videos.concat(shows).sort(newestFirst);
    if (podFilter && !all.some((d) => nameOf(d) === podFilter)) podFilter = null;

    let stories = "";
    let used = new Set();
    if (!podFilter) {
      const found = await playStories(videos, shows);
      if (videosPill !== "all" || activeTab !== "videos") return;
      used = found.used;
      stories = found.out.map((x) => `<section class="pl-story"><h2>${escapeHtml(x.lead.headline || "")}</h2>
        <div class="pl-count">${x.sources} of your sources cover this. <a href="${escapeHtml(x.lead.link || "#")}" target="_blank" rel="noopener">Read the story</a></div>
        ${x.video ? playRow(x.video, x.lead.headline) : ""}${x.episode ? playRow(x.episode, x.lead.headline) : ""}</section>`).join("");
    }

    let rest = (podFilter ? all.filter((d) => nameOf(d) === podFilter) : all.filter((d) => !used.has(d.link))).slice(0, 60);
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const top = rest.filter((d) => modeOf(d) === "top" && new Date(d.date).getTime() >= cutoff);
    rest = rest.filter((d) => !top.includes(d));
    const list = [];
    if (top.length) list.push(`<div class="pod-day">Your top channels and shows \u00b7 last 24 hours</div>`, ...top.map((d) => playRow(d)), `<div class="pod-day">Everything else</div>`);
    videoFoldEntries(rest, modeOf).forEach((e) => {
      const row = playRow(e.d);
      if (e.role === "folded") list.push(foldItemHtml(e, row));
      else list.push(e.role === "head" ? row + foldToggleHtml(e) : row);
    });

    main.innerHTML = `<div class="source-single-col-screen">${videosPillRowHtml()}${stories}
      <section class="pl-rest"><h2 class="pl-h">Everything else, newest first</h2>
      ${podTilesHtml(all, "all")}${list.join("")}${all.length ? "" : `<p class="pl-count">Couldn\u2019t load videos or podcasts. Pull down to try again.</p>`}
      <div class="pl-add">${addChannelBarHtml()}${addPodcastBarHtml()}</div></section></div>`;
    wireAddChannelBar(main);
    wireVideosPills(main);
    wirePodTiles(main);
    refreshFeedCaption();
    paintPodcastPlayer();
  }

  function videoFoldEntries(list, modeOf) {
    const firstOfDay = new Map();
    const groups = new Map();
    const folded = new Set();
    for (const d of list) {
      const ch = videoChannelOf(d);
      if (!ch || (modeOf ? modeOf(d) : videoModeFor(ch)) !== "fold") continue;
      const k = ch + "|" + new Date(d.date || 0).toDateString();
      if (!firstOfDay.has(k)) { firstOfDay.set(k, d); continue; }
      const head = firstOfDay.get(k);
      if (!groups.has(head)) groups.set(head, []);
      groups.get(head).push(d);
      folded.add(d);
    }
    const out = [];
    for (const d of list) {
      if (folded.has(d)) continue;
      const g = groups.get(d);
      out.push({ d, role: g ? "head" : "normal", count: g ? g.length : 0, headKey: String(d.id) });
      if (g) g.forEach(f => out.push({ d: f, role: "folded", headKey: String(d.id) }));
    }
    return out;
  }

  function videosPillRowHtml() {
    const b = (k, label) => `<button type="button" class="spray-pill vid-pill${videosPill === k ? " active" : ""}" data-vpill="${k}" aria-pressed="${videosPill === k}"><span class="spray-pill-label">${label}</span></button>`;
    return `<div class="vid-pill-row" role="group" aria-label="All, videos or podcasts">${b("all", "All")}${b("videos", "Videos")}${b("podcasts", "Podcasts")}</div>`;
  }
  function wireVideosPills(root) {
    root.querySelectorAll("[data-vpill]").forEach(btn => btn.addEventListener("click", () => {
      const k = btn.dataset.vpill;
      if (k === videosPill) return;
      videosPill = k;
      podFilter = null;
      videoTopShown = false;
      window.scrollTo(0, 0);
      renderVideos();
    }));
  }

  function addChannelBarHtml() {
    return `<div class="vid-add-bar"><button type="button" class="btn vid-add-btn" id="vidAddChannel">+ Add a channel</button></div>`;
  }
  function addPodcastBarHtml() {
    return `<div class="vid-add-bar"><button type="button" class="btn vid-add-btn" id="vidAddPodcast">+ Add a podcast</button></div>`;
  }
  function wireAddChannelBar(root) {
    const b = root.querySelector("#vidAddChannel");
    if (b) b.addEventListener("click", () => startAddChannel());
    const pb = root.querySelector("#vidAddPodcast");
    if (pb) pb.addEventListener("click", () => startAddPodcast());
  }

  // Podcasts: a strip of show tiles (orange dot = new since you last tapped it, kept on this
  // device only), tap a tile to see only that show, and Today / Yesterday labels in the list.
  const POD_SEEN_KEY = "source_pod_seen";
  let podFilter = null;
  function podSeenMap() { try { const o = JSON.parse(localStorage.getItem(POD_SEEN_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch (_) { return {}; } }
  function podTilesHtml(list, kind) {
    const mixed = kind === "all";
    const seen = podSeenMap(), names = [];
    list.forEach(d => { const c = videoChannelOf(d); if (c && !names.includes(c)) names.push(c); });
    const edits = mixed ? Object.assign({}, editsFor("videos"), editsFor("podcasts")) : readVideoEdits();
    const tops = names.filter(n => edits[n] === "top").slice(0, 10);
    const shown = (tops.length ? tops : names).slice(0, 10);
    const isPod = (n) => (mixed ? list.some(d => videoChannelOf(d) === n && d.is_podcast) : !!kind);
    const what = mixed ? "source" : kind ? "show" : "channel", ep = mixed ? "video or episode" : kind ? "episode" : "video";
    const logoFor = n => { const hit = list.find(d => videoChannelOf(d) === n && d.channel_logo); return hit ? hit.channel_logo : ""; };
    const tiles = shown.map(n => {
      const newest = list.find(d => videoChannelOf(d) === n);
      const fresh = newest && (Date.parse(newest.date) || 0) > (seen[n] || 0) && Object.keys(seen).length > 0;
      // Channels: the YouTube channel logo, then the outlet logo. Shows: the outlet's show art, then the newest episode's art.
      const outletLogo = `/api/logo?o=${encodeURIComponent(n)}`;
      const pod = isPod(n);
      const primary = pod ? outletLogo : (logoFor(n) || outletLogo);
      const fallback = pod ? ((newest && newest.image_url) || "") : (logoFor(n) ? outletLogo : "");
      const art = `<img class="tile-art" src="${escapeHtml(primary)}" data-fb="${escapeHtml(fallback)}" alt="" loading="lazy" onerror="if(this.dataset.fb){var f=this.dataset.fb;this.dataset.fb='';this.src=f}else{this.remove()}">`;
      return `<button type="button" class="story-tile${podFilter === n ? " is-active" : ""}" data-podshow="${escapeHtml(n)}" aria-pressed="${podFilter === n}"><span class="story-tile-box${mixed && pod ? " tile-round" : ""}" style="background:${storyTileColor(n)}">${escapeHtml(storyInitials(n))}${art}${fresh ? '<span class="story-dot"></span>' : ""}</span><span class="story-tile-name">${escapeHtml(n)}</span></button>`;
    }).join("");
    const plus = mixed ? "" : `<button type="button" class="story-tile story-tile-add" data-tileadd="${kind ? "pod" : "vid"}" aria-label="Add a ${what}"><span class="story-tile-box story-tile-plus">+</span><span class="story-tile-name">Add</span></button>`;
    const line = podFilter
      ? `<div class="stories-filter"><span>Showing only <strong>${escapeHtml(podFilter)}</strong>, newest first.</span><button type="button" class="stories-filter-clear" data-podclear="1">Show everything</button></div>`
      : `<div class="stories-cap">${tops.length ? `Your top ${what}s. ` : ""}A dot on a ${what} means a new ${ep} since you last tapped it.</div>`;
    return `<div class="stories-row pod-row"><div class="stories-tiles">${tiles}${plus}</div>${line}</div>`;
  }
  function wirePodTiles(root) {
    root.querySelectorAll("[data-podshow]").forEach(b => b.addEventListener("click", () => {
      const n = b.dataset.podshow;
      if (podFilter === n) podFilter = null;
      else { podFilter = n; const seen = podSeenMap(); seen[n] = Date.now(); try { localStorage.setItem(POD_SEEN_KEY, JSON.stringify(seen)); } catch (_) {} }
      renderVideos({ quiet: true });
    }));
    const c = root.querySelector("[data-podclear]");
    if (c) c.addEventListener("click", () => { podFilter = null; renderVideos({ quiet: true }); });
    const add = root.querySelector("[data-tileadd]");
    if (add) add.addEventListener("click", () => { if (add.dataset.tileadd === "pod") startAddPodcast(); else startAddChannel(); });
  }
  function podDayLabel(d) {
    const t = Date.parse(d.date) || 0; if (!t) return "";
    const now = new Date(); const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (t >= day0) return "Today"; if (t >= day0 - 86400000) return "Yesterday"; return "Earlier";
  }

  // Podcast episode row: square cover (the episode's own artwork, else the show's initials
  // tile), show name and time, headline, and the same Save / Share / tune buttons as a card.
  function vidItemHtml(d) {
    const title = d.title || d.headline || "";
    const ch = d.outlet || d.source || "";
    const iniHtml = `<span class="vid-thumb vid-thumb-ini" style="background:${storyTileColor(ch)}">${escapeHtml(storyInitials(ch))}</span>`;
    const pic = d.image_url ? `<img class="vid-thumb" src="${escapeHtml(d.image_url)}" alt="" loading="lazy" onerror="this.outerHTML='<span class=&quot;vid-thumb vid-thumb-ini&quot; style=&quot;background:${storyTileColor(ch)}&quot;>${escapeHtml(storyInitials(ch))}</span>'">` : iniHtml;
    const logo = channelLogoUrl(d);
    const mark = logo ? `<img class="vq-mark" src="${escapeHtml(logo)}" alt="" loading="lazy" onerror="this.remove()">` : "";
    return `<div class="pod-item vid-item"><a class="pod-main" href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener">${pic}<span class="pod-body"><span class="pod-meta">${mark}${escapeHtml(ch)} \u00b7 ${relTime(d.date)}</span><span class="pod-title">${newDotHtml(d)}${escapeHtml(title)}</span></span></a>${videoQuietActions(d, "pod-actions")}</div>`;
  }
  function podItemHtml(d) {
    const title = d.title || d.headline || "";
    const show = d.outlet || d.source || "";
    const art = d.image_url
      ? `<img class="pod-art" src="${escapeHtml(d.image_url)}" alt="" loading="lazy" onerror="this.outerHTML='<span class=&quot;pod-art pod-art-ini&quot; style=&quot;background:${storyTileColor(show)}&quot;>${escapeHtml(storyInitials(show))}</span>'">`
      : `<span class="pod-art pod-art-ini" style="background:${storyTileColor(show)}">${escapeHtml(storyInitials(show))}</span>`;
    return `<div class="pod-item"><a class="pod-main" href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener">${art}<span class="pod-body"><span class="pod-meta">${escapeHtml(show)} \u00b7 ${relTime(d.date)}</span><span class="pod-title">${newDotHtml(d)}${escapeHtml(title)}</span></span></a><div class="pod-actions">${cardActionsHtml(d, true)}</div></div>`;
  }

  async function renderVideos(opts) {
    const quiet = !!(opts && opts.quiet);
    const main = document.getElementById("main");
    const keepY = quiet ? (window.scrollY || 0) : 0;
    tuneKind = null;
    if (videosPill === "all") {
      await renderPlayAll(quiet && !!main.querySelector(".vid-pill-row"));
      if (quiet) window.scrollTo(0, keepY);
      return;
    }
    const pod = onPodcasts();
    const hasShell = !!main.querySelector(".vid-pill-row");
    if (!quiet && !hasShell) main.innerHTML = stateBlock({ title: pod ? "Loading Podcasts" : "Loading Videos", body: pod ? "Progressive Podcasts" : "Best of YouTube", spin: true });
    try {
      const items = await fetchItemsForSprayKey(pod ? "__podcasts" : "__youtube");
      if (activeTab !== "videos") return;
      const topBar = videosPillRowHtml();
      const emptyBar = videosPillRowHtml() + (pod ? addPodcastBarHtml() : addChannelBarHtml());
      const edits = readVideoEdits();
      const sortedAll = items
        .filter(d => edits[videoChannelOf(d)] !== "hidden")
        .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
      const sorted = podFilter ? sortedAll.filter(d => videoChannelOf(d) === podFilter) : sortedAll;
      if (items.length === 0) {
        videoTopShown = false;
        main.innerHTML = `<div class="source-single-col-screen">${emptyBar}</div>` + stateBlock({ glyph: "\u2205", title: "NO SIGNAL", body: pod ? "No episodes available right now." : "No videos available right now." });
        wireAddChannelBar(main); wireVideosPills(main);
        refreshFeedCaption();
        return;
      }
      if (sorted.length === 0) {
        videoTopShown = false;
        main.innerHTML = `<div class="source-single-col-screen">${videosPillRowHtml()}</div>` + stateBlock({ glyph: "\u2205", title: "NOTHING SHOWING", body: `Every ${pod ? "episode" : "video"} is hidden by your changes. Tap the line under the header to restore.` });
        wireVideosPills(main);
        refreshFeedCaption();
        return;
      }
      const DAY = 24 * 60 * 60 * 1000;
      const topSet = new Set(Object.keys(edits).filter(k => edits[k] === "top"));
      const topItems = sorted.filter(d => topSet.has(videoChannelOf(d)) && Date.now() - (Date.parse(d.date) || 0) <= DAY).slice(0, 15);
      const topIds = new Set(topItems);
      const rest = sorted.filter(d => !topIds.has(d));
      const entries = [];
      videoTopShown = topItems.length > 0;
      if (topItems.length) {
        const names = []; topItems.forEach(d => { const c = videoChannelOf(d); if (c && !names.includes(c)) names.push(c); });
        entries.push({ role: "group", label: pod ? "Your top shows \u00b7 last 24 hours" : "Your top channels \u00b7 last 24 hours", outlets: names });
        topItems.forEach(d => entries.push({ d, role: "normal" }));
        entries.push({ role: "group", plain: true, label: "Everything else, newest first" });
      }
      let lastDay = "";
      videoFoldEntries(rest).forEach(e => {
        if (pod && e.role !== "folded") { const dl = podDayLabel(e.d); if (dl && dl !== lastDay) { lastDay = dl; entries.push({ role: "group", plain: true, label: dl }); } }
        entries.push(e);
      });
      let n = 0;
      const html = entries.map(e => {
        if (e.role === "group") return relGroupHtml(e);
        const card = pod ? podItemHtml(e.d) : (n++ === 0 ? renderDispatchCard(e.d, false, true, null) : vidItemHtml(e.d));
        if (e.role === "folded") return foldItemHtml(e, card);
        return e.role === "head" ? card + foldToggleHtml(e) : card;
      }).join("");
      main.innerHTML = `<div class="source-single-col-screen">${topBar}${podTilesHtml(sortedAll, pod)}${html}</div>`;
      wireAddChannelBar(main);
      wireVideosPills(main);
      wirePodTiles(main);
      wireSaveButtons(main);
      wireVideoShareButtons(main);
      main.insertAdjacentHTML("beforeend", readFootnoteHtml());
      refreshFeedCaption();
      if (quiet) window.scrollTo(0, keepY);
    } catch (e) {
      main.innerHTML = stateBlock({ glyph: "!", title: "TRANSMISSION FAILED", body: e.message || "Could not load videos." });
    }
  }

  // ---------------------------------------------------------------
  // READ — the RSS reader, built on RSS Packs. Maps to /api/dispatches.
  // Cards show a stored image immediately when the feed had one at
  // import time; only fall back to a live og:image lookup for items
  // that don't. Cards whose article is also trending on Bluesky get
  // a badge linking over to Buzz.
  // ---------------------------------------------------------------
  // Currently open story in the Desktop reader pane. Persists across a
  // manual refresh as long as that story is still in the fresh list;
  // falls back to the newest item otherwise.
  let selectedDispatch = null;
  let pendingSearchDispatch = null; // set by a search-result click that needs Read to render with this item selected
  // Expand-in-place toggle for the Desktop split reader pane (read-layout)
  // and Classic's 3-pane reader (read-classic) — hides the feed list/
  // sidebar and lets the reader pane use the full main content width.
  // Header/nav/tab bar stay visible; this is NOT a true browser-fullscreen
  // overlay, just a scoped "fill the main area" mode.
  let readerFullscreen = false;

  // Set (non-null) only when the reader is viewing exactly ONE of their
  // own, non-official RSS Packs via the toggle bar — {slug, name}. Read by
  // sprayAddButton() to flip "+ RSS Pack" (open the picker) into a one-tap
  // "− Remove" for every card shown, since everything in view got there
  // BY BEING a member of that RSS Pack. Recomputed each fetchReadItems()
  // call; cleared whenever "All", multiple RSS Packs, or a built-in slot
  // (__youtube/__bluesky) is active, or the single active RSS Pack isn't
  // one the reader actually owns (e.g. someone else's public RSS Pack).
  let quickRemoveContext = null;

  // Shared official flagship RSS Pack slug — matches server.mjs's
  // OFFICIAL_HEADLINES_SPRAY_SLUG. Used as the "News" fallback for
  // anonymous readers (who can't hit /api/my/spray-bar) and before the
  // signed-in reader's own bar has loaded.
  const OFFICIAL_NEWS_SLUG = "headlines-best-in-the-world";
  const ACTIVE_SPRAY_KEY = "source_active_spray";

  let sprayBarData = null; // { news: {slug,name}, sprays: [{slug,name}] }
  // Multi-select: a reader can view several RSS Packs combined at once.
  // Stored as a JSON array in localStorage, held as a Set at runtime.
  // "all" is treated as exclusive with everything else — selecting it
  // clears any other picks, and picking anything else drops "all".
  let activeSprayKeys = loadStoredSprayKeys();

  function loadStoredSprayKeys() {
    try {
      const raw = localStorage.getItem(ACTIVE_SPRAY_KEY);
      if (!raw) return new Set(["all"]);
      // Migrate the old single-string format from before multi-select.
      if (raw[0] !== "[") return new Set([raw]);
      const arr = JSON.parse(raw);
      // Migrate readers who had Best of YouTube active in Read's
      // multi-select before it moved to its own Videos tab — it's no
      // longer a valid toggle-bar member (no pill renders for it
      // anymore), so a returning reader with it as their sole/only
      // selection would otherwise be stuck viewing it with no way to
      // toggle it off. It's still available fine as a source, just via
      // the Videos tab now instead of merged into Read.
      const filtered = Array.isArray(arr) ? arr.filter(k => k !== "__youtube") : [];
      return new Set(filtered.length ? filtered : ["all"]);
    } catch (e) {
      return new Set(["all"]);
    }
  }

  function persistActiveSprayKeys() {
    localStorage.setItem(ACTIVE_SPRAY_KEY, JSON.stringify(Array.from(activeSprayKeys)));
  }

  // SOURCE!-only display shortener: the shared flagship RSS Pack's real
  // name ("Headlines: Best in the World") stays unchanged everywhere
  // else (N38YO homepage, spray.html, the RSS feed title) — this is a
  // presentation-only override for tab/pill labels in this app, where
  // the full name is too wordy. Any other RSS Pack's name passes through
  // untouched.
  function sprayDisplayName(slug, name) {
    if (slug === OFFICIAL_NEWS_SLUG) return "Headlines";
    // A My Feed slug looks like "my-feed-18f118"; a pill must never show it.
    if (/^my-feed(-|$)/.test(String(slug || ""))) return "My Feed";
    return name;
  }

  async function loadSprayBar(force) {
    // A placeholder (signed-out, or a failed request) is never kept as the answer:
    // it used to stick and hide every Pack pill until something forced a refetch.
    if (sprayBarData && !force && !sprayBarData._fallback) return sprayBarData;
    if (!currentUser) {
      // Packs picked on the first screen stay on this device until sign-in, and
      // show as tabs meanwhile (applyPendingOnboarding merges them into the account).
      const held = readPendingOnboarding();
      const sprays = ((held && held.packs) || []).filter(sl => sl && sl !== OFFICIAL_NEWS_SLUG)
        .map(sl => ({ slug: sl, name: (held.names && held.names[sl]) || sl }));
      sprayBarData = { news: { slug: OFFICIAL_NEWS_SLUG, name: "SOURCE! News" }, sprays, _fallback: true };
      return sprayBarData;
    }
    try {
      sprayBarData = await api("/api/my/spray-bar");
    } catch (e) {
      sprayBarData = { news: { slug: OFFICIAL_NEWS_SLUG, name: "SOURCE! News" }, sprays: [], _fallback: true };
    }
    return sprayBarData;
  }

  function toggleActiveSpray(key) {
    markTipDone("pack");
    // A pill is a lens: tapping one swaps the whole feed to that Pack's sources.
    // Tapping the lens you are already on goes back to All.
    if (key === "all" || activeSprayKeys.has(key)) activeSprayKeys = new Set(["all"]);
    else activeSprayKeys = new Set([key]);
    persistActiveSprayKeys();
    selectedDispatch = null;
    renderRead();
  }

  // Pills the reader switched off on the Your Packs screen that the server has no
  // removal for (the News pill and Best of Bluesky). Device-only, said so on screen.
  function readHiddenPills() {
    try { const a = JSON.parse(localStorage.getItem("source_hidden_pills") || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; }
  }
  function writeHiddenPills(list) {
    try { localStorage.setItem("source_hidden_pills", JSON.stringify(list)); } catch (e) { /* storage blocked: the pill just stays on */ }
  }

  // Shared by both the horizontal pill bar (renderSprayToggle) and the
  // Classic view's vertical sidebar (renderClassicSidebar) — same
  // underlying list, two different renderings of it, so they can never
  // drift out of sync with each other.
  async function getSprayBarPills() {
    await loadSprayBar();
    const hiddenPills = readHiddenPills(); // News and Best of Bluesky can be switched off on the Your Packs screen (this device only)
    const pills = [{ key: "all", label: "All", removable: false }];
    if (!hiddenPills.includes("__news")) pills.push({ key: sprayBarData.news.slug, label: sprayDisplayName(sprayBarData.news.slug, sprayBarData.news.name) || "News", removable: false });
    if (!hiddenPills.includes("__bluesky")) pills.push({ key: "__bluesky", label: "Best of Bluesky", removable: false });
    sprayBarData.sprays.forEach(s => pills.push({ key: s.slug, label: sprayDisplayName(s.slug, s.name), removable: true }));
    // If the lens on screen has no pill (a stale list), show one for it instead of
    // leaving every pill unhighlighted.
    for (const k of activeSprayKeys) {
      if (k && k !== "all" && !pills.some(p => p.key === k)) pills.push({ key: k, label: (k === "__bluesky" ? "Best of Bluesky" : sprayDisplayName(k, (typeof mixMetaCache !== "undefined" && mixMetaCache.get(k) && mixMetaCache.get(k).name) || k)), removable: false });
    }
    return pills;
  }

  // Removes an RSS Pack from the reader's own bar/sidebar list (DELETE
  // /api/my/spray-bar/:slug) — does NOT delete the Pack itself, whether
  // owned or merely followed; it's still findable via Your Sources or
  // Browse RSS Packs and can be re-added anytime. Distinct from the
  // active-only × in renderSprayToggle, which just deselects a pill from
  // the CURRENT multi-select view without touching the bar list at all.
  async function removeSprayFromBar(slug) {
    if (activeSprayKeys.has(slug)) {
      activeSprayKeys.delete(slug);
      if (activeSprayKeys.size === 0) activeSprayKeys.add("all");
      persistActiveSprayKeys();
    }
    try {
      await api(`/api/my/spray-bar/${encodeURIComponent(slug)}`, { method: "DELETE" });
      sprayBarData = await api("/api/my/spray-bar");
      toast("Removed from your bar.");
    } catch (e) {
      toast(e.message || "Couldn't remove that RSS Pack.");
    }
    selectedDispatch = null;
    renderRead();
  }

  // The "+ Add" menu: the three ways to grow your reading list, pinned at
  // the start of the pill bar instead of three pills hiding at the far end
  // of a sideways scroll.
  function closeAddMenu() { const el = document.getElementById("addMenuOverlay"); if (el) el.remove(); }
  function openAddMenu() {
    closeAddMenu();
    const el = document.createElement("div");
    el.id = "addMenuOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head"><span><strong>Add to your reading</strong></span>
          <button class="spray-picker-close" id="addMenuClose" aria-label="Close">\u00d7</button></div>
        <button type="button" class="tune-opt" data-act="browse"><span class="tune-opt-title">Browse Packs</span><span class="tune-opt-sub">Ready-made collections of sources. Follow one in a tap.</span></button>
        <button type="button" class="tune-opt" data-act="feed"><span class="tune-opt-title">Add a source</span><span class="tune-opt-sub">Paste any site's address. SOURCE! finds it.</span></button>
        <button type="button" class="tune-opt" data-act="create"><span class="tune-opt-title">Create a Pack</span><span class="tune-opt-sub">Build your own collection and share it.</span></button>
        <button type="button" class="tune-opt" data-act="feeds"><span class="tune-opt-title">Sources and Packs</span><span class="tune-opt-sub">Everything you follow and build, in one place.</span></button>
        <button type="button" class="tune-opt" data-act="import"><span class="tune-opt-title">Import from another reader</span><span class="tune-opt-sub">Bring your sources from Feedly, Inoreader, NetNewsWire and others.</span></button>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => {
      if (e.target === el || e.target.closest("#addMenuClose")) { closeAddMenu(); return; }
      const b = e.target.closest("[data-act]");
      if (!b) return;
      const act = b.dataset.act;
      closeAddMenu();
      if (act === "browse") openPublicPackPicker();
      else if (act === "feed") jumpToAddFeed();
      else if (act === "create") { markTipDone("build"); switchTab("sources"); openCreateFlow(); }
      else if (act === "feeds") switchTab("sources");
      else if (act === "import") openImportSheet();
    });
  }
  // Entry point for OPML import from the "+ Add" menu and the first-session card.
  // Importing needs an account (feeds are stored on it), so sign in first, in place.
  // The file picker opens from a tap inside this sheet, which browsers require.
  function openImportSheet() {
    if (!requireSignIn("Sign in to import your feeds.", openImportSheet)) return;
    const el = openOpmlSheet(`
      <div class="spray-picker-head"><span><strong>Import from another reader</strong></span><button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button></div>
      <p class="spray-picker-sub">In your other reader, export your feeds as an OPML file, then choose it here. Outlets SOURCE! already carries are matched for free. The rest are added as your own feeds, up to 50. Each folder becomes a private RSS Pack.</p>
      <button class="btn primary" id="opmlPick" type="button" style="width:100%;">Choose OPML file</button>
      <input type="file" id="opmlFileSheet" accept=".opml,.xml,text/xml,application/xml,text/x-opml" hidden>`);
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    const input = el.querySelector("#opmlFileSheet");
    el.querySelector("#opmlPick").addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      const f = input.files && input.files[0];
      input.value = "";
      if (f) startOpmlImport(f);
    });
  }

  async function renderSprayToggle() {
    const el = document.getElementById("sprayToggle");
    if (!el) return;
    // Classic view has its own vertical sidebar showing this exact same
    // list (see renderClassicSidebar) — the horizontal pill bar would
    // just be a redundant second copy of the same control while it's
    // active, so it hides itself rather than double up.
    // Only the DESKTOP 3-pane Classic has that sidebar. Mobile Classic is a
    // plain list with no sidebar, so the bar must stay visible there.
    if (activeTab !== "read" || (getReadDisplay() === "classic" && getLayoutMode() === "desktop")) { el.hidden = true; return; }
    const pills = await getSprayBarPills();
    el.hidden = false;
    el.innerHTML = pills.map(p => {
      const active = activeSprayKeys.has(p.key);
      return `
        <button class="spray-pill${active ? " active" : ""}" data-key="${escapeHtml(p.key)}" title="${escapeHtml(p.label)}">
          <span class="spray-pill-label">${escapeHtml(p.label)}</span>${p.removable ? `<span class="spray-pill-remove" data-remove-slug="${escapeHtml(p.key)}" title="Remove from your bar">×</span>` : (active && p.key !== "all" ? `<span class="spray-pill-x" data-key="${escapeHtml(p.key)}">×</span>` : "")}
        </button>`;
    }).join("") + `<button class="spray-pill spray-pill-menu" data-key="__menu" aria-haspopup="dialog">+ Add</button>`;
    const actPill = el.querySelector(".spray-pill.active");
    el.scrollLeft = actPill ? Math.max(0, actPill.offsetLeft - 16) : 0;
    el.querySelectorAll(".spray-pill-x").forEach(x => {
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleActiveSpray(x.dataset.key);
      });
    });
    el.querySelectorAll(".spray-pill-remove").forEach(x => {
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        removeSprayFromBar(x.dataset.removeSlug);
      });
    });
    el.querySelectorAll(".spray-pill").forEach(btn => {
      btn.addEventListener("click", () => {
        if (btn.dataset.key === "__menu") { openAddMenu(); return; }
        if (btn.dataset.key === "__top") { setTopN(topN > 0 ? 0 : 3); renderSprayToggle(); return; }
        if (btn.dataset.key === "__create") { switchTab("sources"); openCreateFlow(); return; }
        if (btn.dataset.key === "__addfeed") { jumpToAddFeed(); return; }
        if (btn.dataset.key === "__browse") { openPublicPackPicker(); return; }
        toggleActiveSpray(btn.dataset.key);
      });
    });
  }

  // Populated as a side effect of fetchItemsForSprayKey() whenever it
  // fetches a real RSS Pack (not the built-in __youtube/__bluesky slots) —
  // slug -> {name, is_owner, is_official}. Read by fetchReadItems() to
  // decide whether the single active RSS Pack qualifies for quick-remove.
  const mixMetaCache = new Map();

  // ---------------------------------------------------------------
  // My Feed: Tune sheet, Show less (fold) and Hide.
  // The reader's main feed is a real Pack they own (see GET /api/my/feed).
  // Hide never shows a source; Show less shows a source's newest story of
  // the day and folds the day's older ones into one tappable row under it.
  // Both apply ONLY to items that arrive through My Feed. Signed out, edits
  // are held on the device (FEED_EDITS_KEY) and filter the default Headlines
  // view, then move into the account at sign-in. Nothing here infers or
  // learns: every change is one the reader made, shown in the caption, and
  // undoable.
  // ---------------------------------------------------------------
  const FEED_EDITS_KEY = "source_feed_edits";
  let myFeed = null; // signed in: { slug, total, hidden, fold, started, modes: Map, list: [] }
  let myFeedPromise = null;
  let lastShown = []; // the list the Read tab is showing, for press-and-hold lookups
  const FEED_MUTES_KEY = "source_feed_mutes";
  let mutes = []; // signed in: the reader's list from the server
  let mutedCaught = new Map(); // word -> items it left out of the list loaded last
  let muteRegexCache = { key: "", list: [] };

  function readHeldMutes() {
    try {
      const v = JSON.parse(localStorage.getItem(FEED_MUTES_KEY) || "null");
      return Array.isArray(v) ? v.map(String) : [];
    } catch (e) { return []; }
  }
  function writeHeldMutes(list) {
    if (!list.length) localStorage.removeItem(FEED_MUTES_KEY);
    else localStorage.setItem(FEED_MUTES_KEY, JSON.stringify(list));
  }
  // Words muted for everyone at first. A reader can turn any of them off and
  // it stays off (device when signed out, account when signed in). Keep this
  // list in step with SERVER_DEFAULT_MUTES in server.mjs.
  const DEFAULT_MUTES = ["yglesias"];
  const DEFAULT_OFF_KEY = "source_default_mutes_off";
  let defaultsOffServer = [];
  function readDefaultsOff() {
    try {
      const v = JSON.parse(localStorage.getItem(DEFAULT_OFF_KEY) || "null");
      return Array.isArray(v) ? v.map(String) : [];
    } catch (e) { return []; }
  }
  function writeDefaultsOff(list) {
    if (!list.length) localStorage.removeItem(DEFAULT_OFF_KEY);
    else localStorage.setItem(DEFAULT_OFF_KEY, JSON.stringify(list));
  }
  function defaultsOff() { return currentUser ? defaultsOffServer : readDefaultsOff(); }
  function activeDefaultMutes() { const off = defaultsOff(); return DEFAULT_MUTES.filter(w => !off.includes(w)); }
  function isDefaultMute(w) { return DEFAULT_MUTES.includes(w); }
  function capWord(w) { return w ? w.charAt(0).toUpperCase() + w.slice(1) : w; }
  // Default mutes also apply to the plain Headlines / All views, which is
  // where a reader without My Feed reads. Other Packs are left alone.
  function defaultMuteApplies(key) { return key === "all" || key === OFFICIAL_NEWS_SLUG; }
  function currentMutes() {
    const own = currentUser ? mutes : readHeldMutes();
    return [...new Set([...activeDefaultMutes(), ...own])];
  }
  // Whole-word, case-insensitive, Unicode-aware: "ice" never matches "police".
  function muteRegexes(onlyWords) {
    const words = onlyWords || currentMutes();
    const key = words.join("\u0001");
    if (muteRegexCache.key !== key) {
      muteRegexCache = {
        key,
        list: words.map(w => ({ w, re: new RegExp("(^|[^\\p{L}\\p{N}])" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![\\p{L}\\p{N}])", "iu") })),
      };
    }
    return muteRegexCache.list;
  }
  function mutedWordsIn(d, regs) {
    const text = (d.headline || d.title || "") + " " + (d.excerpt || "");
    return (regs || muteRegexes()).filter(m => m.re.test(text)).map(m => m.w);
  }

  function readHeldFeedEdits() {
    try {
      const v = JSON.parse(localStorage.getItem(FEED_EDITS_KEY) || "null");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch (e) { return {}; }
  }
  function writeHeldFeedEdits(o) {
    if (!Object.keys(o).length) localStorage.removeItem(FEED_EDITS_KEY);
    else localStorage.setItem(FEED_EDITS_KEY, JSON.stringify(o));
  }
  function feedModeFor(outlet) {
    if (currentUser) return (myFeed && myFeed.modes.get(outlet)) || "on";
    return readHeldFeedEdits()[outlet] || "on";
  }
  // Does an RSS Pack key in view carry the reader's feed edits?
  function feedApplies(key) {
    if (currentUser) return !!(myFeed && key === myFeed.slug);
    return key === "all" || key === OFFICIAL_NEWS_SLUG;
  }
  function feedEditsActiveInView() {
    return Array.from(activeSprayKeys).some(feedApplies);
  }
  function setMyFeedFromSummary(sm) {
    if (!sm || !sm.exists) { myFeed = null; return; }
    myFeed = {
      slug: sm.slug, total: sm.total, hidden: sm.hidden, fold: sm.fold, top: sm.top || 0,
      started: sm.started_from_headlines_at || null,
      list: sm.modes || [],
      modes: new Map((sm.modes || []).map(m => [m.outlet, m.mode])),
    };
  }
  async function loadMyFeed() {
    if (!currentUser) { myFeed = null; return; }
    try { setMyFeedFromSummary(await api("/api/my/feed")); } catch (e) { /* fail soft: no edits applied */ }
    try { const mr = await api("/api/my/mutes"); mutes = mr.words || []; defaultsOffServer = mr.defaults_off || []; } catch (e) { mutes = []; }
  }
  function ensureMyFeedLoaded() {
    if (!currentUser) return Promise.resolve();
    if (!myFeedPromise) myFeedPromise = loadMyFeed();
    return myFeedPromise;
  }
  // Marks items that arrived through a Pack that carries the edits; drops
  // hidden sources for the signed-out (device-held) case. Signed-in Hide is
  // already applied server-side.
  function tagFeedItems(key, items) {
    if (!Array.isArray(items)) return items;
    if (key === "__podcasts") {
      // Episode titles only, same shared mute list as Read and Videos.
      const regsP = muteRegexes();
      if (!regsP.length) return items;
      return items.filter(d => {
        const hit = mutedWordsIn({ title: d.headline || d.title || "", excerpt: "" }, regsP);
        if (!hit.length) return true;
        hit.forEach(w => {
          const arr = mutedCaught.get(w) || [];
          if (!arr.some(x => x.link === d.link)) arr.push(d);
          mutedCaught.set(w, arr);
        });
        return false;
      });
    }
    if (key === "__youtube") {
      // Videos use the same mute list as Read (default words plus the reader's
      // own), matched against titles only. Per-channel edits are not built yet.
      const regsV = muteRegexes();
      if (!regsV.length) return items;
      return items.filter(d => {
        const hit = mutedWordsIn(d, regsV);
        if (!hit.length) return true;
        hit.forEach(w => {
          const arr = mutedCaught.get(w) || [];
          if (!arr.some(x => x.link === d.link)) arr.push(d);
          mutedCaught.set(w, arr);
        });
        return false;
      });
    }
    const full = feedApplies(key);
    const defOnly = !full && defaultMuteApplies(key) && activeDefaultMutes().length > 0;
    if (!full && !defOnly) return items;
    const regs = full ? muteRegexes() : muteRegexes(activeDefaultMutes());
    const watching = regs.length > 0;
    const out = items.filter(d => {
      if (full && !currentUser && feedModeFor((d.outlet || d.source || "").trim()) === "hidden") return false;
      if (watching) {
        const hit = mutedWordsIn(d, regs);
        if (hit.length) {
          hit.forEach(w => {
            const arr = mutedCaught.get(w) || [];
            if (!arr.some(x => x.link === d.link)) arr.push(d);
            mutedCaught.set(w, arr);
          });
          return false;
        }
      }
      return true;
    });
    if (full) out.forEach(d => { d._mf = true; });
    return out;
  }

  // Splits a newest-first list into entries for renderers that support the
  // fold row: normal items, a "head" (newest item of a folded source today,
  // followed by its toggle) and its "folded" items (hidden until expanded).
  function foldEntriesFor(shown, enabled) {
    if (!enabled) return shown.map(d => ({ d, role: "normal" }));
    const firstOfDay = new Map();
    const groups = new Map();
    const folded = new Set();
    for (const d of shown) {
      const outlet = (d.outlet || d.source || "").trim();
      if (!d._mf || !outlet || feedModeFor(outlet) !== "fold") continue;
      const k = outlet + "|" + new Date(d.date || 0).toDateString();
      if (!firstOfDay.has(k)) { firstOfDay.set(k, d); continue; }
      const head = firstOfDay.get(k);
      if (!groups.has(head)) groups.set(head, []);
      groups.get(head).push(d);
      folded.add(d);
    }
    const entries = [];
    for (const d of shown) {
      if (folded.has(d)) continue;
      const g = groups.get(d);
      entries.push({ d, role: g ? "head" : "normal", count: g ? g.length : 0, headKey: String(d.id) });
      if (g) g.forEach(f => entries.push({ d: f, role: "folded", headKey: String(d.id) }));
    }
    return entries;
  }
  function foldItemHtml(e, html) {
    return e.role === "folded" ? `<div class="fold-item" data-fold-of="${escapeHtml(e.headKey)}" hidden>${html}</div>` : html;
  }
  function foldToggleHtml(e) {
    const o = escapeHtml((e.d.outlet || e.d.source || "").trim());
    return `<div class="fold-toggle-row"><button type="button" class="fold-toggle" data-fold-head="${escapeHtml(e.headKey)}" aria-expanded="false">${e.count} more from ${o} today <span class="fold-toggle-act">Show</span></button></div>`;
  }

  const DOTS_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
  // The three-dots button opens the SOURCE sheet ("<Outlet> in My Feed"):
  // Show all / Show fewer / Hide, plus Mute a word. It names the source in
  // its label so the scope is never a guess.
  function tuneButton(d, cls) {
    const src = sprayableSource(d);
    if (!src) return "";
    if (d.is_video) src.video = true;
    if (d.is_podcast) { src.video = true; src.podcast = true; }
    if (d.is_video || d.is_podcast) src.support_url = d.tip_url || d.subscribe_url || "";
    if ((d.is_video || d.is_podcast) && d.reader_added) { src.reader_added = true; src.custom_source_id = d.custom_source_id; }
    if ((d.is_video || d.is_podcast) && d.link) src.item = { link: d.link, title: d.headline || d.title || "", excerpt: String(d.excerpt || "").slice(0, 400), image_url: d.image_url || "", outlet: d.outlet || "", published_at: d.date || "", tip_url: d.tip_url || "", subscribe_url: d.subscribe_url || "" };
    const name = escapeHtml(src.label || (d.is_podcast ? "this show" : d.is_video ? "this channel" : "this source"));
    return `<button type="button" class="tune-btn src-menu-btn${cls ? " " + cls : ""}" data-tune='${escapeHtml(JSON.stringify(src))}' aria-label="Options for ${name}" title="Options for ${name}">${DOTS_SVG}</button>`;
  }

  // Toast with one action (Undo). Uses the same #toast element.
  let toastActionTimer;
  function toastAction(msg, label, fn, label2, fn2) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = "";
    const span = document.createElement("span");
    span.textContent = msg + " ";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = label;
    btn.addEventListener("click", () => { el.classList.remove("show", "has-action"); clearTimeout(toastActionTimer); fn(); });
    el.append(span, btn);
    if (label2 && fn2) {
      const btn2 = document.createElement("button");
      btn2.type = "button";
      btn2.className = "toast-action";
      btn2.textContent = label2;
      btn2.addEventListener("click", () => { el.classList.remove("show", "has-action"); clearTimeout(toastActionTimer); fn2(); });
      el.append(btn2);
    }
    el.classList.add("show", "has-action");
    clearTimeout(toastTimer);
    clearTimeout(toastActionTimer);
    toastActionTimer = setTimeout(() => el.classList.remove("show", "has-action"), 6000);
  }

  const FEED_MODE_LABEL = { on: "In your feed", fold: "Show fewer", hidden: "Hidden", top: "Top source" };
  const TOP_CAP = 10;

  async function setFeedMode(src, outlet, mode) {
    if (!currentUser) {
      const e = readHeldFeedEdits();
      if (mode === "top" && e[outlet] !== "top" && Object.values(e).filter(m => m === "top").length >= TOP_CAP) {
        toast(`You can have up to ${TOP_CAP} top sources. Turn one off first.`);
        return false;
      }
      if (mode === "on") delete e[outlet]; else e[outlet] = mode;
      writeHeldFeedEdits(e);
    } else {
      try {
        const body = src.source_type === "custom" ? { custom_source_id: src.custom_source_id, mode } : { outlet: src.outlet, mode };
        const hadFeed = !!myFeed;
        const sm = await api("/api/my/feed/source-mode", { method: "POST", body: JSON.stringify(body) });
        setMyFeedFromSummary(sm);
        if (!hadFeed) await adoptMyFeed(sm.slug);
      } catch (e) {
        toast(e.message || "Couldn't save that. Try again.");
        return false;
      }
    }
    selectedDispatch = null;
    if (activeTab === "read") renderRead();
    if (activeTab === "buzz") renderBuzz();
    refreshFeedCaption();
    refreshYourFeedScreen();
    refreshTopPublications();
    return true;
  }
  // First edit: News now points at My Feed (server did that). Move a reader who
  // was looking at the plain wire onto it so the edit shows up right away.
  async function adoptMyFeed(slug) {
    await loadSprayBar(true);
    const onlyDefault = activeSprayKeys.has("all") || (activeSprayKeys.size === 1 && activeSprayKeys.has(OFFICIAL_NEWS_SLUG));
    if (onlyDefault) {
      activeSprayKeys = new Set([slug]);
      persistActiveSprayKeys();
    }
  }
  async function applyFeedMode(src, mode) {
    const outlet = src.source_type === "custom" ? (src.label || "") : src.outlet;
    const prev = feedModeFor(outlet);
    closeTuneSheet();
    if (prev === mode) return;
    const ok = await setFeedMode(src, outlet, mode);
    if (!ok) return;
    const inView = feedEditsActiveInView();
    let msg;
    if (mode === "hidden") {
      const left = currentUser && myFeed ? myFeed.total - myFeed.hidden : null;
      msg = currentUser
        ? (inView ? `${outlet} hidden. My Feed is now ${left} sources.` : `${outlet} hidden from My Feed.`)
        : `${outlet} hidden. Sign in to keep this on every device.`;
    } else if (mode === "top") {
      msg = `${outlet} is a top source. Its last 24 hours go first in the Classic list.`;
    } else if (mode === "fold") {
      msg = `Showing fewer stories from ${outlet}.`;
    } else {
      msg = `Showing all stories from ${outlet}.`;
    }
    if (mode === "hidden") {
      toastAction(msg, "Undo", () => { setFeedMode(src, outlet, prev); }, "Similar?", () => openVoicesSheet(outlet));
    } else {
      toastAction(msg, "Undo", () => { setFeedMode(src, outlet, prev); });
    }
  }

  function afterFeedChange() {
    selectedDispatch = null;
    if (activeTab === "read") renderRead();
    if (activeTab === "videos") renderVideos({ quiet: true });
    refreshFeedCaption();
    refreshYourFeedScreen();
  }
  async function addMute(raw) {
    const word = String(raw || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (word.length < 2) { toast("Type a word or two letters or more."); return null; }
    if (currentUser) {
      try {
        const hadFeed = !!myFeed;
        const r = await api("/api/my/mutes", { method: "POST", body: JSON.stringify({ word }) });
        mutes = r.words || [];
        await loadMyFeed();
        if (!hadFeed) await adoptMyFeed(r.slug);
      } catch (e) { toast(e.message || "Couldn't save that. Try again."); return null; }
    } else {
      const list = readHeldMutes();
      if (!list.includes(word)) {
        if (list.length >= 50) { toast("You can mute up to 50 words."); return null; }
        list.push(word);
        writeHeldMutes(list);
      }
    }
    afterFeedChange();
    return word;
  }
  async function setDefaultMute(word, on) {
    if (currentUser) {
      try {
        const r = on
          ? await api(`/api/my/mutes/default-off?word=${encodeURIComponent(word)}`, { method: "DELETE" })
          : await api("/api/my/mutes/default-off", { method: "POST", body: JSON.stringify({ word }) });
        defaultsOffServer = r.defaults_off || [];
      } catch (e) { toast(e.message || "Couldn't save that. Try again."); return; }
    } else {
      const off = readDefaultsOff().filter(w => w !== word);
      if (!on) off.push(word);
      writeDefaultsOff(off);
    }
    afterFeedChange();
    if (!on) toastAction(`Stopped muting \u201c${capWord(word)}\u201d.`, "Undo", () => setDefaultMute(word, true));
  }
  async function removeMute(word) {
    if (isDefaultMute(word) && activeDefaultMutes().includes(word)) return setDefaultMute(word, false);
    if (currentUser) {
      try { mutes = (await api(`/api/my/mutes?word=${encodeURIComponent(word)}`, { method: "DELETE" })).words || []; }
      catch (e) { toast(e.message || "Couldn't save that. Try again."); return; }
    } else {
      writeHeldMutes(readHeldMutes().filter(w => w !== word));
    }
    afterFeedChange();
  }
  async function muteFromInput(input) {
    const word = await addMute(input.value);
    if (!word) return;
    closeTuneSheet();
    toastAction(feedEditsActiveInView() ? `Muted \u201c${word}\u201d.` : `Muted \u201c${word}\u201d. It applies in My Feed.`, "Undo", () => removeMute(word));
  }

  function closeTuneSheet() {
    const el = document.getElementById("tuneOverlay");
    if (el) el.remove();
  }
  function openTuneSheet(src) {
    closeTuneSheet();
    const outlet = src.source_type === "custom" ? (src.label || "this source") : src.outlet;
    const cur = feedModeFor(outlet);
    const el = document.createElement("div");
    el.id = "tuneOverlay";
    el.className = "spray-picker-overlay";
    const opt = (mode, title, sub) => `<button type="button" class="tune-opt${cur === mode ? " on" : ""}" data-mode="${mode}"><span class="tune-opt-title">${title}${cur === mode ? " \u2713" : ""}</span><span class="tune-opt-sub">${sub}</span></button>`;
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span><strong>${escapeHtml(outlet)}</strong> in My Feed</span>
          <button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button>
        </div>
        <p class="spray-picker-sub">${currentUser ? "Changes only your own feed. You can change it anytime." : "Changes only your own feed. Saved on this device until you sign in."}</p>
        ${opt("top", "Top source", "Their stories from the last 24 hours go first, in their own labeled section (Classic list).")}
        ${opt("on", "Show all their stories", "Everything they post, newest first.")}
        ${opt("fold", "Show fewer", "Their newest story each day shows. The rest fold into one row.")}
        ${opt("hidden", "Hide " + escapeHtml(outlet), "Never shown. Bring it back from My Feed.")}
        <div class="tune-mute">
          <div class="tune-opt-title" style="margin-top:14px;">Mute a word</div>
          <div class="spray-picker-newrow">
            <input type="text" id="tuneMuteInput" placeholder="Word or phrase" maxlength="40" autocomplete="off">
            <button class="btn" id="tuneMuteBtn" type="button">Mute</button>
          </div>
          <div class="tune-opt-sub">Leaves out stories with that whole word in the headline or excerpt. Only in your feed.</div>
        </div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeTuneSheet(); });
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    // Tapping the option that is already on turns it off (back to "Show all their stories").
    el.querySelectorAll(".tune-opt").forEach(b => b.addEventListener("click", () => applyFeedMode(src, b.dataset.mode === cur && cur !== "on" ? "on" : b.dataset.mode)));
    const mi = el.querySelector("#tuneMuteInput");
    el.querySelector("#tuneMuteBtn").addEventListener("click", () => muteFromInput(mi));
    mi.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); muteFromInput(mi); } });
  }

  // The caption keeps the promise honest: it only ever says something is
  // hidden when the reader hid it, and one tap shows what and restores it.
  function feedEditCounts() {
    const defs = activeDefaultMutes();
    const muted = currentMutes().filter(w => !defs.includes(w)).length;
    if (currentUser) return myFeed ? { hidden: myFeed.hidden, fold: myFeed.fold, top: myFeed.top || 0, muted, defs } : { hidden: 0, fold: 0, top: 0, muted, defs };
    const v = Object.values(readHeldFeedEdits());
    return { hidden: v.filter(m => m === "hidden").length, fold: v.filter(m => m === "fold").length, top: v.filter(m => m === "top").length, muted, defs };
  }
  // Oldest first: one setting, saved on this device. It orders everything below
  // Top Stories; Top Stories itself keeps its own printed rule.
  const OLDEST_KEY = "source_oldest_all";
  function oldestChosen() { try { return localStorage.getItem(OLDEST_KEY) === "1"; } catch (e) { return false; } }
  function oldestFirstActive() { return activeTab === "read" && oldestChosen(); }
  function setOldestFirst(on) {
    try { localStorage.setItem(OLDEST_KEY, on ? "1" : "0"); } catch (e) { /* ignore */ }
    refreshFeedCaption();
    if (activeTab === "read") renderRead();
  }

  function refreshFeedCaption() {
    refreshFeedCaptionBase();
    const elOF = document.getElementById("readPromiseCaption");
    if (elOF && oldestFirstActive()) {
      elOF.innerHTML = `Oldest first below Top Stories. Your choice. <button type="button" class="caption-link" id="oldestToggle">Switch back</button>`;
      elOF.hidden = false;
      return;
    }
    const el = document.getElementById("readPromiseCaption");
    if (el && top5Active()) {
      el.innerHTML = el.innerHTML.replace("Sorted by time.", "").replace(/^[\s.\u00b7]+/, "");
      el.hidden = !el.textContent.trim();
    } else if (el && (activeTab === "read" || activeTab === "videos")) el.hidden = false;
    if (el && top5Active()) { /* rule printed in the Top Stories heading */ }
    else if (el && topN === 0 && relevanceAvailable()) el.innerHTML += ` \u00b7 <button type="button" class="caption-link" id="topOnBtn">Turn Top Stories on</button>`;
    if (el && topN === 0 && relevanceAvailable()) el.innerHTML = el.innerHTML.replace("Sorted by time. \u00b7", "Sorted by time \u00b7");
   ;
    if (!relevanceActive()) return;
    if (el) el.innerHTML = el.innerHTML.replace("Sorted by time.", "Sorted by relevance: stories your sources agree on come first.");
  }
  function refreshFeedCaptionBase() {
    const el = document.getElementById("readPromiseCaption");
    if (!el) return;
    if (activeTab === "videos") {
      const own = feedEditCounts().muted;
      const v = videoEditCounts();
      const gone = [];
      if (v.hidden) gone.push(`${v.hidden} channel${v.hidden === 1 ? "" : "s"}`);
      if (own) gone.push(`${own} muted word${own === 1 ? "" : "s"}`);
      if (videosPill === "all") {
        const n = Object.values(editsFor("videos")).concat(Object.values(editsFor("podcasts"))).filter((m) => m === "hidden").length;
        el.textContent = "Matched to Top Stories by title. Newest first under each story." + (n ? ` Hidden by you: ${n}. Restore them under Videos or Podcasts.` : "");
        return;
      }
      const pod = onPodcasts();
      const unit = pod ? "show" : "channel";
      const lead = pod ? "Your podcasts. Newest episode first." : "Your videos. Newest first.";
      const gone2 = pod ? gone.map(g => g.replace(/ channels?$/, m => m.replace("channel", "show"))) : gone;
      const parts = [];
      if (gone2.length) parts.push(`Hidden by you: ${gone2.join(", ")}`);
      if (v.top && videoTopShown) parts.push(`${v.top} top ${unit}${v.top === 1 ? "" : "s"} first`);
      if (v.fold) parts.push(`${v.fold} ${unit}${v.fold === 1 ? "" : "s"} showing fewer ${pod ? "episodes" : "videos"}`);
      if (parts.length) {
        el.innerHTML = `${lead} <button type="button" class="caption-link" id="feedReviewLink">${escapeHtml(parts.join(". "))}</button>`;
      } else {
        el.textContent = lead;
      }
      return;
    }
    const c = feedEditCounts();
    const inFull = feedEditsActiveInView();
    const inDef = c.defs.length > 0 && Array.from(activeSprayKeys).some(k => defaultMuteApplies(k) || feedApplies(k));
    const topShown = inFull && c.top > 0 && topSectionAvailable();
    if (!inFull || (c.hidden === 0 && c.fold === 0 && c.muted === 0 && !topShown)) {
      // The default mute is listed on the Your feed screen, not on the main page.
      // While it applies, don't claim "Nothing hidden."
      el.textContent = inDef ? "Sorted by time." : "Sorted by time. Nothing hidden.";
      return;
    }
    const parts = [];
    const gone = [];
    if (!inFull) { c.hidden = 0; c.fold = 0; c.muted = 0; }
    if (c.hidden) gone.push(`${c.hidden} source${c.hidden === 1 ? "" : "s"}`);
    if (c.muted) gone.push(`${c.muted} muted word${c.muted === 1 ? "" : "s"}`);
    if (gone.length) parts.push(`Hidden by you: ${gone.join(", ")}`);
    if (topShown) parts.push(`${c.top} top source${c.top === 1 ? "" : "s"} first`);
    if (c.fold) parts.push(`${c.fold} source${c.fold === 1 ? "" : "s"} showing fewer stories`);
    el.innerHTML = `Sorted by time. <button type="button" class="caption-link" id="feedReviewLink">${escapeHtml(parts.join(". "))}</button>`;
  }
  function feedEditList() {
    if (currentUser) {
      return (myFeed ? myFeed.list : []).map(m => ({
        outlet: m.outlet, mode: m.mode,
        src: m.custom_source_id ? { source_type: "custom", custom_source_id: m.custom_source_id, label: m.outlet } : { source_type: "admin_outlet", outlet: m.outlet, label: m.outlet },
      }));
    }
    return Object.entries(readHeldFeedEdits()).map(([outlet, mode]) => ({ outlet, mode, src: { source_type: "admin_outlet", outlet, label: outlet } }));
  }
  // ----- New voices (opt-in suggestions of outlets not in your feed yet) -----
  // Never mixed into the feed. Shown only when the reader asks (the Your feed
  // screen, or "Similar?" right after a Hide), each with a plain-language
  // reason, and nothing is added unless the reader taps Add. "Not now" is
  // remembered on the device so the same outlet isn't offered again.
  const VOICES_DISMISSED_KEY = "source_voices_dismissed";
  function dismissedVoices() {
    try { const v = JSON.parse(localStorage.getItem(VOICES_DISMISSED_KEY) || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function skipVoice(outlet) {
    const list = dismissedVoices();
    if (!list.includes(outlet)) { list.push(outlet); localStorage.setItem(VOICES_DISMISSED_KEY, JSON.stringify(list.slice(-200))); }
  }
  async function fetchNewVoices(near, limit) {
    const q = new URLSearchParams({ limit: String(limit || 5) });
    if (near) q.set("near", near);
    const gone = new Set(dismissedVoices());
    const list = await api("/api/new-voices?" + q.toString());
    return (Array.isArray(list) ? list : []).filter(v => !gone.has(v.outlet));
  }
  function voiceRowsHtml(list) {
    if (!list.length) return `<div class="card-meta">Nothing to suggest right now.</div>`;
    return list.map((v, i) => `
      <div class="voice-row">
        <div class="voice-main"><div class="voice-name">${escapeHtml(v.outlet)}</div><div class="voice-reason">${escapeHtml(v.reason || "")}</div></div>
        <div class="voice-actions">
          <button type="button" class="btn voice-add" data-i="${i}">Add to my feed</button>
          <button type="button" class="btn voice-skip" data-i="${i}">Not now</button>
        </div>
      </div>`).join("");
  }
  function wireVoiceRows(root, list, onChange) {
    root.querySelectorAll(".voice-add").forEach(b => b.addEventListener("click", async () => {
      const v = list[Number(b.dataset.i)];
      if (await addVoice(v.outlet)) onChange(v.outlet);
    }));
    root.querySelectorAll(".voice-skip").forEach(b => b.addEventListener("click", () => {
      const v = list[Number(b.dataset.i)];
      skipVoice(v.outlet);
      onChange(v.outlet);
    }));
  }
  async function addVoice(outlet) {
    if (!requireSignIn("Sign in to add this source to your feed.", () => addVoice(outlet))) return false;
    try {
      const hadFeed = !!myFeed;
      const sm = await api("/api/my/feed/source-mode", { method: "POST", body: JSON.stringify({ outlet, mode: "on" }) });
      setMyFeedFromSummary(sm);
      if (!hadFeed) await adoptMyFeed(sm.slug);
    } catch (e) { toast(e.message || "Couldn't add that. Try again."); return false; }
    afterFeedChange();
    toastAction(`Added ${outlet} to your feed.`, "Undo", () => removeVoice(outlet));
    return true;
  }
  async function removeVoice(outlet) {
    if (!myFeed) return;
    try {
      await api(`/api/my/mixes/${encodeURIComponent(myFeed.slug)}/toggle-source`, { method: "POST", body: JSON.stringify({ source_type: "admin_outlet", outlet }) });
      await loadMyFeed();
    } catch (e) { toast(e.message || "Couldn't undo that."); return; }
    afterFeedChange();
  }
  async function openVoicesSheet(near) {
    closeTuneSheet();
    const el = document.createElement("div");
    el.id = "tuneOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head"><span>Swap in something similar?</span><button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button></div>
        <p class="spray-picker-sub">Outlets that aren't in your feed yet. Nothing is added unless you tap Add.</p>
        <div id="voicesSheetList"><div class="card-meta">Looking...</div></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeTuneSheet(); });
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    let list = [];
    try { list = await fetchNewVoices(near, 3); } catch (e) { list = []; }
    const box = el.querySelector("#voicesSheetList");
    if (!box) return; // closed while loading
    const draw = () => {
      box.innerHTML = voiceRowsHtml(list);
      wireVoiceRows(box, list, (outlet) => { list = list.filter(x => x.outlet !== outlet); if (list.length === 0) closeTuneSheet(); else draw(); });
    };
    draw();
  }

  // ----- "Your feed" screen -----
  // Where a reader sees who fills their feed BEFORE they cut, what they've
  // changed, and how much quieter it got. All counts come from the stories
  // already loaded (the last 7 days of the wire) and are computed on the
  // device. They are counts of stories, never engagement numbers.
  let yourFeedState = null; // null | { returnTab, loading, error, items, showAll }

  function describeQuieter(f) {
    if (f < 0.05) return "about the same as before";
    if (f < 0.15) return "a little quieter";
    if (f < 0.29) return "about a quarter quieter";
    if (f < 0.42) return "about a third quieter";
    if (f < 0.58) return "about half as many stories";
    return "much quieter";
  }
  function computeFeedStats(items) {
    const cutoff = Date.now() - 7 * 86400000;
    const week = (items || []).filter(d => new Date(d.date || 0).getTime() >= cutoff)
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    const regs = muteRegexes();
    const bySource = new Map();
    const caught = new Map(regs.map(m => [m.w, []]));
    const firstOfDay = new Set();
    let hidden = 0, muted = 0, folded = 0;
    for (const d of week) {
      const outlet = (d.outlet || d.source || "").trim();
      if (!outlet) continue;
      const m = String(d.id).match(/^(?:mix-)?custom-(\d+)-/);
      const row = bySource.get(outlet) || { outlet, count: 0, csId: m ? Number(m[1]) : null };
      row.count++;
      bySource.set(outlet, row);
      const mode = feedModeFor(outlet);
      if (mode === "hidden") { hidden++; continue; }
      if (regs.length) {
        const hit = mutedWordsIn(d);
        if (hit.length) {
          muted++;
          hit.forEach(w => { const a = caught.get(w); if (a && a.length < 20) a.push(d); });
          continue;
        }
      }
      if (mode === "fold") {
        const k = outlet + "|" + new Date(d.date).toDateString();
        if (firstOfDay.has(k)) { folded++; continue; }
        firstOfDay.add(k);
      }
    }
    const total = week.length;
    return {
      total, hidden, muted, folded,
      shown: total - hidden - muted - folded,
      caught,
      sources: [...bySource.values()].map(r => ({ ...r, mode: feedModeFor(r.outlet) })).sort((a, b) => b.count - a.count),
    };
  }

  async function openYourFeedScreen() {
    closeTuneSheet();
    yourFeedState = { returnTab: activeTab === "sources" ? "read" : activeTab, loading: true, error: false, items: null, showAll: false };
    await ensureMyFeedLoaded();
    switchTab("sources");
    try { yourFeedState.items = await api("/api/dispatches"); }
    catch (e) { if (yourFeedState) yourFeedState.error = true; }
    if (!yourFeedState) return; // reader already left
    yourFeedState.loading = false;
    renderYourFeedScreen();
  }
  function closeYourFeedScreen() {
    const back = yourFeedState ? yourFeedState.returnTab : "read";
    yourFeedState = null;
    switchTab(back);
  }
  function refreshYourFeedScreen() {
    if (yourFeedState && !yourFeedState.loading && activeTab === "sources") renderYourFeedScreen();
  }

  function renderYourFeedScreen() {
    const main = document.getElementById("main");
    if (!yourFeedState || !main) return;
    const st = yourFeedState;
    const c = feedEditCounts();
    const tweaks = c.hidden + c.fold + c.muted + (c.top || 0);
    const started = currentUser && myFeed && myFeed.started
      ? "Started from Headlines on " + new Date(myFeed.started.replace(" ", "T") + "Z").toLocaleDateString(undefined, { month: "short", day: "numeric" }) + "."
      : (currentUser ? "" : "Saved on this device until you sign in.");
    let body = "";
    if (st.loading) {
      body = stateBlock({ title: "LOADING YOUR FEED", body: "Counting the last 7 days...", spin: true });
    } else if (st.error || !st.items) {
      body = `<div class="card"><div class="card-meta">Couldn't load your feed's numbers. Try again in a moment.</div></div>`;
    } else {
      const stats = computeFeedStats(st.items);
      const out = stats.hidden + stats.muted;
      const frac = stats.total ? (stats.hidden + stats.muted + stats.folded) / stats.total : 0;
      const max = stats.sources.length ? stats.sources[0].count : 1;
      const rows = (st.showAll ? stats.sources : stats.sources.slice(0, 12)).map((r, i) => {
        const src = r.csId ? { source_type: "custom", custom_source_id: r.csId, label: r.outlet } : { source_type: "admin_outlet", outlet: r.outlet, label: r.outlet };
        const tag = r.mode === "on" ? "" : `<em class="tune-mode-tag">${FEED_MODE_LABEL[r.mode]}</em>`;
        return `<div class="yf-row${r.mode === "hidden" ? " yf-off" : ""}">
          <div class="yf-row-top"><span class="yf-name">${escapeHtml(r.outlet)} ${tag}</span><span class="yf-count">${r.count} ${r.count === 1 ? "story" : "stories"}</span></div>
          <div class="yf-bar"><span style="width:${Math.max(3, Math.round((r.count / max) * 100))}%"></span></div>
          <button type="button" class="tune-btn src-menu-btn yf-tune" data-tune='${escapeHtml(JSON.stringify(src))}' aria-label="Options for ${escapeHtml(r.outlet)}" title="Options for ${escapeHtml(r.outlet)}">${DOTS_SVG}</button>
        </div>`;
      }).join("");
      const edits = feedEditList();
      const words = currentMutes();
      body = `
        <div class="card yf-summary">
          <div class="yf-headline">${tweaks === 0 ? "You haven't changed your feed yet." : (c.hidden + c.fold + c.muted === 0 ? `${c.top} top source${c.top === 1 ? "" : "s"}.` : `${tweaks} tweak${tweaks === 1 ? "" : "s"}, ${describeQuieter(frac)}.`)}</div>
          <div class="yf-lines">
            <div>Last 7 days: <strong>${stats.total}</strong> stories</div>
            <div>Showing right away: <strong>${stats.shown}</strong></div>
            ${stats.folded ? `<div>Folded under a row: <strong>${stats.folded}</strong></div>` : ""}
            ${out ? `<div>Left out by you: <strong>${out}</strong> (${stats.hidden} from hidden sources, ${stats.muted} from muted words)</div>` : ""}
          </div>
          <div class="yf-note">Sorted by time. Nothing else is hidden.</div>
        </div>
        <div class="section-label">WHO FILLS YOUR FEED</div>
        <div class="card yf-list">${rows || `<div class="card-meta">No stories in the last 7 days.</div>`}</div>
        ${stats.sources.length > 12 ? `<button type="button" class="btn" id="yfShowAll" style="width:100%; margin:8px 0 18px;">${st.showAll ? "Show fewer" : `Show all ${stats.sources.length} sources`}</button>` : ""}
        <div class="section-label">NEW VOICES</div>
        <div class="card" id="yfVoices">${st.voices
          ? voiceRowsHtml(st.voices)
          : `<div class="card-meta" style="margin-bottom:10px;">Outlets that aren't in your feed yet. Nothing is added unless you tap Add.</div><button type="button" class="btn" id="yfVoicesBtn" style="width:100%;">Show me some</button>`}</div>
        <div class="section-label">WHAT YOU'VE CHANGED</div>
        <div class="card">
          ${edits.length ? edits.map((it, i) => `<div class="spray-picker-row"><span>${escapeHtml(it.outlet)} <em class="tune-mode-tag">${FEED_MODE_LABEL[it.mode] || it.mode}</em></span><button type="button" class="btn yf-restore" data-i="${i}">Restore</button></div>`).join("") : `<div class="card-meta">No sources hidden or turned down.</div>`}
        </div>
        <div class="section-label">MUTED WORDS</div>
        <div class="card">
          ${words.map((w, i) => {
            const got = stats.caught.get(w) || [];
            const isDef = isDefaultMute(w) && activeDefaultMutes().includes(w);
            return `<div class="spray-picker-row tune-mute-row"><span>${escapeHtml(w)} <em class="tune-mode-tag">${isDef ? "default \u00b7 " : ""}caught ${got.length}</em></span><span class="tune-mute-actions"><button type="button" class="btn tune-peek" data-i="${i}">Peek</button><button type="button" class="btn tune-unmute" data-i="${i}">${isDef ? "Turn off" : "Remove"}</button></span></div>
            <div class="tune-peek-list" data-peek="${i}" hidden>${got.length ? got.map(d => `<a href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener"><strong>${escapeHtml(d.outlet || d.source || "")}</strong> ${escapeHtml(d.headline || d.title || "")}</a>`).join("") : `<span class="tune-opt-sub">Nothing caught in the last 7 days.</span>`}</div>`;
          }).join("")}
          ${defaultsOff().map(w => `<div class="spray-picker-row"><span>${escapeHtml(w)} <em class="tune-mode-tag">default, turned off</em></span><button type="button" class="btn yf-default-on" data-w="${escapeHtml(w)}">Turn back on</button></div>`).join("")}
          ${activeDefaultMutes().length ? `<div class="tune-opt-sub" style="margin-top:6px;">Words tagged default are muted for every reader at first. Turn one off and it stays off.</div>` : ""}
          <div class="spray-picker-newrow">
            <input type="text" id="yfMuteInput" placeholder="Mute a word or phrase" maxlength="40" autocomplete="off">
            <button class="btn" id="yfMuteBtn" type="button">Mute</button>
          </div>
          <div class="tune-opt-sub" style="margin-top:6px;">Whole words only, in headlines and excerpts, and only in your feed.</div>
        </div>
        <button type="button" class="btn" id="yfOpenFeeds" style="width:100%; margin-top:16px;">Feeds and RSS Packs \u2192</button>`;
    }
    main.innerHTML = `
      <div class="source-single-col-screen yf-screen">
        <button class="btn" id="yfBack" style="margin-bottom:14px;">\u2039 Back</button>
        <h2 class="manage-screen-title">Your feed</h2>
        <div class="manage-screen-stat" style="margin-bottom:14px;">Tap the three dots on any story, or press and hold one, to change how its source shows up. ${escapeHtml(started)}</div>
        ${body}
      </div>`;
    document.getElementById("yfBack").addEventListener("click", closeYourFeedScreen);
    const showAll = document.getElementById("yfShowAll");
    if (showAll) showAll.addEventListener("click", () => { st.showAll = !st.showAll; renderYourFeedScreen(); });
    const openFeeds = document.getElementById("yfOpenFeeds");
    if (openFeeds) openFeeds.addEventListener("click", () => { yourFeedState = null; switchTab("sources"); });
    if (st.loading || st.error || !st.items) return;
    const edits = feedEditList();
    const words = currentMutes();
    main.querySelectorAll(".yf-restore").forEach(b => b.addEventListener("click", () => {
      const it = edits[Number(b.dataset.i)];
      setFeedMode(it.src, it.outlet, "on");
    }));
    const vb = document.getElementById("yfVoicesBtn");
    if (vb) vb.addEventListener("click", async () => {
      vb.disabled = true; vb.textContent = "Looking...";
      try { st.voices = await fetchNewVoices(null, 5); } catch (e) { st.voices = []; }
      if (yourFeedState === st) renderYourFeedScreen();
    });
    if (st.voices) {
      wireVoiceRows(document.getElementById("yfVoices"), st.voices, (outlet) => {
        st.voices = st.voices.filter(x => x.outlet !== outlet);
        renderYourFeedScreen();
      });
    }
    const addFromScreen = async () => { const mi = document.getElementById("yfMuteInput"); await addMute(mi.value); };
    document.getElementById("yfMuteBtn").addEventListener("click", addFromScreen);
    document.getElementById("yfMuteInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addFromScreen(); } });
    main.querySelectorAll(".tune-peek").forEach(b => b.addEventListener("click", () => {
      const box = main.querySelector(`[data-peek="${b.dataset.i}"]`);
      box.hidden = !box.hidden;
      b.textContent = box.hidden ? "Peek" : "Close";
    }));
    main.querySelectorAll(".tune-unmute").forEach(b => b.addEventListener("click", () => removeMute(words[Number(b.dataset.i)])));
    main.querySelectorAll(".yf-default-on").forEach(b => b.addEventListener("click", () => setDefaultMute(b.dataset.w, true)));
  }

  // Edits made while signed out move into the account at sign-in.
  async function applyHeldFeedEdits() {
    const heldOff = readDefaultsOff();
    if (currentUser && heldOff.length) {
      writeDefaultsOff([]);
      try {
        for (const w of heldOff) {
          const r = await api("/api/my/mutes/default-off", { method: "POST", body: JSON.stringify({ word: w }) });
          defaultsOffServer = r.defaults_off || [];
        }
      } catch (e) { writeDefaultsOff(heldOff); }
    }
    const held = readHeldFeedEdits();
    const heldMutes = readHeldMutes();
    const edits = Object.entries(held).map(([outlet, mode]) => ({ outlet, mode }));
    if (!currentUser || (edits.length === 0 && heldMutes.length === 0)) return;
    localStorage.removeItem(FEED_EDITS_KEY); // clear first so a failure can't double-apply
    localStorage.removeItem(FEED_MUTES_KEY);
    try {
      const sm = await api("/api/my/feed/ensure", { method: "POST", body: JSON.stringify({ edits }) });
      setMyFeedFromSummary(sm);
      if (heldMutes.length) {
        const r = await api("/api/my/mutes", { method: "POST", body: JSON.stringify({ words: heldMutes }) });
        mutes = r.words || [];
      }
      await adoptMyFeed(sm.slug);
      toast("Your feed edits are saved to your account.");
      if (activeTab === "read") renderRead();
      refreshFeedCaption();
    } catch (e) {
      writeHeldFeedEdits(held);
      writeHeldMutes(heldMutes);
      toast("Couldn't save your feed edits yet. We'll try again next time.");
    }
  }

  document.addEventListener("click", (e) => {
    const t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    const tune = t.closest(".tune-btn");
    if (tune) {
      e.preventDefault(); e.stopPropagation();
      try { const ts = JSON.parse(tune.dataset.tune); if (ts && ts.video) openVideoTuneSheet(ts); else openTuneSheet(ts); } catch (err) { /* ignore malformed */ }
      return;
    }
    const fold = t.closest(".fold-toggle");
    if (fold) {
      const id = fold.dataset.foldHead;
      const open = fold.getAttribute("aria-expanded") !== "true";
      document.querySelectorAll(".fold-item").forEach(n => { if (n.dataset.foldOf === id) n.hidden = !open; });
      fold.setAttribute("aria-expanded", open ? "true" : "false");
      const act = fold.querySelector(".fold-toggle-act");
      if (act) act.textContent = open ? "Hide" : "Show";
      return;
    }
    if (t.closest("#oldestToggle")) { setOldestFirst(!oldestFirstActive()); return; }
    if (t.closest("#feedReviewLink")) { if (activeTab === "videos") openVideoReviewSheet(); else openYourFeedScreen(); return; }
    if (t.closest("#readFootnoteLink")) openYourFeedScreen();
  });

  // Press and hold (touch) or right-click (desktop) on any story opens its
  // Tune sheet directly, so cutting a source takes one gesture. Buttons and
  // links keep their normal behavior.
  let holdTimer = null, holdStart = null, holdFired = false, swallowClickUntil = 0;
  function tuneSrcForElement(el) {
    if (activeTab !== "read" || !el.closest) return null;
    const holder = el.closest(".mc-row, .feed-item, .feed-item-classic, .card");
    if (!holder) return null;
    const btn = holder.querySelector(".tune-btn[data-tune]");
    if (btn) { try { return JSON.parse(btn.dataset.tune); } catch (e) { return null; } }
    const id = holder.dataset && holder.dataset.id;
    if (id) {
      const d = lastShown.find(x => String(x.id) === id);
      if (d) return sprayableSource(d);
    }
    return null;
  }
  function holdCancel() { clearTimeout(holdTimer); holdTimer = null; }
  document.addEventListener("touchstart", (e) => {
    holdFired = false;
    if (!e.target.closest || e.target.closest("a, input, textarea, select")) return;
    // Action buttons keep their own press; the row's main tap target (itself a button in some views) is fair game.
    const pressed = e.target.closest("button");
    if (pressed && !pressed.matches(".mc-head, .feed-item, .feed-item-classic")) return;
    const src = tuneSrcForElement(e.target);
    if (!src) return;
    const t = e.touches && e.touches[0];
    holdStart = t ? { x: t.clientX, y: t.clientY } : null;
    holdCancel();
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (document.getElementById("tuneOverlay")) return;
      holdFired = true;
      try { if (navigator.vibrate) navigator.vibrate(10); } catch (err) { /* not supported */ }
      openTuneSheet(src);
    }, 500);
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!holdTimer || !holdStart) return;
    const t = e.touches && e.touches[0];
    if (t && (Math.abs(t.clientX - holdStart.x) > 10 || Math.abs(t.clientY - holdStart.y) > 10)) holdCancel();
  }, { passive: true });
  const holdEnd = () => { holdCancel(); if (holdFired) swallowClickUntil = Date.now() + 350; };
  document.addEventListener("touchend", holdEnd, { passive: true });
  document.addEventListener("touchcancel", holdEnd, { passive: true });
  // The tap that follows a long press must not expand the row or hit the sheet's backdrop.
  document.addEventListener("click", (e) => {
    if (Date.now() < swallowClickUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest || e.target.closest("a, input, textarea, select")) return;
    const src = tuneSrcForElement(e.target);
    if (!src) return;
    e.preventDefault();
    if (!document.getElementById("tuneOverlay")) openTuneSheet(src);
  });

  async function fetchItemsForSprayKey(key) {
    return tagFeedItems(key, await fetchItemsForSprayKeyRaw(key));
  }

  async function fetchItemsForSprayKeyRaw(key) {
    if (key === "__youtube") {
      const [videos, mine] = await Promise.all([
        api("/api/video-feed"),
        // The reader's own channels (signed in only). A failure here never hides the curated list.
        currentUser ? api("/api/my/video-feed").catch(() => []) : Promise.resolve([]),
      ]);
      const toItem = (v, id) => ({
        id,
        title: v.title,
        link: v.url,
        image_url: v.thumbnail,
        outlet: v.channel,
        channel_logo: v.channelThumbnail || "",
        date: v.published_at,
        excerpt: "",
        is_video: true,
        tip_url: v.tip_url || null,
        subscribe_url: v.subscribe_url || null,
        reader_added: !!v.reader_added,
        custom_source_id: v.custom_source_id || null,
      });
      const out = (Array.isArray(videos) ? videos : []).map((v, i) => toItem(v, `yt-${i}`));
      const seen = new Set(out.map(d => d.link));
      (Array.isArray(mine) ? mine : []).forEach((v, i) => { if (!seen.has(v.url)) out.push(toItem(v, `ytm-${i}`)); });
      return out;
    }
    if (key === "__podcasts") {
      // The house Progressive Podcasts Pack. Episodes are ordinary dispatches, marked so
      // their cards use the podcast tune sheet instead of the My Feed one.
      const [mix, mine] = await Promise.all([
        api(`/api/mixes/${encodeURIComponent(PODCAST_PACK_SLUG)}`),
        // The reader's own shows (signed in only). A failure here never hides the house list.
        currentUser ? api("/api/my/podcast-feed").catch(() => []) : Promise.resolve([]),
      ]);
      const out = (Array.isArray(mix.items) ? mix.items : []).map(d => Object.assign({}, d, { is_podcast: true }));
      const seen = new Set(out.map(d => d.link));
      (Array.isArray(mine) ? mine : []).forEach(d => { if (!seen.has(d.link)) out.push(d); });
      return out;
    }
    if (key === "__bluesky") {
      const posts = await fetchBlueskyPopularCached();
      return (Array.isArray(posts) ? posts : []).map((p, i) => ({
        id: `bsky-${i}`,
        title: p.text || "",
        link: p.link || p.blueskyUrl,
        image_url: null,
        outlet: p.outlet,
        date: p.createdAt ? new Date(p.createdAt).toISOString() : null,
        excerpt: "",
      }));
    }
    try {
      const mix = await api(`/api/mixes/${encodeURIComponent(key)}`);
      mixMetaCache.set(key, { name: mix.name, is_owner: !!mix.is_owner, is_official: !!mix.is_official, is_my_feed: !!mix.is_my_feed });
      return Array.isArray(mix.items) ? mix.items : [];
    } catch (err) {
      if (key === OFFICIAL_NEWS_SLUG) {
        // The flagship RSS Pack is just a live mirror of the default Wire —
        // if its own dedicated mix endpoint fails for any reason, fall
        // back to the exact same underlying data via /api/dispatches
        // rather than silently dropping "Headlines" out of a multi-select
        // merge with no visible sign anything went wrong.
        console.error("Headlines mix fetch failed, falling back to /api/dispatches:", err);
        const dispatches = await api("/api/dispatches");
        return Array.isArray(dispatches) ? dispatches : [];
      }
      throw err;
    }
  }

  // Resolves the items to show in Read based on the active toggle
  // selection(s). "all" is the full curated wire (today's default) and
  // is exclusive with everything else. Any other combination of keys —
  // one or more RSS Pack slugs and/or the built-in "__youtube" slot — is
  // fetched in parallel and merged: deduped by link (so the same story
  // showing up in two selected RSS Packs doesn't double), sorted newest
  // first. A key that fails (RSS Pack deleted/went private) is silently
  // dropped from the selection rather than breaking the whole view; if
  // every key fails, falls back to "all".
  async function fetchReadItems() {
    mutedCaught = new Map();
    if (activeSprayKeys.has("all")) { quickRemoveContext = null; return tagFeedItems("all", await api("/api/dispatches")); }
    const keys = Array.from(activeSprayKeys);
    const results = await Promise.allSettled(keys.map(fetchItemsForSprayKey));

    const survivingKeys = [];
    let combined = [];
    const failures = [];
    results.forEach((r, i) => {
      if (r.status === "fulfilled") {
        survivingKeys.push(keys[i]);
        combined = combined.concat(r.value);
      } else {
        failures.push(keys[i]);
        console.error(`RSS Pack toggle: "${keys[i]}" failed to load and was dropped from the merge:`, r.reason);
      }
    });
    if (failures.length > 0) {
      toast(failures.length === 1 ? "One selected source didn't load — showing the rest" : "Some selected sources didn't load — showing the rest");
    }

    if (survivingKeys.length === 0) {
      activeSprayKeys = new Set(["all"]);
      persistActiveSprayKeys();
      return api("/api/dispatches");
    }
    if (survivingKeys.length !== keys.length) {
      activeSprayKeys = new Set(survivingKeys);
      persistActiveSprayKeys();
    }

    // Exactly one real (non-built-in) RSS Pack in view, and the reader owns
    // it and it's not the auto-syncing official one (which has no stored
    // sources to toggle) -> quick-remove mode. Anything else (multiple
    // selected, a built-in slot, or an RSS Pack that isn't theirs) reverts
    // every card back to the normal "+ RSS Pack" add flow.
    quickRemoveContext = null;
    if (survivingKeys.length === 1) {
      const meta = mixMetaCache.get(survivingKeys[0]);
      if (meta && meta.is_owner && !meta.is_official && !meta.is_my_feed) {
        quickRemoveContext = { slug: survivingKeys[0], name: meta.name };
      }
    }

    const seen = new Map();
    const deduped = [];
    for (const d of combined) {
      const dedupeKey = d.link || d.id;
      if (seen.has(dedupeKey)) {
        // The same story also arrived through a Pack that doesn't carry the
        // reader's feed edits: it shows normally, never folded.
        if (!d._mf) seen.get(dedupeKey)._mf = false;
        continue;
      }
      seen.set(dedupeKey, d);
      deduped.push(d);
    }
    deduped.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    return deduped;
  }

  // ---------------------------------------------------------------
  // Live/new-dispatch tracking — purely client-side, no backend, never
  // sent anywhere, and never touches ordering (still strictly reverse-
  // chronological everywhere). Powers the live-strip banner ("N
  // dispatches since you last opened this") and the .new-dot marker on
  // individual headlines. lastSeenAt is read from localStorage exactly
  // ONCE per page load (before it gets overwritten), so switching Sprays
  // or tabs mid-session doesn't keep resetting what counts as "new" —
  // then it's advanced to "now" once the reader's actually seen the
  // current count. Missing/blocked storage (private browsing, etc.)
  // just means the strip stays hidden — same fail-soft posture as
  // every other localStorage read in this file.
  const LIVE_LAST_SEEN_KEY = "sourceLastSeenAt";
  let lastSeenAt = null; // ms epoch; null = never computed yet OR first-ever visit
  let lastSeenRead = false;

  function dispatchIsNew(d) {
    if (lastSeenAt == null) return false;
    const t = new Date(d.date || 0).getTime();
    return Number.isFinite(t) && t > lastSeenAt;
  }

  // ---------------------------------------------------------------
  // Sort by relevance — a reader-chosen view, NEVER the default. It lives
  // on the live strip ("70 new dispatches    Sort by relevance [switch]"),
  // is session-only (every launch starts newest-first), and only applies
  // in the Classic list (mobile and desktop). The rule is one sentence and
  // is printed in the caption while it is on: stories covered by more of
  // the reader's own sources come first; inside a story, newest first;
  // everything else stays in time order underneath. Runs on the device on
  // the list already loaded (after mutes and hidden sources were applied),
  // so it costs no server reads and stores nothing. Bluesky and YouTube
  // items never count toward "biggest".
  // ---------------------------------------------------------------
  let relevanceOn = false;
  // Top 5: reader-chosen, off by default, remembered on this device only.
  // Top Stories: OPT-IN (Dec 2026). Off until the reader taps the "Top Stories" pill;
  // then 3 topics, reader sets 0-10, remembered on this device only. Packs are the
  // product, so nothing regroups the list unless the reader asks.
  let topN = 3;
  try {
    // Top Stories is on by default (Dec 2026): it is the product. The reader can turn it
    // off from the caption line and that choice is remembered on this device only.
    const v = localStorage.getItem("source_topstories_n");
    const parsed = (v !== null && v !== "") ? Math.max(0, Math.min(10, parseInt(v, 10) || 0)) : null;
    if (!localStorage.getItem("source_topstories_default_v3")) {
      localStorage.setItem("source_topstories_default_v3", "1");
      // One-time: readers the short-lived opt-in change switched off (they were shown the
      // "now a pill" note) get it back; anyone who chose off themselves stays off.
      if (parsed === 0 && localStorage.getItem("source_topstories_optin_note")) {
        topN = 3;
        localStorage.setItem("source_topstories_n", "3");
      } else if (parsed !== null) topN = parsed;
    } else if (parsed !== null) topN = parsed;
  } catch (_) {}
  // The shared list layer: every Read view that draws one flat list (Classic,
  // plus Headlines Only, Expanded and Scroll on a phone or Scroll on desktop)
  // builds it from readEntries(), so Top sources, relevance groups and fold
  // rows behave the same everywhere. Desktop two-pane Headlines/Expanded and
  // Columns use their own renderers and are not covered yet.
  function listLayerAvailable() {
    if (activeTab !== "read") return false;
    const m = getReadDisplay();
    if (m === "classic") return true;
    if (m === "columns") return false;
    return getLayoutMode() !== "desktop" || m === "scroll";
  }
  function relevanceAvailable() { return listLayerAvailable() && !oldestFirstActive(); }
  function relevanceActive() { return relevanceOn && relevanceAvailable(); }

  /* RELEVANCE-BEGIN */
  const REL_STOP = new Set(("a an and are as at be been but by for from has have had he her his how if in into is it its more new not of on or our out over " +
    "says say said she that the their them they this to up us was we were what when who why will with you your after about amid against can could would " +
    "should may might than then there these those just also now one two get gets got make makes first last year years day days week report reports " +
    "according could here still very much many most some any all off down back says-it " +
    "tells tell told claims claim asks ask wants want calls call urges urge pushes push gets keeps keep").split(" "));
  // Words so common on this wire that sharing them says nothing about whether
  // two stories are the same story. They may help a link, but never make one
  // alone: a pair of stories needs at least one shared term outside this set.
  // Keys are in the normalized (lowercase, plural-stripped) form relTerms makes.
  const REL_GENERIC = new Set(("trump doj justice department republican democrat democratic gop congress senate house " +
    "court judge ruling federal president white administration government state law bill lawsuit election vote voter ballot " +
    "campaign party political politics american america national russia russian ukraine ukrainian israel israeli gaza iran china chinese").split(" "));
  function relTerms(text) {
    const out = new Map(); // key -> display form
    const raw = String(text || "").replace(/['\u2019]s\b/g, "").match(/[A-Za-z0-9][A-Za-z0-9-]*/g) || [];
    for (const w of raw) {
      let k = w.toLowerCase();
      if (k.length < 3 || REL_STOP.has(k) || /^\d+$/.test(k)) continue;
      if (k.length > 4 && k.endsWith("s") && !k.endsWith("ss")) k = k.slice(0, -1);
      if (!out.has(k)) out.set(k, w);
    }
    return out;
  }
  // items: newest-first. Returns { clusters: [{label, outlets, items}], inCluster: Set }.
  // Conservative on purpose: a story joins a group only when it shares at
  // least two uncommon words with at least half of that group's stories.
  function relCluster(items) {
    const n = items.length;
    const out = { clusters: [], inCluster: new Set() };
    if (n < 6) return out;
    const terms = items.map(d => relTerms(d.title || d.headline || ""));
    const df = new Map();
    terms.forEach(m => m.forEach((_, k) => df.set(k, (df.get(k) || 0) + 1)));
    const maxDf = Math.max(6, Math.floor(n * 0.4));
    const idf = k => Math.log(n / df.get(k));
    const info = terms.map(m => { const s = new Set(); m.forEach((_, k) => { const c = df.get(k); if (c >= 2 && c <= maxDf) s.add(k); }); return s; });
    const MIN_SCORE = 3.0;
    function linked(i, j) {
      let shared = 0, score = 0;
      let specific = 0;
      for (const k of info[i]) if (info[j].has(k)) { shared++; score += idf(k); if (!REL_GENERIC.has(k)) specific++; }
      return shared >= 2 && specific >= 1 && score >= MIN_SCORE;
    }
    const groups = [];
    for (let i = 0; i < n; i++) {
      let best = null, bestHits = 0;
      for (const g of groups) {
        let hits = 0;
        for (const j of g) if (linked(i, j)) hits++;
        if (hits >= Math.max(1, Math.ceil(g.length / 2)) && hits > bestHits) { best = g; bestHits = hits; }
      }
      if (best) best.push(i); else groups.push([i]);
    }
    const outletOf = d => (d.outlet || d.source || "").trim();
    for (const g of groups) {
      if (g.length < 2) continue;
      const outlets = [];
      g.forEach(i => { const o = outletOf(items[i]); if (o && !outlets.includes(o)) outlets.push(o); });
      if (outlets.length < 2) continue;
      const count = new Map();
      g.forEach(i => info[i].forEach(k => count.set(k, (count.get(k) || 0) + 1)));
      const need = Math.max(2, Math.ceil(g.length / 2));
      const words = Array.from(count.entries()).filter(([k, c]) => c >= need && !REL_GENERIC.has(k))
        .sort((a, b) => b[1] - a[1] || idf(b[0]) - idf(a[0])).slice(0, 3)
        .map(([k]) => { for (const i of g) if (terms[i].has(k)) return terms[i].get(k); return k; });
      if (!words.length) continue; // nothing specific in common: leave these in "Everything else"
      out.clusters.push({ label: words.join(" · "), outlets, items: g.map(i => items[i]) });
      g.forEach(i => out.inCluster.add(items[i]));
    }
    out.clusters.sort((a, b) => b.outlets.length - a.outlets.length ||
      new Date(b.items[0].date || 0) - new Date(a.items[0].date || 0));
    return out;
  }
  /* RELEVANCE-END */

  function relIsClusterable(d) {
    return !(d.is_video || /^(bsky|yt)-/.test(String(d.id)));
  }
  // Entries for the Classic renderers: group headers + rows. Same entry shape
  // as foldEntriesFor, plus { role: "group" } header rows.
  function relPoolFor(shown) {
    let pool = shown.filter(d => relIsClusterable(d) && dispatchIsNew(d));
    if (pool.length < 12) {
      const cutoff = Date.now() - 24 * 3600 * 1000;
      pool = shown.filter(d => relIsClusterable(d) && new Date(d.date || 0).getTime() >= cutoff);
    }
    return pool.slice(0, 400);
  }
  function relevanceEntries(shown) {
    const pool = relPoolFor(shown);
    const res = relCluster(pool);
    const entries = [];
    res.clusters.forEach(c => {
      entries.push({ role: "group", label: c.label, outlets: c.outlets });
      c.items.slice().sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).forEach(d => entries.push({ d, role: "normal" }));
    });
    entries.push({ role: "group", plain: true, label: res.clusters.length ? "Everything else, newest first" : "Nothing is covered by two or more of your sources right now. Newest first." });
    shown.forEach(d => { if (!res.inCluster.has(d)) entries.push({ d, role: "normal" }); });
    return entries;
  }
  // ----- Top sources: a reader-chosen section above the Classic list. -----
  // Items from sources the reader marked Top, from the last 24 hours, newest
  // first, in their own labeled section (max 15 rows). Everything else keeps
  // its normal order underneath. Nothing is scored; the rule is printed in the
  // section header and the caption.
  const TOP_WINDOW_MS = 24 * 3600 * 1000;
  const TOP_SECTION_MAX = 15;
  function topSectionAvailable() { return listLayerAvailable(); }
  function topSplit(shown) {
    if (!topSectionAvailable()) return { top: [], rest: shown };
    const cutoff = Date.now() - TOP_WINDOW_MS;
    const top = [];
    const rest = [];
    for (const d of shown) {
      const outlet = (d.outlet || d.source || "").trim();
      const isTop = d._mf && outlet && top.length < TOP_SECTION_MAX && feedModeFor(outlet) === "top" &&
        new Date(d.date || 0).getTime() >= cutoff;
      (isTop ? top : rest).push(d);
    }
    return { top, rest };
  }
  // ----- Top 5: the five groups covered by the most of the reader's own sources -----
  // Same clustering and printed rule as Sort by relevance. One story per group
  // (the newest), the group's outlets named, no counts. Groups are already ordered
  // by how many different outlets cover them, then by newest story.
  const TOP5_MAX = 5;
  function top5Active() { return topN > 0 && relevanceAvailable(); }
  let topClusters = new Map(); // lead story id -> its group (items newest first), for Full coverage
  const TS_STYLE_KEY = "source_ts_style", TS_SIZE_KEY = "source_ts_size";
  function topStyle() { try { return localStorage.getItem(TS_STYLE_KEY) === "compact" ? "compact" : "picture"; } catch (_) { return "picture"; } }
  function topSize() { try { return localStorage.getItem(TS_SIZE_KEY) === "5" ? 5 : 3; } catch (_) { return 3; } }
  let topPage = 0;            // 0 = stories 1 to 3, 1 = 4 to 6 ...
  let topWatch = null;        // set by Refresh: remember the top three so we can say if nothing new came in
  let topNothingNew = false;
  let currentTopKey = "";
  const TOP_STORIES_CAP = 12;
  let readLoadedAt = Date.now();
  function updatedAgo() {
    const m = Math.floor((Date.now() - readLoadedAt) / 60000);
    if (m < 1) return "just now";
    if (m < 60) return `${m}m ago`;
    return `${Math.floor(m / 60)}h ago`;
  }
  let coverageView = null;     // {sid, ids, headline, scrollY} while the Full coverage screen is open
  function topPoolFor(shown, hours) {
    const cutoff = Date.now() - hours * 3600 * 1000;
    return shown.filter(d => relIsClusterable(d) && new Date(d.date || 0).getTime() >= cutoff).slice(0, 400);
  }
  function lensName() {
    const keys = Array.from(activeSprayKeys);
    if (keys.length !== 1 || keys[0] === "all") return "";
    const k = keys[0];
    if (k === "__bluesky") return "Best of Bluesky";
    if (myFeed && myFeed.slug === k) {
      let when = "";
      try { const dt = new Date(myFeed.started); if (myFeed.started && !isNaN(dt)) when = ", made " + dt.toLocaleDateString([], { month: "short", day: "numeric" }); } catch (_) {}
      return "My Feed (your copy of Headlines" + when + ")";
    }
    const meta = mixMetaCache.get(k);
    return sprayDisplayName(k, (meta && meta.name) || (k === OFFICIAL_NEWS_SLUG ? "Headlines" : k));
  }
  function lensSources(shown) {
    const m = new Map();
    shown.forEach(d => {
      const o = (d.outlet || d.source || "").trim();
      if (!o || /^bsky-|^yt-/.test(String(d.id))) return;
      const t = new Date(d.date || 0).getTime();
      if (!m.has(o) || t > m.get(o)) m.set(o, t);
    });
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]);
  }
  function top5Entries(shown) {
    // Ranked list of stories two or more sources cover, shown three at a time (cap 12).
    // Freshest window that yields three groups: last 6 hours, then 12, 24, 48.
    let res = { clusters: [] };
    for (const hours of [6, 12, 24, 48]) {
      const r = relCluster(topPoolFor(shown, hours));
      if (r.clusters.length > res.clusters.length) res = r;
      if (r.clusters.length >= topSize()) break;
    }
    // Later pages can reach further back: add 48-hour groups that share nothing with the first list.
    let ranked = res.clusters.slice();
    if (ranked.length < TOP_STORIES_CAP) {
      const used = new Set();
      ranked.forEach(c => c.items.forEach(o => used.add(String(o.id))));
      relCluster(topPoolFor(shown, 48)).clusters.forEach(c => {
        if (ranked.length < TOP_STORIES_CAP && !c.items.some(o => used.has(String(o.id)))) { ranked.push(c); c.items.forEach(o => used.add(String(o.id))); }
      });
    }
    ranked = ranked.slice(0, TOP_STORIES_CAP);
    const total = ranked.length;
    const size = topSize();
    // If fewer topics qualify than the reader asked to see, fill the gap with the newest stories
    // that are not already shown (one per source), and say so on screen.
    const fillers = [];
    if (total >= 1 && total < size) {
      const usedIds = new Set();
      ranked.forEach(c => c.items.forEach(o => usedIds.add(String(o.id))));
      const seenOutlets = new Set();
      topPoolFor(shown, 48).slice().sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).forEach(o => {
        if (fillers.length >= size - total) return;
        const ok = String(o.outlet || o.source || "").trim().toLowerCase();
        if (!ok || usedIds.has(String(o.id)) || seenOutlets.has(ok)) return;
        seenOutlets.add(ok);
        fillers.push(o);
      });
    }
    const pages = Math.max(1, Math.ceil(total / size));
    if (topPage >= pages) topPage = pages - 1;
    if (topPage < 0) topPage = 0;
    const key = ranked.slice(0, size).map(c => String(c.items.slice().sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))[0].id)).join("|");
    if (topWatch) { topNothingNew = key === topWatch.before; topWatch = null; }
    currentTopKey = key;
    const reps = new Set();
    const body = [];
    topClusters = new Map();
    const srcCount = lensSources(shown).length;
    const from = topPage * size;
    const picked = ranked.slice(from, from + size);
    const paged = total > size;
    picked.forEach((c, i) => {
      const sorted = c.items.slice().sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
      const lead = sorted[0];
      sorted.forEach(o => reps.add(o)); // each story appears once; the rest sit behind Full coverage
      const outlets = (c.outlets || []).filter(Boolean);
      topClusters.set(String(lead.id), { items: sorted, headline: lead.title || lead.headline || "" });
      body.push({ d: lead, role: "normal", top: true, ci: i, num: from + i + 1, lead: topPage === 0 && i === 0 && topStyle() === "picture", pic: topStyle() === "picture",
        last: !paged && i === picked.length - 1 && !fillers.length,
        others: Math.max(0, outlets.length - 1),
        cov: { n: outlets.length, of: Math.max(srcCount, outlets.length) } });
    });
    fillers.forEach((o, j) => {
      reps.add(o);
      body.push({ d: o, role: "normal", top: true, filler: true, ci: picked.length + j, num: total + j + 1, lead: false, pic: topStyle() === "picture",
        last: j === fillers.length - 1, others: 0, cov: { n: 1, of: Math.max(srcCount, 1) } });
    });
    const head = { fillCount: fillers.length, coveredCount: total, newCount: shown.filter(dispatchIsNew).length, srcCount, lens: lensName(), page: topPage, from: from + 1, to: from + picked.length + fillers.length,
      nothingNew: topNothingNew && topPage === 0, hasMore: total > size, size };
    if (!body.length) return { entries: [{ role: "group", stepper: true, head, none: true }], reps };
    const entries = [{ role: "group", stepper: true, head }].concat(body);
    if (paged) entries.push({ role: "group", tsFoot: { page: topPage, from: from + 1, to: from + picked.length, total, hasNext: from + size < total, size } });
    return { entries, reps };
  }
  function topHeadHtml(e) {
    const h = e.head || { newCount: 0, srcCount: 0, lens: "" };
    const newBtn = h.newCount > 0 ? `<button type="button" class="top-new" id="topNewJump"><span class="top-new-dot" aria-hidden="true"></span>${h.newCount} new</button>` : "";
    const who = `${h.lens ? "its" : "your"} ${h.srcCount} source${h.srcCount === 1 ? "" : "s"} with stories`;
    const count = `<button type="button" class="caption-link" id="srcCountBtn">${who}</button>`;
    const social = h.lens === "Best of Bluesky";
    const rule = social ? `Best of Bluesky \u00b7 posts are never ranked \u00b7 <button type="button" class="caption-link" data-topdelta="-10">Turn off</button>` : `${h.lens ? escapeHtml(h.lens) + " \u00b7 most" : "Most"} covered by ${count}${h.page > 0 ? ` \u00b7 ${h.from} to ${h.to}` : ""} \u00b7 <button type="button" class="caption-link" data-topdelta="-10">Turn off</button>`;
    const note = h.nothingNew ? `<div class="ts-note">Checked ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} \u00b7 nothing new in Top Stories${h.hasMore ? ` \u00b7 <button type="button" class="caption-link" id="tsShowNext">Show the next ${h.size} \u203a</button>` : ""}</div>` : "";
    const fillNote = h.fillCount > 0 ? `<div class="ts-note">${h.coveredCount} stor${h.coveredCount === 1 ? "y is" : "ies are"} covered by more than one source. The rest are the newest.</div>` : "";
    const none = e.none ? `<div class="ts-none">${social ? "Top Stories does not rank Bluesky posts. Newest first below." : "No story is covered by two of these sources yet. Newest first below."}</div>` : "";
    return `<div class="rel-group plain top-head ts-head"><div class="ts-band"><span class="ts-band-title">TOP STORIES</span>${newBtn}</div><div class="ts-rule">${rule}</div>${note}${fillNote}${none}</div>`;
  }
  function coverageHeadHtml(c) {
    const back = `<button type="button" class="cov-back" id="covBack">\u2039 Top Stories</button>`;
    if (c.empty) {
      return `<div class="rel-group plain cov-head">${back}<h2 class="cov-title">${escapeHtml(c.headline)}</h2><div class="cov-sub">None of ${escapeHtml(c.lens || "these")}${c.lens ? "\u2019s" : ""} ${c.srcCount} sources covered this yet \u00b7 <button type="button" class="caption-link" id="covShowAll">Show All</button></div></div>`;
    }
    return `<div class="rel-group plain cov-head">${back}<h2 class="cov-title">${escapeHtml(c.headline)}</h2><div class="cov-sub">${c.n} source${c.n === 1 ? "" : "s"} \u00b7 every source on this story, newest first</div></div>`;
  }
  function coverageEntries(shown) {
    const ids = coverageView.ids;
    const items = shown.filter(d => ids.has(String(d.id))).sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    const outlets = new Set(items.map(d => (d.outlet || d.source || "").trim()).filter(Boolean));
    return [{ role: "group", coverage: { headline: coverageView.headline, n: outlets.size, empty: !items.length, lens: lensName(), srcCount: lensSources(shown).length } }]
      .concat(items.map(d => ({ d, role: "normal" })));
  }
  function packsIncludedLine() {
    try {
      const names = (sprayBarData && Array.isArray(sprayBarData.sprays) ? sprayBarData.sprays : []).map(x => x && x.name).filter(Boolean).slice(0, 8);
      void names;
      return " All is the shared news sources plus any you added yourself. Edits you make in My Feed apply only there. Sports, movies, podcasts and public media show only under their own pills.";
    } catch (_) { return ""; }
  }
  function openSourcesSheet() {
    const rows = lensSources(lastAllShown || []);
    const lens = lensName();
    const el = openOpmlSheet(`
      <div class="spray-picker-head"><span><strong>${escapeHtml(lens || "Your sources")}</strong></span><button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button></div>
      <p class="spray-picker-sub">${rows.length} source${rows.length === 1 ? "" : "s"} with stories loaded here, latest post first. Updated ${updatedAgo()}.${lens ? "" : packsIncludedLine()}</p>
      <ul class="src-list">${rows.map(([o, t]) => `<li><span>${escapeHtml(o)}</span><span class="src-time">${t ? relTime(new Date(t).toISOString()) : ""}</span></li>`).join("")}</ul>`);
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    el.addEventListener("click", (ev) => { if (ev.target === el) closeTuneSheet(); });
  }
  function openFullCoverage(sid) {
    const c = topClusters.get(String(sid));
    if (!c || !c.items.length) return;
    coverageView = { sid: String(sid), ids: new Set(c.items.map(x => String(x.id))), headline: c.headline, scrollY: window.scrollY || 0 };
    markTipDone("cov");
    renderReadBody(lastAllShown, lastTrending);
    window.scrollTo(0, 0);
  }
  function closeFullCoverage() {
    const y = coverageView ? coverageView.scrollY : 0;
    coverageView = null;
    renderReadBody(lastAllShown, lastTrending);
    window.scrollTo(0, y);
  }
  function jumpToFirstNew() {
    const dots = Array.from(document.querySelectorAll("#main .new-dot"));
    const target = dots.find(x => !x.closest(".mc-top")) || dots[0];
    if (!target) { toast("Nothing new since you last opened."); return; }
    target.scrollIntoView({ block: "center", behavior: "smooth" });
  }
  document.addEventListener("click", (ev) => {
    const t = ev.target.closest && ev.target.closest("#srcCountBtn, #topNewJump, .mc-fullcov, #covBack, #covShowAll, #tsNext, #tsShowNext, #tsPrev");
    if (!t) return;
    ev.stopPropagation();
    if (t.id === "srcCountBtn") openSourcesSheet();
    else if (t.id === "topNewJump") jumpToFirstNew();
    else if (t.id === "covBack") closeFullCoverage();
    else if (t.id === "covShowAll") toggleActiveSpray("all");
    else if (t.id === "tsNext" || t.id === "tsShowNext") { topPage += 1; topNothingNew = false; renderReadBody(lastAllShown, lastTrending); }
    else if (t.id === "tsPrev") { topPage = Math.max(0, topPage - 1); renderReadBody(lastAllShown, lastTrending); }
    else openFullCoverage(t.dataset.sid);
  });
  // Stories-row filter: tapping a Top source tile shows only that source in the
  // main list (session only, printed in the row, one tap to clear).
  let storyFilter = null; // { outlet, keys }
  let storyTilesScroll = 0;
  let lastAllShown = [];
  let lastTrending = new Map();
  function readEntries(shown, foldOn) {
    if (coverageView) return coverageEntries(shown);
    if (storyFilter) return shown.map(d => ({ d, role: "normal" }));
    if (!top5Active()) return readEntriesBase(shown, foldOn);
    const t5 = top5Entries(shown);
    const base = readEntriesBase(shown.filter(d => !t5.reps.has(d)), foldOn);
    const sep = base.length && base[0].role === "group" ? [] : [{ role: "group", divider: true }];
    return t5.entries.concat(sep, base);
  }
  function readEntriesBase(shown, foldOn) {
    // Oldest first is plain on purpose: no top section, folds or relevance groups.
    if (oldestFirstActive()) return shown.slice().reverse().map(d => ({ d, role: "normal" }));
    if (foldOn === undefined) foldOn = true;
    const { top, rest } = topSplit(shown);
    const base = (list) => relevanceActive() ? relevanceEntries(list) : foldEntriesFor(list, foldOn);
    if (!top.length) return base(shown);
    const names = [];
    top.forEach(d => { const o = (d.outlet || d.source || "").trim(); if (o && !names.includes(o)) names.push(o); });
    const entries = [{ role: "group", label: "Your top sources \u00b7 last 24 hours", outlets: names }];
    top.forEach(d => entries.push({ d, role: "normal" }));
    if (!relevanceActive()) entries.push({ role: "group", plain: true, label: "Everything else, newest first" });
    return entries.concat(base(rest));
  }
  // The default mute is disclosed here, at the bottom of the list, instead of
  // in the caption. It links to the Your feed screen, where it can be turned off.
  // End of the Read list: a plain statement of where the list stops, so the
  // reader knows they have seen everything the app holds. No button, no count
  // of "unread", nothing to clear.
  let readEndInfo = null;
  function readEndHtml() {
    if (activeTab !== "read" || !readEndInfo || !readEndInfo.n || oldestFirstActive()) return "";
    const days = readEndInfo.oldest ? (Date.now() - readEndInfo.oldest) / 86400000 : 0;
    const span = days < 1 ? "the last day" : `the last ${Math.max(1, Math.round(days))} day${Math.round(days) === 1 ? "" : "s"}`;
    return `<div class="read-end"><div class="read-end-title">You're caught up.</div><div class="read-end-sub">That's everything from your sources in ${span}. New stories land at the top.</div></div>`;
  }
  function readFootnoteHtml() {
    return readEndHtml() + readFootnoteBaseHtml();
  }
  function readFootnoteBaseHtml() {
    if (activeTab !== "read" && activeTab !== "videos") return "";
    const c = feedEditCounts();
    const onVideos = activeTab === "videos";
    const inDef = c.defs.length > 0 && (onVideos || Array.from(activeSprayKeys).some(k => defaultMuteApplies(k) || feedApplies(k)));
    if (!inDef) return "";
    return `<div class="read-footnote">* ${c.defs.map(capWord).join(", ")} is muted by default${onVideos ? (onPodcasts() ? " in episode titles" : " in video titles") : ""}. <button type="button" class="caption-link" id="readFootnoteLink">See or turn off</button></div>`;
  }
  function relGroupHtml(e) {
    if (e.coverage) return coverageHeadHtml(e.coverage);
    if (e.tsFoot) {
      const f = e.tsFoot;
      const back = f.page > 0 ? `<button type="button" class="caption-link" id="tsPrev">\u2039 Back to ${(f.page - 1) * f.size + 1} to ${f.page * f.size}</button>` : "";
      const next = f.hasNext ? `<button type="button" class="caption-link" id="tsNext">Next ${f.size} \u203a</button>` : "";
      const end = !f.hasNext && f.page > 0 ? `<div class="ts-foot-end">That\u2019s every story covered by more than one of your sources.</div>` : "";
      return `<div class="rel-group plain ts-foot"><div class="ts-foot-row">${back}<span class="ts-foot-count">${f.from} to ${f.to} of ${f.total} stories</span>${next}</div>${end}</div>`;
    }
    if (e.divider) return `<div class="ts-divider">EVERYTHING ELSE \u00b7 ${oldestChosen() ? "OLDEST" : "NEWEST"} FIRST</div>`;
    if (e.stepper) return topHeadHtml(e);
    if (e.moreTopics) return `<div class="rel-group plain top-more">${e.canMore ? `<button type="button" class="caption-link top-more-btn" data-topdelta="3">Show more topics</button>` : ""}${topN > 3 ? `${e.canMore ? " \u00b7 " : ""}<button type="button" class="caption-link top-more-btn" data-topdelta="-3">Show fewer</button>` : ""}</div>`;
    if (e.plain) return `<div class="rel-group plain"><div class="rel-group-label">${escapeHtml(e.label)}</div></div>`;
    const names = e.outlets.slice(0, 5).map(escapeHtml).join(", ") + (e.outlets.length > 5 ? " and others" : "");
    return `<div class="rel-group"><div class="rel-group-label">${escapeHtml(e.label)}</div><div class="rel-group-outlets">${names}</div></div>`;
  }
  function setTopN(n) {
    topN = Math.max(0, Math.min(10, n | 0));
    try { localStorage.setItem("source_topstories_n", String(topN)); } catch (_) {}
    refreshFeedCaption();
    if (activeTab !== "read" || !Array.isArray(lastShown) || !lastShown.length) return;
    getTrendingLinks().then(t => { if (activeTab === "read") renderReadBody(lastShown, t); });
  }
  function setRelevance(on) {
    relevanceOn = !!on;
    const sw = document.getElementById("relSwitch");
    if (sw) sw.setAttribute("aria-checked", relevanceOn ? "true" : "false");
    refreshFeedCaption();
    if (activeTab !== "read" || !Array.isArray(lastShown) || !lastShown.length) return;
    getTrendingLinks().then(t => { if (activeTab === "read") renderReadBody(lastShown, t); });
  }

  function updateLiveStrip(items) {
    const el = document.getElementById("liveStrip");
    const textEl = document.getElementById("liveStripText");
    if (!el || !textEl) return;
    if (!lastSeenRead) {
      const raw = localStorage.getItem(LIVE_LAST_SEEN_KEY);
      lastSeenAt = raw ? Number(raw) : null;
      lastSeenRead = true;
    }
    const stp = document.getElementById("topStepper");
    if (stp) {
      stp.hidden = !relevanceAvailable();
      if (!stp.dataset.wired) {
        stp.dataset.wired = "1";
        document.getElementById("topMinus").addEventListener("click", () => setTopN(topN - 1));
        document.getElementById("topPlus").addEventListener("click", () => setTopN(topN + 1));
      }
      const out = document.getElementById("topNum"); if (out) out.textContent = String(topN);
    }
    const tog = document.getElementById("relToggle");
    const canRel = relevanceAvailable();
    if (tog) {
      tog.hidden = !canRel;
      if (!tog.dataset.wired) {
        tog.dataset.wired = "1";
        tog.addEventListener("click", () => setRelevance(!relevanceOn));
      }
      const sw = document.getElementById("relSwitch");
      if (sw) sw.setAttribute("aria-checked", relevanceActive() ? "true" : "false");
    }
    if (lastSeenAt == null && !canRel) {
      el.hidden = true;
    } else {
      const newCount = items.filter(dispatchIsNew).length;
      el.hidden = false;
      textEl.textContent = lastSeenAt == null ? "Latest dispatches"
        : newCount > 0 ? `${newCount} new since you last opened`
        : "You're caught up";
    }
    localStorage.setItem(LIVE_LAST_SEEN_KEY, String(Date.now()));
  }

  // First load of a session: the blinking eye on a white screen instead of a
  // spinner or any message. It only appears if loading takes more than a
  // quarter second (fast loads never see it), and once shown it stays at least
  // 700ms so it can't flash.
  let firstReadLoadDone = false;
  function sourceSplashHtml() {
    return `<div class="source-single-col-screen source-splash" role="status" aria-label="Loading">
      ${lensLoaderSvg(112)}
    </div>`;
  }

  async function renderRead() {
    const main = document.getElementById("main");
    topPage = 0; topNothingNew = false;
    renderSprayToggle();
    if (getReadDisplay() === "columns") {
      renderReadColumns();
      return;
    }
    const firstLoad = !firstReadLoadDone;
    let splashTimer = null, splashShownAt = 0;
    if (firstLoad) {
      main.innerHTML = "";
      splashTimer = setTimeout(() => {
        splashShownAt = Date.now();
        main.innerHTML = sourceSplashHtml();
      }, 250);
    } else {
      main.innerHTML = stateBlock({ spin: true });
    }
    const endSplash = async () => {
      clearTimeout(splashTimer);
      if (splashShownAt) {
        const left = 700 - (Date.now() - splashShownAt);
        if (left > 0) await new Promise(r => setTimeout(r, left));
      }
      firstReadLoadDone = true;
    };
    try {
      let items;
      try {
        await ensureMyFeedLoaded();
        refreshFeedCaption();
        items = await fetchReadItems();
        readLoadedAt = Date.now();
      } finally {
        await endSplash();
      }
      if (!Array.isArray(items) || items.length === 0) {
        const ln = lensName();
        main.innerHTML = stateBlock({ glyph: "∅", title: ln ? "NO STORIES" : "NO SIGNAL", body: ln ? `No stories from ${ln} in the last 7 days.` : "No dispatches available right now." });
        return;
      }
      refreshFeedCaption(); // the Pack's details are known now (oldest-first offer)
      // A single active source stays capped at 60 (unchanged, matches every
      // prior session's behavior). With MULTIPLE sources merged, ANY fixed
      // cap can mathematically exclude an entire lower-volume source — e.g.
      // 175 YouTube + 40 Bluesky items can fill every available slot on
      // recency alone, even though 60 real Headlines items are also present
      // in the true chronological order, just older on average. No cap at
      // all is the only guarantee that can't happen — reordering to
      // interleave sources instead would violate the locked "no
      // algorithmic reordering, strictly reverse-chronological" rule, so
      // showing more (not reordering) is the correct fix.
      const cap = activeSprayKeys.size > 1 ? Infinity : 60;
      const shown = items
        .slice()
        .sort((a, b) => new Date(b.date) - new Date(a.date))
        .slice(0, cap);
      // Oldest first applies to the recent window the Pack gives us, read from its start.
      if (oldestFirstActive() && !listLayerAvailable()) shown.reverse(); // desktop two-pane

      updateLiveStrip(shown);

      // Paint immediately with no trending badges yet — a badge is a pure
      // enhancement (a small chip / "see the conversation" link), never
      // load-bearing for the actual content, so there's no reason to make
      // a reader wait on a SEPARATE network call just to see their
      // dispatches. getTrendingLinks() runs in the background below; once
      // it resolves, renderReadBody() runs again with real badge data —
      // that second call is synchronous (shown/trendingLinks already in
      // memory, no new fetch), so it's a quiet instant patch, not a
      // second loading flash. Guarded on activeTab still being "read" so
      // a reader who's since switched tabs doesn't get this tab's content
      // silently overwriting whatever they're looking at now.
      renderReadBody(shown, new Map());

      const needsLiveThumb = (getReadDisplay() === "headlines" || (getReadDisplay() === "classic" && getLayoutMode() !== "desktop")) // mobile Classic fetches lazily on open
        ? []
        : shown.filter(d => !d.image_url && typeof d.id === "number").map(d => d.id);
      loadThumbnails(needsLiveThumb);
      loadPaywallStatus(shown.filter(d => typeof d.id === "number").map(d => d.id));

      getTrendingLinks().then(trendingLinks => {
        if (trendingLinks.size > 0 && activeTab === "read" && (window.scrollY || 0) < 40) renderReadBody(shown, trendingLinks); // never redraw the list under a reader who has started scrolling
      });
    } catch (e) {
      main.innerHTML = stateBlock({ glyph: "!", title: "TRANSMISSION FAILED", body: e.message || "Could not reach the wire." });
    }
  }

  // One-time "three things to try" card at the top of Read (phone layouts).
  // Dismissal lives on the device only; nothing is sent anywhere.
  // One short line under the Packs row that teaches one thing per visit, then retires.
  // A visit is the first open on a new calendar day. State stays on this device and
  // records only which tip was shown and which actions were done, never what was read.
  const TIPS_KEY = "source_tips_v1";
  const TIP_TEXT = {
    1: "Tap a Pack above for just those sources.",
    2: "Build your own Pack from the sources you read first. + Add",
    3: "Tap Full coverage under any Top Story to see every source on it.",
  };
  function tipsState() { try { return JSON.parse(localStorage.getItem(TIPS_KEY) || "{}") || {}; } catch (_) { return {}; } }
  function saveTips(t) { try { localStorage.setItem(TIPS_KEY, JSON.stringify(t)); } catch (_) {} }
  function localDay() { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }
  function markTipDone(kind) {
    const id = { pack: 1, build: 2, cov: 3 }[kind];
    if (!id) return;
    const t = tipsState(); t.done = t.done || {};
    if (!t.done[id]) { t.done[id] = true; saveTips(t); }
    const el = document.getElementById("tipLine");
    if (el && el.dataset.tip === String(id)) el.hidden = true;
  }
  function maybeTipLine() {
    try {
      const cap = document.getElementById("readPromiseCaption");
      let el = document.getElementById("tipLine");
      const hide = () => { if (el) el.hidden = true; };
      if (activeTab !== "read" || coverageView || getLayoutMode() === "desktop" || document.querySelector(".onboarding") || !cap) return hide();
      document.getElementById("firstCard")?.remove();
      const t = tipsState(); const today = localDay();
      t.first = t.first || today; t.byDay = t.byDay || {}; t.done = t.done || {};
      const age = Math.round((Date.parse(today) - Date.parse(t.first)) / 86400000);
      let id = t.byDay[today];
      if (!id && age < 14) {
        id = [1, 2, 3].find(n => !t.done[n] && !Object.values(t.byDay).includes(n));
        if (id) t.byDay[today] = id;
      }
      saveTips(t);
      if (!el) { el = document.createElement("div"); el.id = "tipLine"; el.className = "tip-line"; cap.insertAdjacentElement("afterend", el); }
      if (!id || t.done[id] || age >= 14) return hide();
      el.dataset.tip = String(id); el.textContent = TIP_TEXT[id]; el.hidden = false;
    } catch (_) {}
  }
  function maybeFirstSessionCard() {
    try {
      if (activeTab !== "read" || getLayoutMode() === "desktop") return;
      if (localStorage.getItem("source_first_card") === "1") return;
      if (document.querySelector(".onboarding") || document.getElementById("firstCard")) return;
      const main = document.getElementById("main");
      if (!main || !main.firstChild) return;
      const el = document.createElement("div");
      el.id = "firstCard";
      el.className = "first-card";
      el.innerHTML = `
        <div class="first-line">New here? Tap a pill to read just that Pack. <button type="button" class="first-card-done" data-act="done">Got it</button></div>`;
      main.insertBefore(el, main.firstChild);
      el.addEventListener("click", (e) => {
        const b = e.target.closest("[data-act]");
        if (!b) return;
        // Only "Got it" dismisses. Tapping the Browse link keeps the card up.
        if (b.dataset.act === "browse") { openPublicPackPicker(); return; }
        if (b.dataset.act === "import") { openImportSheet(); return; }
        try { localStorage.setItem("source_first_card", "1"); } catch (_) {}
        el.remove();
      });
    } catch (_) {}
  }
  function renderReadBody(shown, trendingLinks) {
    lastAllShown = shown; lastTrending = trendingLinks;
    if (storyFilter) {
      const keysNow = Array.from(activeSprayKeys).sort().join(",");
      if (storyFilter.keys !== keysNow || !topPublicationNames().includes(storyFilter.outlet)) storyFilter = null;
      else {
        const src = (topPubWireCache && topPubWireCache.items.length) ? topPubWireCache.items : shown;
        shown = storiesForOutlet(src, storyFilter.outlet);
      }
    }
    const dates = shown.map(d => new Date(d.date || 0).getTime()).filter(t => t > 0);
    readEndInfo = { n: shown.length, oldest: dates.length ? Math.min(...dates) : 0 };
    renderReadBodyCore(shown, trendingLinks);
    if (pendingWidgetStory) setTimeout(consumePendingWidgetStory, 0);
    placeGetAppInline();
    maybeStoriesRow();
    maybeTipLine();
  }
  function renderReadBodyCore(shown, trendingLinks) {
    lastShown = shown;
    const main = document.getElementById("main");
    // Classic (see renderReadClassic) is Desktop-only, same trap-
    // avoidance spirit as getLayoutMode()'s own guard and Columns'
    // fallback — if a resize/preview-toggle drops us out of Desktop
    // while Classic was selected, fall back to Expanded rather than
    // let a phone-width screen get stuck trying to render 3 columns.
    if (getReadDisplay() === "classic" && getLayoutMode() !== "desktop") {
      renderMobileClassic(shown, trendingLinks);
      return;
    }
    // Scroll: the same rows as Classic with a picture under every headline until
    // the row is opened (phone and desktop; desktop keeps its centered column).
    if (getReadDisplay() === "scroll") {
      renderMobileClassic(shown, trendingLinks, { scroll: true });
      return;
    }
    if (getLayoutMode() === "desktop" && getReadDisplay() === "classic") {
      renderReadClassic(shown, trendingLinks);
      return;
    }
    // Scroll is a continuous, one-story-at-a-time feed — that's
    // fundamentally incompatible with the two-pane click-to-select
    // reader layout, no matter how the pane itself is sized. So Scroll
    // drops the reader pane on Desktop too and reuses the exact same
    // single-column card feed mobile uses (renderDispatchCard already
    // renders identically regardless of caller — see its own "scroll"
    // branch). Headlines/Expanded keep the two-pane Desktop layout.
    if (getLayoutMode() === "desktop" && getReadDisplay() !== "scroll") {
      renderReadDesktop(shown, trendingLinks);
      return;
    }
    main.classList.remove("read-layout");
    main.classList.toggle("read-scroll-desktop", getLayoutMode() === "desktop" && getReadDisplay() === "scroll");
    {
      let cardIdx = 0;
      main.innerHTML = readEntries(shown, getReadDisplay() === "headlines").map((e) => {
        if (e.role === "group") return relGroupHtml(e);
        return foldItemHtml(e, renderDispatchCard(e.d, trendingLinks.has(e.d.link), cardIdx++ === 0, trendingLinks.get(e.d.link))) + (e.role === "head" ? foldToggleHtml(e) : "");
      }).join("");
      main.querySelectorAll(".buzz-badge").forEach(btn => {
        btn.addEventListener("click", (e) => { e.preventDefault(); switchTab("buzz"); });
      });
      main.querySelectorAll(".spray-add-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const source = JSON.parse(btn.dataset.spraySource);
          if (btn.dataset.removeSlug) {
            // Re-render rather than pull just this one card — the same
            // outlet/source could back several cards in view, and a
            // source removal should clear all of them, not just the
            // one that was clicked.
            quickRemoveFromActiveSpray(source, btn.dataset.removeSlug, btn, () => renderRead());
          } else {
            openSprayPicker(source);
          }
        });
      });
      wireSaveButtons(main);
      wireVideoShareButtons(main);
      wireStoryShareButtons(main);
      wireCardExpand(main);
    }
  }

  // ---------------------------------------------------------------
  // Pane resizing — lets a reader drag the divider between the
  // headline list and the reader pane in both Desktop split modes
  // (Layout's reader|feed, Classic's list|reader). Stored as plain
  // pixel widths in localStorage, same pattern as every other UI
  // preference in this file. Applied via a CSS custom property on
  // #main that each mode's grid-template-columns already reads with
  // a var(..., <css-default>) fallback — so an unset preference just
  // falls through to the normal CSS-authored width, no JS branching
  // needed at render time beyond setting/clearing the property.
  // ---------------------------------------------------------------
  const CLASSIC_LIST_WIDTH_KEY = "source_classic_list_width";
  const LAYOUT_READER_WIDTH_KEY = "source_layout_reader_width";
  function getStoredPaneWidth(key) {
    const n = parseInt(localStorage.getItem(key), 10);
    return Number.isFinite(n) ? n : null;
  }
  function applyStoredPaneWidth(main, cssVar, key) {
    const px = getStoredPaneWidth(key);
    if (px) main.style.setProperty(cssVar, `${px}px`);
    else main.style.removeProperty(cssVar);
  }

  // Generic drag handler for a `.pane-resizer` divider. `cssVar` is the
  // custom property the CSS grid track reads; the width being resized
  // is always the element immediately BEFORE the handle in the DOM
  // (true for both Layout's reader|resizer|feed and Classic's
  // list|resizer|reader), so reading its live rendered width at drag
  // start works whether the column is currently at a CSS-default
  // fr-based width or a previously-dragged px one. `bounds` keeps a
  // pane from being dragged down to nothing or squeezing its neighbor
  // out entirely.
  function wirePaneResizer(handleId, cssVar, storageKey, bounds) {
    const handle = document.getElementById(handleId);
    const main = document.getElementById("main");
    if (!handle || !main) return;
    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const target = handle.previousElementSibling;
      const startWidth = target ? target.getBoundingClientRect().width : bounds.min;
      const startX = e.clientX;
      document.body.classList.add("pane-resizing");
      function onMove(ev) {
        const next = Math.min(bounds.max, Math.max(bounds.min, startWidth + (ev.clientX - startX)));
        main.style.setProperty(cssVar, `${next}px`);
      }
      function onUp() {
        document.body.classList.remove("pane-resizing");
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        const applied = parseInt(main.style.getPropertyValue(cssVar), 10);
        if (Number.isFinite(applied)) localStorage.setItem(storageKey, String(applied));
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  // ---------------------------------------------------------------
  // Desktop reader: left pane shows the currently selected story
  // full-size (image, headline, excerpt, "More" expands the actual
  // article inline via iframe); right pane is the feed you pick the
  // next story from, in either RSS (headlines) or post/social style
  // per the View menu. No "top story"/"latest" badge — the pane just
  // shows whatever's selected.
  // ---------------------------------------------------------------
  function renderReadDesktop(shown, trendingLinks) {
    const main = document.getElementById("main");
    main.classList.remove("read-scroll-desktop");
    main.classList.add("read-layout");
    main.classList.toggle("reader-fullscreen", readerFullscreen);
    applyStoredPaneWidth(main, "--layout-reader-w", LAYOUT_READER_WIDTH_KEY);
    if (pendingSearchDispatch) {
      selectedDispatch = pendingSearchDispatch;
      pendingSearchDispatch = null;
    } else if (!selectedDispatch || !shown.some(d => d.id === selectedDispatch.id)) {
      selectedDispatch = shown[0];
    }
    main.innerHTML = `
      <div class="reader-pane" id="readerPane"></div>
      <div class="pane-resizer" id="layoutResizer" title="Drag to resize"></div>
      <div class="reader-feed" id="readerFeed"></div>`;
    renderReaderPane(selectedDispatch, trendingLinks.has(selectedDispatch.link), trendingLinks.get(selectedDispatch.link));
    renderReaderFeed(shown, trendingLinks);
    wirePaneResizer("layoutResizer", "--layout-reader-w", LAYOUT_READER_WIDTH_KEY, { min: 380, max: 1100 });
  }

  // ---------------------------------------------------------------
  // Classic — a true 3-pane "Google Reader" arrangement: a persistent
  // vertical sidebar of your RSS Packs (left), a dense one-line item
  // list (middle), and a reading pane (right) — reading-pane-on-the-
  // right is the classic convention, the mirror of the regular Desktop
  // reader above (which puts the pane on the LEFT). Reuses the exact
  // same selection state (activeSprayKeys) and reading-pane component
  // (renderReaderPane) as the regular Desktop reader — Classic is a new
  // ARRANGEMENT of existing pieces, not a new data model.
  // ---------------------------------------------------------------
  function renderReadClassic(shown, trendingLinks) {
    const main = document.getElementById("main");
    main.classList.remove("read-scroll-desktop", "read-columns", "read-layout");
    main.classList.add("read-classic");
    main.classList.toggle("reader-fullscreen", readerFullscreen);
    applyStoredPaneWidth(main, "--classic-list-w", CLASSIC_LIST_WIDTH_KEY);
    if (pendingSearchDispatch) {
      selectedDispatch = pendingSearchDispatch;
      pendingSearchDispatch = null;
    } else if (!selectedDispatch || !shown.some(d => d.id === selectedDispatch.id)) {
      selectedDispatch = shown[0];
    }
    main.innerHTML = `
      <div class="classic-sidebar" id="classicSidebar"></div>
      <div class="reader-feed reader-feed-classic" id="readerFeed"></div>
      <div class="pane-resizer" id="classicResizer" title="Drag to resize"></div>
      <div class="reader-pane" id="readerPane"></div>`;
    renderClassicSidebar();
    renderReaderPane(selectedDispatch, trendingLinks.has(selectedDispatch.link), trendingLinks.get(selectedDispatch.link));
    renderReaderFeed(shown, trendingLinks);
    wirePaneResizer("classicResizer", "--classic-list-w", CLASSIC_LIST_WIDTH_KEY, { min: 260, max: 700 });
  }

  // Vertical counterpart to renderSprayToggle's horizontal pill bar —
  // same getSprayBarPills() data, same toggleActiveSpray() click
  // behavior (a click toggles that key in/out of the active selection;
  // clicking an already-active row turns it off, same as clicking an
  // active pill), just listed top-to-bottom instead of side-to-side.
  async function renderClassicSidebar() {
    const el = document.getElementById("classicSidebar");
    if (!el) return;
    const pills = await getSprayBarPills();
    el.innerHTML = `<div class="classic-sidebar-head">RSS Packs</div>` +
      pills.map(p => {
        const active = activeSprayKeys.has(p.key);
        if (!p.removable) {
          return `<button class="classic-sidebar-item${active ? " active" : ""}" data-key="${escapeHtml(p.key)}" title="${escapeHtml(p.label)}">${escapeHtml(p.label)}</button>`;
        }
        // Removable rows: the label button (toggles active, same as any
        // other row) sits alongside a SIBLING remove control, not nested
        // inside it — a <button> can't contain another interactive
        // element, so this needs its own small wrapper.
        return `
          <div class="classic-sidebar-row">
            <button class="classic-sidebar-item${active ? " active" : ""}" data-key="${escapeHtml(p.key)}" title="${escapeHtml(p.label)}" style="flex:1;">${escapeHtml(p.label)}</button>
            <span class="spray-pill-remove classic-sidebar-remove" data-remove-slug="${escapeHtml(p.key)}" title="Remove from your bar">×</span>
          </div>`;
      }).join("") +
      `<button class="classic-sidebar-item classic-sidebar-create" data-key="__addfeed">+ Add a Feed</button>` +
      `<button class="classic-sidebar-item classic-sidebar-create" data-key="__browse">+ Browse RSS Packs</button>` +
      `<button class="classic-sidebar-item classic-sidebar-create" data-key="__create">+ Create an RSS Pack</button>`;
    el.querySelectorAll(".classic-sidebar-remove").forEach(x => {
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        removeSprayFromBar(x.dataset.removeSlug);
      });
    });
    el.querySelectorAll(".classic-sidebar-item").forEach(btn => {
      btn.addEventListener("click", () => {
        if (btn.dataset.key === "__create") { switchTab("sources"); openCreateFlow(); return; }
        if (btn.dataset.key === "__addfeed") { jumpToAddFeed(); return; }
        if (btn.dataset.key === "__browse") { openPublicPackPicker(); return; }
        toggleActiveSpray(btn.dataset.key);
      });
    });
  }

  // ---------------------------------------------------------------
  // Columns — several independent Scroll-style feeds side by side, each
  // its own RSS Pack. Fully independent of the Read toggle bar's selection
  // (activeSprayKeys) — a column's RSS Pack choice is a separate, per-column
  // setting. Every card inside a column renders in Scroll's card style
  // regardless of the global VIEW setting (that's what "columns" means
  // here — several simultaneous Scroll feeds, not a 5th distinct card
  // shape), via renderDispatchCard's forceMode param.
  // ---------------------------------------------------------------
  function renderReadColumns() {
    const main = document.getElementById("main");
    if (getLayoutMode() !== "desktop") {
      // Columns is inherently multi-column and doesn't fit a phone-width
      // screen — same trap-avoidance spirit as getLayoutMode()'s own
      // guard against a phone getting stuck in Desktop layout. Fall back
      // rather than try to force columns into no space.
      setReadDisplay("expanded");
      return;
    }
    if (!readColumns) readColumns = loadReadColumns();
    main.classList.remove("read-layout", "read-scroll-desktop");
    main.classList.add("read-columns");
    main.innerHTML = `
      <div class="read-columns-row" id="readColumnsRow">
        ${readColumns.map((slug, i) => renderReadColumn(slug, i)).join("")}
        ${readColumns.length < MAX_READ_COLUMNS ? `<button class="read-column-add" id="readColumnAddBtn" title="Add a column">+</button>` : ""}
      </div>`;
    wireReadColumns();
    readColumns.forEach((slug, i) => { if (slug) loadReadColumnItems(slug, i); });
  }

  function renderReadColumn(slug, i) {
    const showPicker = slug === null || columnPickerOpenIndex === i;
    const meta = slug ? mixMetaCache.get(slug) : null;
    return `
      <div class="read-column" data-column-index="${i}">
        <div class="read-column-head">
          <span class="read-column-name${slug ? "" : " read-column-name-empty"}">${slug ? escapeHtml((meta && meta.name) || slug) : "Pick an RSS Pack"}</span>
          <div class="read-column-head-actions">
            ${slug ? `<button class="spray-bar-btn" data-column-change="${i}">${columnPickerOpenIndex === i ? "Cancel" : "Change"}</button>` : ""}
            ${readColumns.length > 1 ? `<button class="read-column-close" data-column-remove="${i}" title="Close this column">×</button>` : ""}
          </div>
        </div>
        ${showPicker ? `
          <div class="read-column-picker">
            <input class="create-flow-input" data-column-search="${i}" placeholder="Search public RSS Packs by name...">
            <div class="read-column-picker-results" id="readColumnPickerResults-${i}"></div>
          </div>` : ""}
        <div class="read-column-body" id="readColumnBody-${i}">
          ${slug ? "" : `<p class="card-meta" style="padding:16px;">Search above for a public RSS Pack to open here.</p>`}
        </div>
      </div>`;
  }

  function wireReadColumns() {
    const addBtn = document.getElementById("readColumnAddBtn");
    if (addBtn) {
      addBtn.addEventListener("click", () => {
        if (readColumns.length >= MAX_READ_COLUMNS) return;
        readColumns.push(null);
        saveReadColumns();
        renderReadColumns();
      });
    }
    document.querySelectorAll("[data-column-remove]").forEach(btn => {
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.columnRemove);
        if (readColumns.length <= 1) return;
        readColumns.splice(i, 1);
        columnPickerOpenIndex = null;
        saveReadColumns();
        renderReadColumns();
      });
    });
    document.querySelectorAll("[data-column-change]").forEach(btn => {
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.columnChange);
        columnPickerOpenIndex = columnPickerOpenIndex === i ? null : i;
        renderReadColumns();
      });
    });
    document.querySelectorAll("[data-column-search]").forEach(input => {
      const i = Number(input.dataset.columnSearch);
      input.addEventListener("input", debounce(() => runReadColumnPickerSearch(i, input.value), 250));
      runReadColumnPickerSearch(i, "");
    });
  }

  async function runReadColumnPickerSearch(i, query) {
    const results = document.getElementById(`readColumnPickerResults-${i}`);
    if (!results) return;
    try {
      const directory = await api("/api/mixes");
      const q = query.trim().toLowerCase();
      const matches = (Array.isArray(directory) ? directory : [])
        .filter(m => !q || (m.name || "").toLowerCase().includes(q))
        .slice(0, 8);
      results.innerHTML = matches.length === 0
        ? `<div class="card-meta">No RSS Packs match.</div>`
        : matches.map(m => `<button class="btn" style="width:100%; margin-bottom:6px; text-align:left;" data-column-pick="${escapeHtml(m.slug)}">${escapeHtml(m.name)}</button>`).join("");
      results.querySelectorAll("[data-column-pick]").forEach(btn => {
        btn.addEventListener("click", () => {
          readColumns[i] = btn.dataset.columnPick;
          columnPickerOpenIndex = null;
          saveReadColumns();
          renderReadColumns();
        });
      });
    } catch (e) { /* fail soft — leave results untouched */ }
  }

  async function loadReadColumnItems(slug, i) {
    const body = document.getElementById(`readColumnBody-${i}`);
    if (!body) return;
    body.innerHTML = `<div class="state-block-mini">Loading…</div>`;
    try {
      const items = await fetchItemsForSprayKey(slug);
      // The reader may have changed this column's RSS Pack while the fetch
      // was in flight — don't let a stale response land in the wrong column.
      if (readColumns[i] !== slug) return;
      const nameEl = document.querySelector(`.read-column[data-column-index="${i}"] .read-column-name`);
      const meta = mixMetaCache.get(slug);
      if (nameEl && meta) nameEl.textContent = meta.name;
      if (!Array.isArray(items) || items.length === 0) {
        body.innerHTML = `<p class="card-meta" style="padding:16px;">Nothing in this RSS Pack yet.</p>`;
        return;
      }
      const sorted = items.slice().sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).slice(0, 60);
      body.innerHTML = sorted.map((d, idx) => renderDispatchCard({ ...d, id: d.id ?? `${slug}-${idx}` }, false, false, null, "scroll")).join("");
      body.querySelectorAll(".spray-add-btn").forEach(btn => {
        btn.addEventListener("click", () => {
          const source = JSON.parse(btn.dataset.spraySource);
          if (btn.dataset.removeSlug) {
            quickRemoveFromActiveSpray(source, btn.dataset.removeSlug, btn, () => loadReadColumnItems(slug, i));
          } else {
            openSprayPicker(source);
          }
        });
      });
      wireSaveButtons(body);
      wireVideoShareButtons(body);
    } catch (e) {
      if (readColumns[i] !== slug) return;
      body.innerHTML = `<p class="card-meta" style="padding:16px;">Couldn't load this RSS Pack — try a different one.</p>`;
    }
  }


  // same Map every other Scroll surface in the app reads from
  // (getTrendingLinks()). Only ever shown as a plain link, never a count.
  function renderReaderPane(d, isTrending, discussUrl) {
    const pane = document.getElementById("readerPane");
    if (!pane || !d) return;
    const excerpt = (d.excerpt || "").trim();
    const title = d.title || d.headline || "";
    // No stored image and (as far as we know yet) no article to extract —
    // rather than leave dead image space, treat this like a headline-only
    // card: bigger title, no broken/empty media slot. If Reader Mode later
    // succeeds and returns real content, that swap happens independently
    // in the More-button handler below and isn't affected by this.
    const noImage = !d.image_url;
    // Scroll — the reader pane is the PRIMARY reading surface on Desktop,
    // so this is where Scroll's actual "one story, full-bleed, roomy"
    // identity has to live, not the side rail (which already got its own
    // Scroll treatment as a compact list). Taller image, bigger display
    // type, more breathing room, and the same plain "see the conversation"
    // link the rest of Scroll uses — no counts, ever.
    const scrollMode = getReadDisplay() === "scroll";
    pane.innerHTML = `
      ${d.image_url ? `<img class="reader-image${scrollMode ? " reader-image-scroll" : ""}" src="${escapeHtml(d.image_url)}" alt="" loading="lazy">` : ""}
      <div class="reader-body${noImage ? " reader-body-textonly" : ""}${scrollMode ? " reader-body-scroll" : ""}">
        <div class="card-meta">${outletChipD(d)}<span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</div>
        <h2 class="reader-title${noImage ? " reader-title-large" : ""}${scrollMode ? " reader-title-scroll" : ""}">${d.link ? `<a class="reader-title-link" href="${escapeHtml(d.link)}" target="_blank" rel="noopener">${escapeHtml(title)}</a>` : escapeHtml(title)}</h2>
        ${excerpt ? `<p class="reader-excerpt${scrollMode ? " reader-excerpt-scroll" : ""}">${escapeHtml(excerpt)}</p>` : ""}
        ${scrollMode && discussUrl ? `<a class="reader-discuss-scroll" href="${escapeHtml(discussUrl)}" target="_blank" rel="noopener">See the conversation on Bluesky ↗</a>` : ""}
        <div class="reader-readbar">
          ${d.link ? `<a class="btn primary reader-open-link" href="${escapeHtml(d.link)}" target="_blank" rel="noopener">${d.is_video ? "Watch on YouTube ↗" : "Read the story ↗"}</a>` : ""}
          ${tipSubscribeButton(d)}
          <button class="btn reader-fullscreen-btn" id="readerFullscreenBtn" title="${readerFullscreen ? "Exit full screen" : "Full screen"}" aria-label="${readerFullscreen ? "Exit full screen" : "Full screen"}">${readerFullscreen ? "⤡" : "⛶"}</button>
        </div>
        <div class="reader-rows">
          ${talkButton(d)}
          ${relatedButton(d)}
          ${d.link && !d.is_video ? `<button class="btn" id="readerMoreBtn">Try reader view</button>` : ""}
          ${saveButton(d)}
          ${didReadButton(d)}
          ${sprayAddButton(d)}
          ${shareButton(d)}
          ${tuneButton(d)}
        </div>
        ${isTrending ? `<button class="buzz-badge">🔥 Trending on Bluesky — see Share</button>` : ""}
        <div class="reader-frame-wrap" id="readerFrameWrap" hidden></div>
      </div>`;
    const moreBtn = document.getElementById("readerMoreBtn");
    if (moreBtn) {
      moreBtn.addEventListener("click", async () => {
        const wrap = document.getElementById("readerFrameWrap");
        if (!wrap || !d.link) return;
        wrap.hidden = false;
        wrap.innerHTML = `<div class="reader-article-loading">${stateBlock({ title: "PULLING THE FULL PIECE", body: "Fetching a clean, readable version...", spin: true })}</div>`;
        moreBtn.disabled = true;
        try {
          const article = await api(`/api/read?url=${encodeURIComponent(d.link)}`);
          wrap.innerHTML = `
            <article class="reader-article">
              ${article.byline ? `<div class="reader-article-byline">${escapeHtml(article.byline)}</div>` : ""}
              ${article.html}
            </article>
            <div class="reader-frame-note">Reader view, extracted from the source page — <a href="${escapeHtml(d.link)}" target="_blank" rel="noopener">open the original ↗</a></div>`;
          moreBtn.remove();
        } catch (e) {
          wrap.innerHTML = `
            <div class="reader-article-error">
              Couldn't pull a clean readable version of this one — <a href="${escapeHtml(d.link)}" target="_blank" rel="noopener">open the original directly ↗</a>.
            </div>`;
          moreBtn.disabled = false;
        }
      });
    }
    const buzzBtn = pane.querySelector(".buzz-badge");
    if (buzzBtn) buzzBtn.addEventListener("click", (e) => { e.preventDefault(); switchTab("buzz"); });
    const sprayBtn = pane.querySelector(".spray-add-btn");
    if (sprayBtn) {
      sprayBtn.addEventListener("click", () => {
        const source = JSON.parse(sprayBtn.dataset.spraySource);
        if (sprayBtn.dataset.removeSlug) {
          // Pane + feed list share one underlying fetch — re-run it so
          // both stay in sync rather than trying to patch two DOM trees.
          quickRemoveFromActiveSpray(source, sprayBtn.dataset.removeSlug, sprayBtn, () => renderRead());
        } else {
          openSprayPicker(source);
        }
      });
    }
    wireSaveButtons(pane);
    wireVideoShareButtons(pane);
    wireShareButton(pane);
    const fsBtn = document.getElementById("readerFullscreenBtn");
    if (fsBtn) fsBtn.addEventListener("click", toggleReaderFullscreen);
    if (typeof d.id === "number") {
      if (d.id in paywallStatusMap) applyPaywallBadge(d.id, paywallStatusMap[d.id]);
      else loadPaywallStatus([d.id]);
    }
  }

  // Flips the reader pane's expand-in-place state and patches just the
  // toggle button + #main's class — no full re-render needed, since the
  // layout change is pure CSS (hide the list/sidebar, widen the pane).
  // Also re-renders the Today side panel, since fullscreen now hides it
  // too (same "give the reader every inch of width" intent) — this is
  // the reliable way to get the panel out of the way entirely, rather
  // than depending on its own hide/show toggle.
  function toggleReaderFullscreen() {
    readerFullscreen = !readerFullscreen;
    const main = document.getElementById("main");
    if (main) main.classList.toggle("reader-fullscreen", readerFullscreen);
    const btn = document.getElementById("readerFullscreenBtn");
    if (btn) {
      btn.textContent = readerFullscreen ? "⤡" : "⛶";
      const label = readerFullscreen ? "Exit full screen" : "Full screen";
      btn.title = label;
      btn.setAttribute("aria-label", label);
    }
    renderDesktopSidePanel();
  }


  // ---------------------------------------------------------------
  // Mobile Classic — the old Google Reader list view on a phone. Dense
  // hairline rows (source + time over a two-line headline); tap a row to
  // expand it in place (excerpt, Read, Save, Support), tap again to fold
  // it. Rows you've opened dim like read items. Order is untouched:
  // newest first, same as every other view.
  // ---------------------------------------------------------------
  // ---------------------------------------------------------------
  // Top Stories pictures. A story shows its own post image when the feed has
  // one. When it does not, the reader sees the outlet's logo (collected on the
  // server over time), and initials until a logo is on file. Never a blank box.
  // ---------------------------------------------------------------
  let outletLogos = null, outletLogosP = null;
  function ensureOutletLogos() {
    if (outletLogos) return Promise.resolve(outletLogos);
    if (!outletLogosP) outletLogosP = api("/api/outlet-logos").then(r => { outletLogos = (r && r.logos) || {}; return outletLogos; }).catch(() => { outletLogos = {}; return outletLogos; });
    return outletLogosP;
  }
  function outletLogoUrl(o) {
    const v = outletLogos && outletLogos[o];
    return v ? `/api/logo?o=${encodeURIComponent(o)}&v=${v}` : "";
  }
  function tsFallbackInner(outlet) {
    const u = outletLogoUrl(outlet);
    return u
      ? `<img class="ts-fb-logo" alt="" src="${escapeHtml(u)}" onerror="tsLogoFail(this)">`
      : `<span class="ts-fb-init">${escapeHtml(storyInitials(outlet))}</span>`;
  }
  window.tsLogoFail = function (img) {
    const fb = img.closest(".ts-fb");
    if (fb) fb.innerHTML = `<span class="ts-fb-init">${escapeHtml(storyInitials(fb.dataset.outlet || ""))}</span>`;
  };
  window.tsPicLoad = function (img) {
    if (img.naturalWidth < 120) { img.remove(); return; } // a tracking pixel or tiny icon is not a picture
    img.classList.add("loaded");
  };
  function tsPicHtml(d, kind) {
    const outlet = String(d.outlet || d.source || "");
    const o = escapeHtml(outlet);
    const idAttr = escapeHtml(String(d.id));
    const img = `<img class="ts-pic-img" alt="" data-id="${idAttr}" ${d.image_url ? `src="${escapeHtml(d.image_url)}"` : ""} onload="tsPicLoad(this)" onerror="this.remove()">`;
    const inner = `<span class="ts-fb" data-outlet="${o}">${tsFallbackInner(outlet)}</span>${img}${kind === "lead" ? `<span class="ts-pic-badge">${o}</span>` : ""}`;
    const label = `Story picture from ${o}`;
    return d.link
      ? `<a class="ts-pic ts-pic-${kind}" href="${escapeHtml(d.link)}" target="_blank" rel="noopener" aria-label="${label}">${inner}</a>`
      : `<div class="ts-pic ts-pic-${kind}" role="img" aria-label="${label}">${inner}</div>`;
  }
  // After a render: ask for the article's own preview image where the feed sent
  // none, and swap logos in once the logo list has loaded.
  function loadTopPictures(root) {
    ensureOutletLogos().then(() => {
      root.querySelectorAll(".ts-fb[data-outlet]").forEach(el => {
        if (el.querySelector(".ts-fb-logo")) return;
        if (outletLogoUrl(el.dataset.outlet)) el.innerHTML = tsFallbackInner(el.dataset.outlet);
      });
    });
    const need = [...root.querySelectorAll(".ts-pic-img:not([src])")].map(i => i.dataset.id).filter(id => /^\d+$/.test(id));
    if (!need.length) return;
    api(`/api/dispatches/thumbnails?ids=${encodeURIComponent(need.join(","))}`).then(map => {
      need.forEach(id => {
        const im = root.querySelector(`.ts-pic-img[data-id="${id}"]:not([src])`);
        if (im && map && map[id]) im.src = map[id];
      });
    }).catch(() => { /* logos and initials already cover it */ });
  }

  const mobileClassicSeen = new Set();
  function renderMobileClassic(shown, trendingLinks, opts) {
    // opts.scroll: the Scroll view. Same rows as Classic, but every story with a
    // picture shows it under the headline until the row is opened.
    const scroll = !!(opts && opts.scroll);
    const main = document.getElementById("main");
    main.classList.remove("read-layout", "read-scroll-desktop");
    main.classList.add("read-mobile-classic");
    if (scroll && getLayoutMode() === "desktop") main.classList.add("read-scroll-desktop");
    const heroList = [];
    // The top story gets its picture up front (if it has one); every other row
    // keeps loading its image only when opened.
    let heroDispatch = null;
    main.innerHTML = `<div class="mc-list">` + readEntries(shown).map(e => {
      if (e.role === "group") return relGroupHtml(e);
      const d = e.d;
      const isTop = !!e.top;
      const pm = isTop && !!e.pic;
      const isHero = e.sub ? false : (isTop ? (e.lead && !!d.link && !pm) : (scroll ? !!d.link : (!heroDispatch && !!d.link)));
      if (isHero) { if (!heroDispatch && !isTop) heroDispatch = d; heroList.push(d); }
      const id = escapeHtml(String(d.id));
      const title = escapeHtml(d.title || d.headline || "");
      const outlet = escapeHtml(d.outlet || d.source || "");
      const excerpt = (d.excerpt || "").trim().slice(0, 600);
      const support = tipSubscribeInfo(d);
      const rowHtml = `
        <div class="mc-row${mobileClassicSeen.has(String(d.id)) ? " seen" : ""}${isTop ? " mc-top ts-s" + e.num + (e.lead && !pm ? " ts-lead" : "") + (pm ? " ts-pm" + (e.lead ? " ts-pm-lead" : "") : "") + (e.last ? " ts-last" : "") : ""}${e.sub ? " mc-sub" : ""}" data-id="${id}">
          ${pm ? tsPicHtml(d, e.lead ? "lead" : "thumb") : ""}
          ${isTop && (!e.lead || pm) ? `<span class="ts-num" aria-hidden="true">${e.num}</span>` : ""}
          <button type="button" class="mc-head" aria-expanded="false">
            <span class="mc-meta"><span class="mc-source">${isTop && e.lead && !pm ? e.num + " \u00b7 " : ""}${outlet}${isTop && e.others > 0 ? `, +${e.others}` : ""}</span><span class="mc-time">${relTime(d.date)}</span></span>
            <span class="mc-title">${newDotHtml(d)}${title}</span>
          </button>
          ${tuneButton(d, "mc-more")}
          ${isTop && !e.filler ? `<div class="ts-cov"><button type="button" class="mc-fullcov" data-sid="${id}">Full coverage \u203a</button></div>` : ""}
          ${isHero ? `<img class="mc-hero" id="hero-${id}" alt="" onload="if(this.naturalWidth<120){n38DropPicture(this)}else{this.classList.add('loaded')}" onerror="n38DropPicture(this)">` : ""}
          <div class="mc-body" hidden>
            ${d.link ? `<a class="mc-img-link" href="${escapeHtml(d.link)}" target="_blank" rel="noopener"><img class="mc-img" id="thumb-${id}" alt="" ${d.image_url ? `data-src="${escapeHtml(d.image_url)}"` : ""} onload="this.classList.add('loaded')" onerror="this.remove()"></a>` : ""}
            ${excerpt ? `<p class="mc-excerpt">${escapeHtml(excerpt)}</p>` : ""}
            ${scroll ? `
            <div class="mc-readbar">
              ${d.link ? `<a class="mc-open mc-open-main" href="${escapeHtml(d.link)}" target="_blank" rel="noopener">Read the story ↗</a>` : ""}
              ${support ? `<a class="mc-support" href="${escapeHtml(support.url)}" target="_blank" rel="noopener" aria-label="${escapeHtml(support.label)}">Support</a>` : ""}
            </div>
            <div class="mc-rows">
              ${talkButton(d)}
              ${relatedButton(d)}
              ${saveButton(d)}
              ${didReadButton(d)}
              ${storyShareButton(d)}
            </div>` : `
            <div class="mc-actions">
              ${d.link ? `<a class="mc-open" href="${escapeHtml(d.link)}" target="_blank" rel="noopener">Read ↗</a>` : ""}
              ${saveButton(d)}
              ${didReadButton(d)}
              ${talkButton(d)}
              ${storyShareButton(d)}
            </div>
            <div class="mc-source-line">
              <div class="mc-source-id"><span class="mc-source-label">Source</span><span class="mc-source-name">${escapeHtml((d.outlet || d.source || "").trim())}</span></div>
              ${support ? `<a class="mc-support" href="${escapeHtml(support.url)}" target="_blank" rel="noopener" aria-label="${escapeHtml(support.label)}">Support</a>` : ""}
              ${tuneButton(d)}
            </div>`}
          </div>
        </div>`;
      return foldItemHtml(e, rowHtml) + (e.role === "head" ? foldToggleHtml(e) : "");
    }).join("") + `</div>`;
    main.querySelectorAll(".mc-row").forEach(row => {
      const head = row.querySelector(".mc-head");
      const body = row.querySelector(".mc-body");
      head.addEventListener("click", () => {
        const open = body.hidden;
        body.hidden = !open;
        row.classList.toggle("open", open);
        head.setAttribute("aria-expanded", open ? "true" : "false");
        if (open) {
          mobileClassicSeen.add(row.dataset.id); row.classList.add("seen");
          row.querySelector(".new-dot")?.remove(); // opened = no longer new, like Reader
          // The picture loads only when a row is opened. It can't be
          // loading="lazy" or sit in a display:none box up front: browsers
          // never fetch those, so the image would never appear. A stored
          // image goes in via data-src; otherwise ask the server to look
          // up the article's own preview image.
          const img = row.querySelector(".mc-img");
          if (img && !img.getAttribute("src") && !row.dataset.thumbTried) {
            row.dataset.thumbTried = "1";
            if (img.dataset.src) img.src = img.dataset.src;
            else loadThumbnails([row.dataset.id]);
          }
        }
      });
      row.querySelector(".mc-open")?.addEventListener("click", () => { mobileClassicSeen.add(row.dataset.id); row.classList.add("seen"); });
      // Tapping the picture opens the row too, same as tapping the headline.
      row.querySelector(".mc-hero")?.addEventListener("click", () => { if (body.hidden) head.click(); });
    });
    wireSaveButtons(main);
    wireStoryShareButtons(main);
    main.querySelector(".mc-list")?.insertAdjacentHTML("beforeend", readFootnoteHtml());
    if (scroll || heroList.length) loadScrollHeroes(main, heroList);
    else loadHeroImage(heroDispatch);
    if (main.querySelector(".ts-pic")) loadTopPictures(main);
  }

  // Scroll view: each row's picture is fetched only as the row nears the screen,
  // so a long list does not download every image at once. Stored image first;
  // otherwise one batched preview lookup per few rows. No picture = no hero.
  function loadScrollHeroes(main, list) {
    const byId = new Map(list.map(d => [String(d.id), d]));
    const pending = new Set();
    let timer = null;
    const flush = async () => {
      timer = null;
      const ids = Array.from(pending); pending.clear();
      for (let i = 0; i < ids.length; i += 20) {
        const batch = ids.slice(i, i + 20);
        let map = {};
        try { map = await api(`/api/dispatches/thumbnails?ids=${encodeURIComponent(batch.join(","))}`) || {}; } catch (e) { /* nice-to-have */ }
        batch.forEach(id => {
          const img = document.getElementById(`hero-${id}`);
          if (!img) return;
          if (map[id]) img.src = map[id]; else n38DropPicture(img);
        });
      }
    };
    const want = (row) => {
      const id = row.dataset.id;
      const d = byId.get(id);
      const img = document.getElementById(`hero-${id}`);
      if (!d || !img || img.getAttribute("src")) return;
      if (d.image_url) img.src = d.image_url;
      else { pending.add(id); if (!timer) timer = setTimeout(flush, 120); }
    };
    const rows = main.querySelectorAll(".mc-row");
    if (typeof IntersectionObserver === "undefined") { Array.from(rows).slice(0, 30).forEach(want); return; }
    const io = new IntersectionObserver((entries) => {
      entries.forEach(en => { if (en.isIntersecting) { io.unobserve(en.target); want(en.target); } });
    }, { rootMargin: "700px 0px" });
    rows.forEach(r => io.observe(r));
  }

  // Picture for the top row in mobile Classic. Uses the stored image if there
  // is one, otherwise asks the server for the article's preview image. Fails
  // soft: no picture just means no hero.
  async function loadHeroImage(d) {
    if (!d) return;
    const img = document.getElementById(`hero-${d.id}`);
    if (!img) return;
    let url = d.image_url || "";
    if (!url) {
      try {
        const map = await api(`/api/dispatches/thumbnails?ids=${encodeURIComponent(d.id)}`);
        url = (map && map[d.id]) || "";
      } catch (e) { /* nice-to-have */ }
    }
    const live = document.getElementById(`hero-${d.id}`);
    if (!live) return;
    if (!url) { n38DropPicture(live); return; }
    live.src = url;
  }

  function renderReaderFeed(shown, trendingLinks) {
    const feed = document.getElementById("readerFeed");
    if (!feed) return;
    const mode = getReadDisplay();
    const headlinesOnly = mode === "headlines";
    const classicMode = mode === "classic";
    // Classic — the true "Google Reader" list style: a hairline-
    // separated row, no card border/background/radius, title clipped
    // to one line so a screenful shows many items at once. Denser than
    // Headlines Only's own boxed-card treatment on purpose.
    if (classicMode) {
      feed.innerHTML = readEntries(shown).map(e => {
        if (e.role === "group") return relGroupHtml(e);
        const d = e.d;
        const active = selectedDispatch && d.id === selectedDispatch.id;
        const rowHtml = `
          <button class="feed-item-classic${active ? " active" : ""}" data-id="${escapeHtml(String(d.id))}">
            <span class="feed-item-classic-title">${escapeHtml(d.title || d.headline || "")}</span>
            <span class="feed-item-classic-meta">
              <span class="feed-item-classic-source">${escapeHtml(d.outlet || d.source || "")}</span>
              <span class="feed-item-classic-time">${relTime(d.date)}</span>
            </span>
          </button>`;
        return foldItemHtml(e, rowHtml) + (e.role === "head" ? foldToggleHtml(e) : "");
      }).join("");
      feed.querySelectorAll(".feed-item-classic").forEach(btn => {
        btn.addEventListener("click", () => {
          const d = shown.find(x => String(x.id) === btn.dataset.id);
          if (!d) return;
          selectedDispatch = d;
          renderReaderPane(d, trendingLinks.has(d.link), trendingLinks.get(d.link));
          feed.querySelectorAll(".feed-item-classic").forEach(b => b.classList.remove("active"));
          btn.classList.add("active");
        });
      });
      feed.insertAdjacentHTML("beforeend", readFootnoteHtml());
      return;
    }
    // Scroll — same list, same order, no new fetch. Roomier treatment
    // (bigger thumb, more excerpt, "see the conversation" link when one
    // exists) matching Scroll's card treatment elsewhere in the app —
    // still a compact selectable list, not the full-bleed one-story
    // card, since this is a side rail next to the reader pane, not the
    // primary reading surface. No like/repost/reply counts, same as
    // every other Scroll surface.
    const scrollMode = mode === "scroll";
    feed.innerHTML = shown.map(d => {
      const active = selectedDispatch && d.id === selectedDispatch.id;
      const title = d.title || d.headline || "";
      const idAttr = escapeHtml(String(d.id));
      if (headlinesOnly) {
        return `
          <button class="feed-item feed-item-rss${active ? " active" : ""}" data-id="${idAttr}">
            <span class="feed-item-title">${escapeHtml(title)}</span>
            <span class="feed-item-meta"><span>${escapeHtml(d.outlet || d.source || "")}</span><span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</span>
          </button>`;
      }
      if (scrollMode) {
        const excerpt = (d.excerpt || "").trim().slice(0, 220);
        const hasImage = !!d.image_url;
        const discussUrl = trendingLinks.get(d.link);
        return `
          <button class="feed-item feed-item-scroll${active ? " active" : ""}" data-id="${idAttr}">
            <img class="feed-item-thumb feed-item-thumb-lg${hasImage ? " loaded" : ""}" id="thumb-${d.id}" alt=""
              ${hasImage ? `src="${escapeHtml(d.image_url)}"` : ""} loading="lazy"
              onerror="this.classList.remove('loaded')">
            <span class="feed-item-text">
              <span class="feed-item-meta">${outletChipD(d)}<span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</span>
              <span class="feed-item-title feed-item-title-lg">${escapeHtml(title)}</span>
              ${excerpt ? `<span class="feed-item-excerpt feed-item-excerpt-lg">${escapeHtml(excerpt)}</span>` : ""}
              ${discussUrl ? `<span class="feed-item-discuss">See the conversation on Bluesky ↗</span>` : ""}
            </span>
          </button>`;
      }
      const excerpt = (d.excerpt || "").trim().slice(0, 140);
      const hasImage = !!d.image_url;
      return `
        <button class="feed-item feed-item-post${active ? " active" : ""}" data-id="${idAttr}">
          <img class="feed-item-thumb${hasImage ? " loaded" : ""}" id="thumb-${d.id}" alt=""
            ${hasImage ? `src="${escapeHtml(d.image_url)}"` : ""} loading="lazy"
            onerror="this.classList.remove('loaded')">
          <span class="feed-item-text">
            <span class="feed-item-meta">${outletChipD(d)}<span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</span>
            <span class="feed-item-title">${escapeHtml(title)}</span>
            ${excerpt ? `<span class="feed-item-excerpt">${escapeHtml(excerpt)}</span>` : ""}
          </span>
        </button>`;
    }).join("");
    feed.querySelectorAll(".feed-item").forEach(btn => {
      btn.addEventListener("click", () => {
        const d = shown.find(x => String(x.id) === btn.dataset.id);
        if (!d) return;
        selectedDispatch = d;
        renderReaderPane(d, trendingLinks.has(d.link), trendingLinks.get(d.link));
        feed.querySelectorAll(".feed-item").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      });
    });
    feed.insertAdjacentHTML("beforeend", readFootnoteHtml());
  }

  // Trending-on-Bluesky link set, used to badge Read-tab cards, AND now
  // to power Scroll mode's "join the conversation" link — a Map from the
  // dispatch's own article link to the actual Bluesky post that shared
  // it, so Scroll can point at where people are actually talking about a
  // story without ever showing a like/reply count. Fails soft to an
  // empty Map — Bluesky being unreachable should never break the Read
  // tab, it just means no badges/links show.
  // Both Read (trending badges) and Buzz (Trending-on-Bluesky section)
  // independently need the same /api/nerve-center/bluesky data — without
  // this, a reader bouncing between the two tabs pays for the identical
  // network round-trip twice in a row for data that hasn't changed. Short
  // client-side memoization window (well under the server's own cache
  // TTL for this endpoint) so it stays fresh, just not re-fetched on
  // every single tab switch.
  let blueskyPopularCache = null; // { data, fetchedAt }
  const BLUESKY_POPULAR_CACHE_MS = 60 * 1000;
  async function fetchBlueskyPopularCached() {
    if (blueskyPopularCache && Date.now() - blueskyPopularCache.fetchedAt < BLUESKY_POPULAR_CACHE_MS) {
      return blueskyPopularCache.data;
    }
    const data = await api("/api/nerve-center/bluesky");
    blueskyPopularCache = { data, fetchedAt: Date.now() };
    return data;
  }

  async function getTrendingLinks() {
    try {
      const posts = await fetchBlueskyPopularCached();
      const map = new Map();
      (Array.isArray(posts) ? posts : []).forEach(p => { if (p.hasLink && p.link) map.set(p.link, p.blueskyUrl); });
      return map;
    } catch (e) {
      return new Map();
    }
  }

  function renderDispatchCard(d, isTrending, featured, discussUrl, forceMode) {
    const mode = forceMode || getReadDisplay();
    const headlinesOnly = mode === "headlines";
    const title = d.title || d.headline || "";

    // Scroll — every card gets the full-bleed, one-story-at-a-time
    // treatment (not just the first item, unlike the older "featured"
    // idea it's built from). Same data, same reverse-chronological
    // order as Digest — this is presentation only, never a reorder.
    // No like/repost/reply counts anywhere in this card, by design —
    // the only nod to "what's being said" is a plain link to the
    // actual Bluesky post when one exists, never a number.
    if (mode === "scroll") {
      const excerpt = (d.excerpt || "").trim().slice(0, 500);
      const hasImage = !!d.image_url;
      return `
        <div class="card card-scroll">
          ${videoSupportBand(d)}
          <a class="card-link" href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener">
            ${hasImage ? `<div class="card-scroll-media"><img class="card-thumb loaded" id="thumb-${d.id}" src="${escapeHtml(d.is_video ? ytBig(d.image_url) : d.image_url)}"${d.is_video && ytBig(d.image_url) !== d.image_url ? ` data-fb="${escapeHtml(d.image_url)}" onload="if(this.naturalWidth&&this.naturalWidth<=160&&this.dataset.fb&&this.src!==this.dataset.fb){this.src=this.dataset.fb}"` : ""} alt="" loading="lazy" onerror="if(this.dataset.fb&&this.src!==this.dataset.fb){this.src=this.dataset.fb}else{n38DropPicture(this.closest('.card-scroll-media'))}"></div>` : `<img class="card-thumb" id="thumb-${d.id}" alt="" loading="lazy" onerror="this.remove()" style="display:none;">`}
            <div class="card-scroll-body${hasImage ? "" : " card-scroll-body-textonly"}">
              <div class="card-scroll-meta">${outletChipD(d)}<span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</div>
              <div class="card-scroll-title">${newDotHtml(d)}${escapeHtml(title)}</div>
              ${excerpt ? `<div class="card-scroll-excerpt">${escapeHtml(excerpt)}</div>` : ""}
            </div>
          </a>
          ${cardActionsHtml(d, true)}
          ${discussUrl ? `<a class="card-scroll-discuss" href="${escapeHtml(discussUrl)}" target="_blank" rel="noopener">See the conversation on Bluesky ↗</a>` : ""}
        </div>`;
    }

    const excerpt = headlinesOnly ? "" : (d.excerpt || "").trim().slice(0, 280);
    const hasImage = !headlinesOnly && !!d.image_url;
    const bigSrc = (d.is_video && featured) ? ytBig(d.image_url) : d.image_url;
    const fbAttr = (bigSrc && bigSrc !== d.image_url) ? ` data-fb="${escapeHtml(d.image_url)}" onload="if(this.naturalWidth&&this.naturalWidth<=160&&this.dataset.fb&&this.src!==this.dataset.fb){this.src=this.dataset.fb}"` : "";
    const thumb = headlinesOnly ? "" : `<img class="card-thumb${hasImage ? " loaded" : ""}" id="thumb-${d.id}" alt=""
        ${hasImage ? `src="${escapeHtml(bigSrc)}"` : ""}${fbAttr} loading="lazy"
        onerror="if(this.dataset.fb&&this.src!==this.dataset.fb){this.src=this.dataset.fb}else{this.classList.remove('loaded')}">`;

    if (featured) {
      return `
        <div class="card card-featured${headlinesOnly ? " card-headlines-only" : ""}">
          ${videoSupportBand(d)}
          <a class="card-link" href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener">
            ${headlinesOnly ? "" : `<div class="card-featured-media">${thumb}</div>`}
            <div class="card-meta">${outletChipD(d)}<span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</div>
            <div class="card-title">${newDotHtml(d)}${escapeHtml(title)}</div>
            ${excerpt ? `<div class="card-excerpt">${escapeHtml(excerpt)}</div>` : ""}
          </a>
          ${headlinesOnly && !d.is_video ? cardExpandHtml(d) : ""}
          ${cardActionsHtml(d, !headlinesOnly)}
          ${isTrending ? `<button class="buzz-badge">🔥 Trending on Bluesky — see Share</button>` : ""}
        </div>`;
    }

    if (headlinesOnly) {
      return `
        <div class="card card-headlines-only">
          ${videoSupportBand(d)}
          <a class="card-link" href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener">
            <div class="card-meta">${outletChipD(d)}<span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</div>
            <div class="card-title">${newDotHtml(d)}${escapeHtml(title)}</div>
          </a>
          ${d.is_video ? "" : cardExpandHtml(d)}
          ${cardActionsHtml(d)}
          ${isTrending ? `<button class="buzz-badge">🔥 Trending on Bluesky — see Share</button>` : ""}
        </div>`;
    }

    return `
      <div class="card">
        ${videoSupportBand(d)}
        <div class="card-meta">${outletChipD(d)}<span>${relTime(d.date)}</span>${paywallBadgePlaceholder(d.id)}</div>
        <a class="card-link" href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener">
          <div class="card-body">
            <div class="card-text">
              <div class="card-title">${newDotHtml(d)}${escapeHtml(title)}</div>
              ${excerpt ? `<div class="card-excerpt">${escapeHtml(excerpt)}</div>` : ""}
            </div>
            ${thumb}
          </div>
        </a>
        ${cardActionsHtml(d, true)}
        ${isTrending ? `<button class="buzz-badge">🔥 Trending on Bluesky — see Share</button>` : ""}
      </div>`;
  }

  // Fetches thumbnails in batches of 20 (the endpoint's own cap) and pops
  // each image in as it resolves. Only called for dispatches that had no
  // stored image_url to begin with. Fails soft per-item — a dispatch with
  // no og:image, or a failed fetch, just leaves that card text-only.
  async function loadThumbnails(ids) {
    for (let i = 0; i < ids.length; i += 20) {
      const batch = ids.slice(i, i + 20);
      if (batch.length === 0) continue;
      try {
        const map = await api(`/api/dispatches/thumbnails?ids=${batch.join(",")}`);
        Object.entries(map).forEach(([id, url]) => {
          if (!url) return;
          const img = document.getElementById(`thumb-${id}`);
          if (!img) return;
          img.src = url;
          img.addEventListener("load", () => img.classList.add("loaded"));
          img.addEventListener("error", () => img.remove());
        });
      } catch (e) {
        // fail soft — thumbnails are a nice-to-have, never block reading
      }
    }
  }

  // ---------------------------------------------------------------
  // SOURCES — adjust your reading pane / source tiers, manage your
  // Read-tab RSS Pack bar, and (via "+ New RSS Pack") the guided Create flow.
  // Maps to /api/sources, /api/my/spray-bar, /api/mixes,
  // /api/my/custom-sources, /api/spray-suggestions.
  // ---------------------------------------------------------------
  let sourcesRegistryCache = null; // [{outlet, feed_url, ...}] — fetched once, reused by both the registry list and Create's add-a-source matching
  let officialPacksCache = null; // [{slug, name, auto_sync, clone_count}] — every admin-curated official Pack, not just the flagship
  let publicPacksCache = null; // [{slug, name, location_label, clone_count}] — the full public directory, fetched once and filtered client-side by the browse screen's search box
  let browseState = null; // null | { query, loading } — the "Public RSS Packs" browse screen
  let createFlowState = null; // null = not in Create mode

  // Branch/leaf tag picker state lives inside createFlowState. Branches
  // (News/Fun/Work/Local) are never taggable themselves — only leaf topics
  // filed under News/Fun/Work are, and Local uses the existing free-text
  // location field on an RSS Pack instead of a topic tag at all.
  function newCreateFlowState() {
    return {
      name: "", picked: [], suggestions: [], loadingSuggestions: false, addToBar: true, isPublic: false,
      topicIds: [], topicLabels: {}, // id -> display name, for chip rendering without a lookup
      location: "",
      openBranch: null, // 'news' | 'fun' | 'work' | 'local' | null
      branchLeaves: {}, // category -> [{id,name,slug}], cached per branch once loaded
      workQuery: "", workResults: [], workLoading: false,
    };
  }
  let sourceSuggestCache = null; // [{outlet, section}] — the handful shown as "starter packs"
  // Sources tab is two named areas, not a busy dashboard:
  //   YOUR SOURCES  — everything you can build an RSS Pack from, searchable,
  //     each one drills into a detail view (which of your RSS Packs it's
  //     already in) that ends at the same "+ RSS Pack" picker used from a
  //     post — this is the one general way to EDIT an RSS Pack's contents.
  //   EXPAND YOUR MIND — a handful of suggestions plus a door into the
  //     full guided Create flow, for building something brand new.
  // Replaces the earlier "two doors" (Starter packs / Create your own)
  // framing — those two ideas were largely the same thing wearing
  // different clothes; this collapses them into one coherent area.
  let sourcesBrowseFilter = "";
  let sourcesSearchTyping = false;
  let sourcesDetailOutlet = null; // which registry row is expanded
  let sourcesDetailMixes = null;  // cached for-source() result for it

  // ----- RSS Packs shelf: Headlines (starter pack) + your own RSS Packs + New -----
  let myMixesCache = null; // [{slug,name,is_public,is_official,...}], reader's own
  async function loadMyMixes(force) {
    if (!currentUser) { myMixesCache = []; return myMixesCache; }
    if (myMixesCache && !force) return myMixesCache;
    try {
      myMixesCache = await api("/api/my/mixes");
    } catch (e) {
      myMixesCache = [];
    }
    return myMixesCache;
  }

  async function loadSourceSuggestions() {
    if (sourceSuggestCache) return sourceSuggestCache;
    try {
      const suggestions = await api("/api/spray-suggestions?limit=6");
      sourceSuggestCache = Array.isArray(suggestions) ? suggestions : [];
    } catch (e) {
      sourceSuggestCache = [];
    }
    return sourceSuggestCache;
  }

  function renderSpraysShelf(bar, myMixes, officialPacks) {
    const officialTiles = (officialPacks || []).map((p) => {
      const following = (bar?.sprays || []).some(s => s.slug === p.slug);
      return `
        <button class="spray-tile spray-tile-official" data-tile="official" data-slug="${escapeHtml(p.slug)}">
          ${following ? `<span class="spray-tile-badge">Following</span>` : ""}
          <span class="spray-tile-icon">📰</span>
          <span class="spray-tile-name">${escapeHtml(p.name)}</span>
          <span class="spray-tile-meta">${p.auto_sync ? "Starter pack" : "Official"}</span>
        </button>`;
    }).join("");

    const ownTiles = (myMixes || []).filter(m => !m.is_official).map(m => `
      <button class="spray-tile" data-tile="own" data-slug="${escapeHtml(m.slug)}">
        <span class="spray-tile-icon">🗂️</span>
        <span class="spray-tile-name">${escapeHtml(m.name)}</span>
        <span class="spray-tile-meta">${m.is_public ? "Public" : "Private"}</span>
      </button>`).join("");

    const newTile = `
      <button class="spray-tile spray-tile-new" data-tile="new">
        <span class="spray-tile-plus">+</span>
        <span class="spray-tile-name">New RSS Pack</span>
      </button>`;

    return `<div class="spray-shelf">${officialTiles}${ownTiles}${newTile}</div>`;
  }

  function wireSpraysShelf() {
    document.querySelectorAll("[data-tile]").forEach(btn => {
      btn.addEventListener("click", () => {
        const type = btn.dataset.tile;
        if (type === "new") return openCreateFlow();
        if (type === "browse-public") return openBrowsePublicScreen();
        if (type === "official" || type === "own" || type === "public") return openManagePack(btn.dataset.slug);
      });
    });
  }

  // ----- Manage RSS Packs: a full screen within Sources (same "own
  // screen, ‹ Back returns" pattern the guided Create flow already
  // uses), not a bottom sheet. Headlines gets a real follow/unfollow
  // toggle (adds/removes the official RSS Pack from the reader's own
  // Read-toggle bar — a genuine, reversible action) plus "Copy and
  // customize" (creates a brand-new, independently editable RSS Pack
  // pre-filled with whatever Headlines currently carries, since the
  // official RSS Pack itself has no stored source list to edit — it
  // auto-syncs to the live Wire). An owned RSS Pack gets rename,
  // public/private, its source list with add/remove, and its follower
  // (clone) count — this is the one place an RSS Pack's OWN contents get
  // edited, reached by tapping its tile on the shelf. -----
  let manageState = null; // null = not in Manage mode
  // { view: 'headlines' } | { view: 'edit', slug }, plus .data (full
  // GET /api/mixes/:slug response, null while loading) and .loading

  function closeManageScreen() {
    manageState = null;
    renderActiveTab();
  }

  // ----- Browse Public RSS Packs: a searchable directory of every OTHER
  // reader's public Pack (GET /api/mixes is already anonymous-safe — no
  // sign-in required to browse or view one, only to Follow/Clone it).
  // Search is client-side over the one fetched list rather than a new
  // backend query param, since the directory is capped at 60 rows
  // server-side already and this keeps typing instant. -----
  function closeBrowseScreen() {
    browseState = null;
    renderActiveTab();
  }

  async function openBrowsePublicScreen() {
    browseState = { query: "", loading: !publicPacksCache };
    renderBrowseScreen();
    if (!publicPacksCache) {
      try {
        publicPacksCache = await api("/api/mixes?include_official=1");
      } catch (e) {
        publicPacksCache = [];
        toast(e.message || "Couldn't load public RSS Packs.");
      }
      browseState.loading = false;
      renderBrowseScreen();
    }
  }

  function renderBrowseScreen() {
    const main = document.getElementById("main");
    if (!browseState) return;
    main.innerHTML = `
      <div class="source-single-col-screen">
      <button class="btn" id="browseBack" style="margin-bottom:14px;">‹ Back</button>
      <h2 class="manage-screen-title">Top RSS Packs</h2>
      <div class="manage-screen-stat" style="margin-bottom:12px;">Made and shared by other readers — follow one into your Read toggle, or copy it to make it your own.</div>
      <input class="create-flow-input" id="browseSearchInput" placeholder="Search by name or place…" style="margin-bottom:14px;">
      <div id="browseResults"></div>
      </div>`;
    document.getElementById("browseBack").addEventListener("click", closeBrowseScreen);
    const searchInput = document.getElementById("browseSearchInput");
    searchInput.value = browseState.query;
    searchInput.addEventListener("input", debounce(() => {
      browseState.query = searchInput.value;
      renderBrowseResults();
    }, 150));
    if (browseState.loading) {
      document.getElementById("browseResults").innerHTML = stateBlock({ title: "LOADING", body: "Just a moment...", spin: true });
    } else {
      renderBrowseResults();
    }
  }

  function renderBrowseResults() {
    const container = document.getElementById("browseResults");
    if (!container) return;
    const q = browseState.query.trim().toLowerCase();
    const pool = publicPacksCache || [];
    const filtered = q
      ? pool.filter(p => (p.name || "").toLowerCase().includes(q) || (p.location_label || "").toLowerCase().includes(q))
      : pool;
    container.innerHTML = filtered.length === 0
      ? `<div class="card"><div class="card-meta">No public RSS Packs match.</div></div>`
      : filtered.map(p => `
          <button class="card" style="width:100%;text-align:left;display:block;margin-bottom:8px;" data-slug="${escapeHtml(p.slug)}">
            <div class="card-title" style="margin-bottom:2px;">${p.featured ? "⭐ " : ""}${escapeHtml(p.name)}</div>
            <div class="card-meta">${[p.location_label ? escapeHtml(p.location_label) : "", (p.source_count || 0) + " source" + (p.source_count === 1 ? "" : "s")].filter(Boolean).join(" · ")}</div>
          </button>`).join("");
    container.querySelectorAll("[data-slug]").forEach(btn => {
      btn.addEventListener("click", () => openManagePack(btn.dataset.slug));
    });
  }

  async function openManagePack(slug) {
    manageState = { view: "loading", slug, data: null, loading: true };
    renderManageScreen();
    try {
      const data = await api(`/api/mixes/${encodeURIComponent(slug)}`);
      manageState.data = data;
      manageState.view = data.is_owner ? "edit" : (data.auto_sync ? "headlines" : "view");
    } catch (e) {
      manageState.data = null;
      toast(e.message || "Couldn't load that RSS Pack.");
    }
    manageState.loading = false;
    renderManageScreen();
  }

  function renderManageScreen() {
    const main = document.getElementById("main");
    if (!manageState) return;

    if (manageState.loading || !manageState.data) {
      main.innerHTML = `<div class="source-single-col-screen"><button class="btn" id="mgBack" style="margin-bottom:14px;">‹ Back</button>` +
        stateBlock({ title: "LOADING", body: "Just a moment...", spin: true }) + `</div>`;
      document.getElementById("mgBack").addEventListener("click", closeManageScreen);
      return;
    }

    const mix = manageState.data;
    const rssUrl = `${location.origin}/api/mixes/${encodeURIComponent(mix.slug)}/rss`;
    let body;

    if (manageState.view === "headlines") {
      const following = (sprayBarData?.sprays || []).some(s => s.slug === mix.slug);
      body = `
        <div class="manage-screen-head">
          <div class="tile-sheet-badge">Starter pack</div>
          <h2 class="manage-screen-title">${escapeHtml(mix.name)}</h2>
          ${mix.forked_from ? `<div class="manage-screen-stat">Based on <a href="/source/?pack=${encodeURIComponent(mix.forked_from.slug)}">${escapeHtml(mix.forked_from.name)}</a></div>` : ""}
          <div class="manage-screen-stat">${mix.sources.length} sources right now · auto-updates with whatever's live</div>
        </div>
        <div class="tile-sheet-toggle-row">
          <span>In your Read toggle</span>
          <button class="tile-sheet-switch${following ? " on" : ""}" id="mgFollowToggle" role="switch" aria-checked="${following}" aria-label="Follow ${escapeHtml(mix.name)}"></button>
        </div>
        <button class="btn" id="mgCopyBtn" style="width:100%; margin-top:14px;">Copy and customize</button>
        <a href="${rssUrl}" class="tile-sheet-rss" target="_blank" rel="noopener">📡 Subscribe via RSS</a>
        ${packShareButtonHtml(mix)}`;
    } else if (manageState.view === "view") {
      // Read-only: an official (but non-auto-sync) Pack, or any public Pack
      // made by another reader. No edit controls — Follow (add to your own
      // Read toggle, reversible) and Clone (copy it into your own account
      // to actually customize) cover "take it whole or pick-and-choose".
      const following = (sprayBarData?.sprays || []).some(s => s.slug === mix.slug);
      const sourcesHtml = (mix.sources || []).map(s => `
        <span class="tile-sheet-chip">${escapeHtml(s.outlet || s.name || "Custom source")}${s.is_corporate ? `<span class="source-corporate-mark" title="${escapeHtml(s.parent_company || "Corporate/conglomerate-owned")}">*</span>` : ""}</span>`).join("");
      body = `
        <div class="manage-screen-head">
          ${mix.curator ? `<div class="tile-sheet-badge">By ${escapeHtml(mix.curator)}</div>` : mix.is_official ? `<div class="tile-sheet-badge">Official</div>` : ""}
          <h2 class="manage-screen-title">${escapeHtml(mix.name)}</h2>
          <div class="manage-screen-stat">${mix.sources.length} source${mix.sources.length === 1 ? "" : "s"}${mix.location_label ? " · " + escapeHtml(mix.location_label) : ""}</div>
        </div>
        <div class="manage-screen-field">
          <div class="create-flow-label">Sources</div>
          <div class="tile-sheet-sources">${sourcesHtml}</div>
        </div>
        <div class="tile-sheet-toggle-row">
          <span>In your Read toggle</span>
          <button class="tile-sheet-switch${following ? " on" : ""}" id="mgFollowToggle" role="switch" aria-checked="${following}" aria-label="Follow ${escapeHtml(mix.name)}"></button>
        </div>
        <button class="btn" id="mgCopyBtn" style="width:100%; margin-top:14px;">Copy and customize</button>
        <a href="${rssUrl}" class="tile-sheet-rss" target="_blank" rel="noopener">📡 Subscribe via RSS</a>
        ${packShareButtonHtml(mix)}`;
    } else {
      const sourcesHtml = (mix.sources || []).map(s => `
        <span class="tile-sheet-chip">
          ${escapeHtml(s.outlet || s.name || "Custom source")}${s.is_corporate ? `<span class="source-corporate-mark" title="${escapeHtml(s.parent_company || "Corporate/conglomerate-owned")}">*</span>` : ""}
          <span class="tile-sheet-chip-x" data-remove-outlet="${escapeHtml(s.outlet || "")}" data-remove-custom="${s.custom_source_id || ""}">×</span>
        </span>`).join("");
      const ownedFollowing = (sprayBarData?.sprays || []).some(sp => sp.slug === mix.slug);
      body = `
        <div class="manage-screen-head">
          <h2 class="manage-screen-title">${escapeHtml(mix.name)}</h2>
          <div class="manage-screen-stat">${mix.sources.length} source${mix.sources.length === 1 ? "" : "s"}</div>
        </div>
        ${mix.admin_hidden ? `
        <div class="manage-screen-hidden-notice">
          <span>🔒</span>
          <span><strong>Hidden by a moderator.</strong> This Pack is unlisted from the public directory and can't be found or cloned by other readers right now. You can still see and edit it here.</span>
        </div>` : ""}
        <div class="manage-screen-field">
          <div class="create-flow-label">Name</div>
          <input class="create-flow-input" id="mgRenameInput" value="${escapeHtml(mix.name)}" maxlength="80">
        </div>
        <div class="tile-sheet-toggle-row">
          <span>Public</span>
          <button class="tile-sheet-switch${mix.is_public ? " on" : ""}" id="mgVisibilityToggle" role="switch" aria-checked="${mix.is_public}" aria-label="Make this RSS Pack public"></button>
        </div>
        <div class="tile-sheet-toggle-row">
          <span>In your Read toggle</span>
          <button class="tile-sheet-switch${ownedFollowing ? " on" : ""}" id="mgFollowToggle" role="switch" aria-checked="${ownedFollowing}" aria-label="Show ${escapeHtml(mix.name)} as a pill on Read"></button>
        </div>
        <div class="manage-screen-field">
          <div class="create-flow-label">Byline (optional)</div>
          <input class="create-flow-input" id="mgBylineInput" value="${escapeHtml(mix.byline || "")}" maxlength="40" placeholder="Anonymous">
          <div class="manage-screen-stat" style="margin-top:6px;">Shown as "Curated by …" on your Pack page and share card while the Pack is public. Leave it blank to stay anonymous.</div>
        </div>
        <div class="manage-screen-field">
          <div class="create-flow-label">Description (optional)</div>
          <textarea class="create-flow-input" id="mgDescInput" maxlength="200" rows="2" placeholder="One or two sentences on what this Pack is for">${escapeHtml(mix.description || "")}</textarea>
          <div class="manage-screen-stat" style="margin-top:6px;">Shown under the name on your Pack page and in the link preview while the Pack is public.</div>
        </div>
        <div class="manage-screen-field">
          <div class="create-flow-label">Sources</div>
          <div class="tile-sheet-sources">${sourcesHtml}</div>
          <input class="create-flow-input" id="mgAddSourceInput" placeholder="Search sources to add…" style="margin-top:10px;">
          <div id="mgAddSourceResults"></div>
        </div>
        <button class="btn primary" id="mgSaveBtn" style="width:100%; margin-top:14px;">Save</button>
        <a href="${rssUrl}" class="tile-sheet-rss" target="_blank" rel="noopener">📡 Subscribe via RSS</a>
        ${packShareButtonHtml(mix)}
        <button class="tile-sheet-delete" id="mgDeleteBtn">Delete this RSS Pack</button>`;
    }

    main.innerHTML = `<div class="source-single-col-screen"><button class="btn" id="mgBack" style="margin-bottom:14px;">‹ Back</button>` + body + `</div>`;
    document.getElementById("mgBack").addEventListener("click", closeManageScreen);
    wirePackShareButton(main, mix);

    if (manageState.view === "headlines" || manageState.view === "view") {
      document.getElementById("mgFollowToggle").addEventListener("click", () => toggleFollowPack(mix.slug));
      document.getElementById("mgCopyBtn").addEventListener("click", () => cloneAndEditPack(mix));
    } else {
      wireManageEdit(mix);
      const ft = document.getElementById("mgFollowToggle");
      if (ft) ft.addEventListener("click", () => toggleFollowPack(mix.slug));
    }
  }

  async function toggleFollowPack(slug) {
    const btn = document.getElementById("mgFollowToggle");
    const following = btn.classList.contains("on");
    btn.disabled = true;
    try {
      if (following) {
        await api(`/api/my/spray-bar/${encodeURIComponent(slug)}`, { method: "DELETE" });
      } else {
        await api("/api/my/spray-bar/add", { method: "POST", body: JSON.stringify({ slug }) });
      }
      await loadSprayBar(true);
      renderManageScreen();
      toast(following ? "Removed from your Read toggle." : "Added to your Read toggle.");
    } catch (e) {
      toast(e.message || "Couldn't update that.");
    } finally {
      btn.disabled = false;
    }
  }

  async function cloneAndEditPack(mix) {
    const btn = document.getElementById("mgCopyBtn");
    btn.disabled = true;
    btn.textContent = "Copying…";
    try {
      const sources = mix.sources.map(s => ({ source_type: s.source_type, outlet: s.outlet, custom_source_id: s.custom_source_id || null }));
      const created = await api("/api/mixes", {
        method: "POST",
        body: JSON.stringify({ name: `My ${mix.name} (copy)`, sources, is_public: false, forked_from: mix.slug }),
      });
      await loadMyMixes(true);
      toast(`Created "${created.name}" — now yours to edit.`);
      openManagePack(created.slug);
    } catch (e) {
      toast(e.message || "Couldn't copy that RSS Pack.");
      btn.disabled = false;
      btn.textContent = "Copy and customize";
    }
  }

  function wireManageEdit(mix) {
    document.querySelectorAll("[data-remove-outlet], [data-remove-custom]").forEach(chip => {
      chip.addEventListener("click", async () => {
        const outlet = chip.dataset.removeOutlet;
        const customId = chip.dataset.removeCustom;
        try {
          const body = customId
            ? { source_type: "custom", custom_source_id: Number(customId) }
            : { source_type: "admin_outlet", outlet };
          await api(`/api/my/mixes/${encodeURIComponent(mix.slug)}/toggle-source`, { method: "POST", body: JSON.stringify(body) });
          await openManagePack(mix.slug); // refetch + re-render
        } catch (e) {
          toast(e.message || "Couldn't remove that source — an RSS Pack needs at least one.");
        }
      });
    });

    const addInput = document.getElementById("mgAddSourceInput");
    const results = document.getElementById("mgAddSourceResults");
    if (addInput) {
      addInput.addEventListener("input", debounce(() => {
        const q = addInput.value.trim().toLowerCase();
        const already = new Set((mix.sources || []).map(s => s.outlet).filter(Boolean));
        const pool = sourcesRegistryCache || [];
        const matches = q
          ? pool.filter(s => !already.has(s.outlet) && (s.outlet || "").toLowerCase().includes(q)).slice(0, 6)
          : [];
        results.innerHTML = matches.map(s => `<button class="tile-sheet-add-row" data-add-outlet="${escapeHtml(s.outlet)}">+ ${escapeHtml(s.outlet)}</button>`).join("");
        results.querySelectorAll("[data-add-outlet]").forEach(b => {
          b.addEventListener("click", async () => {
            try {
              await api(`/api/my/mixes/${encodeURIComponent(mix.slug)}/toggle-source`, {
                method: "POST",
                body: JSON.stringify({ source_type: "admin_outlet", outlet: b.dataset.addOutlet }),
              });
              await openManagePack(mix.slug);
            } catch (e) {
              toast(e.message || "Couldn't add that source.");
            }
          });
        });
      }, 200));
    }

    document.getElementById("mgSaveBtn").addEventListener("click", async () => {
      const name = (document.getElementById("mgRenameInput").value || "").trim();
      if (!name) { toast("Name your RSS Pack first."); return; }
      const isPublic = document.getElementById("mgVisibilityToggle").classList.contains("on");
      try {
        await api(`/api/mixes/${encodeURIComponent(mix.slug)}`, {
          method: "PUT",
          body: JSON.stringify({ name, is_public: isPublic, byline: (document.getElementById("mgBylineInput")?.value || "").trim(), description: (document.getElementById("mgDescInput")?.value || "").trim() }),
        });
        await loadMyMixes(true);
        toast("Saved.");
        closeManageScreen();
      } catch (e) {
        toast(e.message || "Couldn't save that RSS Pack.");
      }
    });

    const visToggle = document.getElementById("mgVisibilityToggle");
    if (visToggle) visToggle.addEventListener("click", () => visToggle.classList.toggle("on"));

    document.getElementById("mgDeleteBtn").addEventListener("click", async () => {
      if (!confirm(`Delete "${mix.name}"? This can't be undone — anyone who's pinned it will lose it too.`)) return;
      try {
        await api(`/api/mixes/${encodeURIComponent(mix.slug)}`, { method: "DELETE" });
        await loadMyMixes(true);
        await loadSprayBar(true);
        toast("RSS Pack deleted.");
        closeManageScreen();
      } catch (e) {
        toast(e.message || "Couldn't delete that RSS Pack.");
      }
    });
  }


  // ---------------------------------------------------------------
  // YOUR PACKS (phones) — one list behind the pill row. Always-on Packs are the
  // pills on Read, in order; Other Packs are not on Read, one switch brings one
  // back; Build More holds the ways to add. Switching a pill off hides the pill
  // only: the Pack stays, and All is unchanged. Desktop keeps the older Feeds
  // screen for now.
  // ---------------------------------------------------------------
  let yourPacksAddOpen = false;
  let yourPacksShowAllOther = false;
  let yourPacksBusy = false;
  let yourPacksHintTimer = null;
  const YP_HINTS = ["Detroit", "climate", "public media", "baseball cards"];

  function ypGripSvg() {
    return '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M1 3h12M1 7h12M1 11h12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  }

  async function renderYourPacksScreen(quiet) {
    const main = document.getElementById("main");
    if (!main) return;
    const scrollY = window.scrollY;
    if (yourPacksHintTimer) { clearInterval(yourPacksHintTimer); yourPacksHintTimer = null; }
    if (!quiet) {
      main.innerHTML = `<div class="source-single-col-screen yp-screen">` + stateBlock({ title: "LOADING YOUR PACKS", body: "Just a moment...", spin: true }) + `</div>`;
    }
    let bar, mine, official;
    try {
      [bar, mine, official] = await Promise.all([
        loadSprayBar(),
        loadMyMixes(),
        officialPacksCache || api("/api/mixes/official"),
      ]);
    } catch (e) {
      if (activeTab !== "sources") return;
      main.innerHTML = `<div class="source-single-col-screen yp-screen"><div class="sources-back-row"><button class="btn" id="ypDone" type="button">\u2039 You</button><span class="sources-back-title">Your Packs</span></div><div class="card"><div class="card-meta">Couldn't load your Packs. Try again in a moment.</div></div></div>`;
      document.getElementById("ypDone")?.addEventListener("click", () => switchTab("you"));
      return;
    }
    if (activeTab !== "sources" || manageState || createFlowState || browseState || yourFeedState) return; // the reader moved on while this loaded
    officialPacksCache = Array.isArray(official) ? official : [];
    const hidden = readHiddenPills();
    const newsSlug = bar.news.slug;
    const onBar = new Set(bar.sprays.map(s => s.slug));
    const always = [{ kind: "all", name: "All" }];
    if (!hidden.includes("__news")) always.push({ kind: "news", slug: newsSlug, name: sprayDisplayName(newsSlug, bar.news.name) || "News" });
    if (!hidden.includes("__bluesky")) always.push({ kind: "bluesky", name: "Best of Bluesky" });
    bar.sprays.forEach((s, i) => always.push({ kind: "pack", slug: s.slug, name: sprayDisplayName(s.slug, s.name), idx: i }));

    const other = [];
    if (hidden.includes("__news")) other.push({ kind: "news", slug: newsSlug, name: sprayDisplayName(newsSlug, bar.news.name) || "News", note: "Hidden on this device" });
    if (hidden.includes("__bluesky")) other.push({ kind: "bluesky", name: "Best of Bluesky", note: "Hidden on this device" });
    const seen = new Set([newsSlug]);
    (Array.isArray(mine) ? mine : []).forEach(m => { if (m && m.slug && !onBar.has(m.slug) && !seen.has(m.slug)) { seen.add(m.slug); other.push({ kind: "pack", slug: m.slug, name: sprayDisplayName(m.slug, m.name), note: m.is_my_feed ? "Your copy of Headlines" : "" }); } });
    officialPacksCache.forEach(m => { if (m && m.slug && !onBar.has(m.slug) && !seen.has(m.slug)) { seen.add(m.slug); other.push({ kind: "pack", slug: m.slug, name: sprayDisplayName(m.slug, m.name), note: "" }); } });
    const otherShown = yourPacksShowAllOther ? other : other.slice(0, 8);

    const row = (r, isOn) => {
      const canMove = isOn && r.kind === "pack";
      const arrows = canMove ? `<span class="yp-move"><button type="button" class="yp-arrow" data-act="up" aria-label="Move ${escapeHtml(r.name)} up" ${r.idx === 0 ? "disabled" : ""}>\u2191</button><button type="button" class="yp-arrow" data-act="down" aria-label="Move ${escapeHtml(r.name)} down" ${r.idx === bar.sprays.length - 1 ? "disabled" : ""}>\u2193</button></span>` : `<span class="yp-move"></span>`;
      if (r.kind === "all") {
        return `<div class="yp-row yp-fixed"><span class="yp-grip"></span><span class="yp-name">All<span class="yp-note">Always first</span></span></div>`;
      }
      return `<div class="yp-row" data-kind="${r.kind}" data-slug="${escapeHtml(r.slug || "")}" data-name="${escapeHtml(r.name)}">
        <span class="yp-grip">${canMove ? ypGripSvg() : ""}</span>
        <span class="yp-name">${escapeHtml(r.name)}${r.note ? `<span class="yp-note">${escapeHtml(r.note)}</span>` : ""}</span>
        ${arrows}
        <button type="button" class="yp-switch${isOn ? " on" : ""}" role="switch" aria-checked="${isOn}" data-act="toggle" aria-label="Show ${escapeHtml(r.name)} pill on Read"></button>
      </div>`;
    };

    main.innerHTML = `
      <div class="source-single-col-screen yp-screen">
        <div class="yp-head"><span class="yp-title">Your Packs</span><button class="yp-done" id="ypDone" type="button">Done</button></div>
        <div class="yp-section">
          <h2 class="yp-h">Your Always-on Packs</h2>
          <p class="yp-sub">These are the pills on Read, in this order. Switch one off and only the pill goes. The Pack stays.</p>
          <div class="yp-list">${always.map(r => row(r, true)).join("")}</div>
        </div>
        <div class="yp-section">
          <h2 class="yp-h">Your Other Packs</h2>
          <p class="yp-sub">Not on Read. One switch brings one back.</p>
          ${other.length ? `<div class="yp-list">${otherShown.map(r => row(r, false)).join("")}</div>${other.length > otherShown.length ? `<button type="button" class="yp-link" id="ypMoreOther">Show ${other.length - otherShown.length} more</button>` : ""}` : `<div class="yp-empty">Every Pack you have is on Read.</div>`}
        </div>
        <div class="yp-section">
          <h2 class="yp-h">Build More</h2>
          <form class="yp-search" id="ypSearchForm" role="search"><input type="search" id="ypSearch" enterkeyhint="search" autocomplete="off" aria-label="Search Packs" placeholder="${escapeHtml(YP_HINTS[0])}"></form>
          <p class="yp-sub">Examples change as you wait. They are examples, never rankings.</p>
          <div class="yp-list">
            <button type="button" class="yp-build" data-build="create"><span>Make a new Pack</span><em>\u203a</em></button>
            <button type="button" class="yp-build" data-build="site"><span>Add any site</span><em>${yourPacksAddOpen ? "\u2212" : "+"}</em></button>
            ${yourPacksAddOpen ? `<div class="yp-addbox"><p class="yp-sub" style="margin:0 0 8px;">Paste a site's address. SOURCE! finds the source and checks it loads.</p><div class="yp-addrow"><input type="text" id="quickAddFeedInput" inputmode="url" autocapitalize="off" autocorrect="off" placeholder="Paste a site's address" aria-label="Site address"><button class="btn primary" id="quickAddFeedBtn" type="button">Add</button></div></div>` : ""}
            <button type="button" class="yp-build" data-build="import"><span>Bring your sources</span><em>\u203a</em></button>
            <button type="button" class="yp-build" data-build="follow"><span>Packs to follow</span><em>\u203a</em></button>
          </div>
        </div>
      </div>`;
    window.scrollTo(0, quiet ? scrollY : 0);
    wireYourPacks(bar);
  }

  function ypLeaveHiddenLens(key) {
    if (activeSprayKeys.has(key)) {
      activeSprayKeys.delete(key);
      if (activeSprayKeys.size === 0) activeSprayKeys.add("all");
      persistActiveSprayKeys();
    }
  }

  async function ypToggleRow(kind, slug, name, wasOn) {
    if (yourPacksBusy) return;
    // News and Best of Bluesky: hidden on this device only, signed in or not.
    if (kind === "news" || kind === "bluesky") {
      const k = kind === "news" ? "__news" : "__bluesky";
      const list = readHiddenPills().filter(x => x !== k);
      if (wasOn) { list.push(k); ypLeaveHiddenLens(kind === "news" ? slug : "__bluesky"); }
      writeHiddenPills(list);
      toast(wasOn ? `${name} is off Read on this device. It is still in Your Other Packs.` : `${name} is back on Read.`);
      renderYourPacksScreen(true);
      return;
    }
    if (!requireSignIn("Sign in to change your Packs.", () => ypToggleRow(kind, slug, name, wasOn))) return;
    yourPacksBusy = true;
    try {
      if (wasOn) {
        ypLeaveHiddenLens(slug);
        await api(`/api/my/spray-bar/${encodeURIComponent(slug)}`, { method: "DELETE" });
        toast(`${name} is off Read. The Pack is still here.`);
      } else {
        await api("/api/my/spray-bar/add", { method: "POST", body: JSON.stringify({ slug }) });
        toast(`Added ${name} to Read.`);
      }
      await loadSprayBar(true);
    } catch (e) {
      toast(e.message || "Couldn't change that Pack.");
    } finally {
      yourPacksBusy = false;
    }
    renderYourPacksScreen(true);
  }

  async function ypMoveRow(slug, dir, bar) {
    if (yourPacksBusy) return;
    if (!requireSignIn("Sign in to change your Packs.", null)) return;
    const slugs = bar.sprays.map(s => s.slug);
    const i = slugs.indexOf(slug);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= slugs.length) return;
    [slugs[i], slugs[j]] = [slugs[j], slugs[i]];
    yourPacksBusy = true;
    try {
      await api("/api/my/spray-bar", { method: "POST", body: JSON.stringify({ sprays: slugs }) });
      await loadSprayBar(true);
    } catch (e) {
      toast(e.message || "Couldn't reorder your Packs.");
    } finally {
      yourPacksBusy = false;
    }
    renderYourPacksScreen(true);
  }

  function wireYourPacks(bar) {
    const root = document.querySelector(".yp-screen");
    if (!root) return;
    root.querySelector("#ypDone")?.addEventListener("click", () => switchTab("you"));
    root.querySelector("#ypMoreOther")?.addEventListener("click", () => { yourPacksShowAllOther = true; renderYourPacksScreen(true); });
    root.addEventListener("click", (e) => {
      const act = e.target.closest("[data-act]");
      const rowEl = e.target.closest(".yp-row[data-kind]");
      if (act && rowEl) {
        const kind = rowEl.dataset.kind, slug = rowEl.dataset.slug, name = rowEl.dataset.name;
        if (act.dataset.act === "toggle") ypToggleRow(kind, slug, name, act.getAttribute("aria-checked") === "true");
        else if (act.dataset.act === "up" || act.dataset.act === "down") ypMoveRow(slug, act.dataset.act, bar);
        return;
      }
      const b = e.target.closest("[data-build]");
      if (!b) return;
      const what = b.dataset.build;
      if (what === "create") openCreateFlow();
      else if (what === "import") openImportSheet();
      else if (what === "follow") openPublicPackPicker();
      else if (what === "site") { yourPacksAddOpen = !yourPacksAddOpen; renderYourPacksScreen(true); }
    });
    const addInput = root.querySelector("#quickAddFeedInput");
    const addBtn = root.querySelector("#quickAddFeedBtn");
    if (addInput && addBtn) {
      const submitAdd = () => { if (!requireSignIn("Sign in to add a site.", null)) return; quickAddFeed(addInput, addBtn); };
      addBtn.addEventListener("click", submitAdd);
      addInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submitAdd(); } });
    }
    // Search opens the Packs store with the words filled in. Placeholder examples rotate until typing starts.
    const input = root.querySelector("#ypSearch");
    const form = root.querySelector("#ypSearchForm");
    if (form && input) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const q = input.value.trim();
        input.blur();
        if (!q) return;
        await openPublicPackPicker();
        const si = document.getElementById("publicPackPickerSearch");
        if (si && publicPackPickerState) { si.value = q; publicPackPickerState.query = q; renderPublicPackPickerResults(false); }
      });
      let h = 0;
      yourPacksHintTimer = setInterval(() => {
        if (!document.getElementById("ypSearch")) { clearInterval(yourPacksHintTimer); yourPacksHintTimer = null; return; }
        if (input.value) return;
        h = (h + 1) % YP_HINTS.length;
        input.placeholder = YP_HINTS[h];
      }, 3500);
    }
  }

  async function renderSources() {
    if (yourFeedState) return renderYourFeedScreen();
    if (manageState) return renderManageScreen();
    if (createFlowState) return renderCreateFlow();
    if (browseState) return renderBrowseScreen();
    if (getLayoutMode() !== "desktop") return renderYourPacksScreen(false);

    const main = document.getElementById("main");
    main.innerHTML = stateBlock({ title: "LOADING SOURCE LIST", body: "Querying the registry...", spin: true });
    try {
      const [sources, bar, suggestions, myMixes, officialPacks, publicPacks] = await Promise.all([
        sourcesRegistryCache || api("/api/sources"),
        loadSprayBar(),
        loadSourceSuggestions(),
        loadMyMixes(),
        officialPacksCache || api("/api/mixes/official"),
        publicPacksCache || api("/api/mixes?include_official=1"),
      ]);
      // Sources is for building RSS Packs out of Organizations — Individuals (Bluesky-only
      // people) don't produce dispatch items on their own and belong to Buzz, not here.
      // Filter on feed_type, not feed_url presence — an Organization can have no RSS
      // (e.g. Degenerate Art, YouTube-only) and still belong here.
      sourcesRegistryCache = (Array.isArray(sources) ? sources : []).filter(s => s.feed_type !== "journalist");
      const orgSources = sourcesRegistryCache;
      officialPacksCache = Array.isArray(officialPacks) ? officialPacks : [];
      publicPacksCache = Array.isArray(publicPacks) ? publicPacks : [];

      // Sources tab is split into two conceptual groups, laid out side by
      // side on desktop (.sources-two-col in source.css) and stacked in
      // source order on mobile (no columns there — mobile is single-
      // column by definition):
      //   LEFT  = "Collections" — RSS Packs you build, browse, reorder
      //   RIGHT = "Individual sources" — add one directly, browse the
      //           registry, get suggestions
      // Previously this was one long linear stack. On desktop that
      // linear markup was silently getting auto-placed into #main's
      // generic Sources/Buzz masonry grid (each top-level section
      // landing in alternating columns instead of stacking), producing
      // real visual overlap. Splitting it into two EXPLICIT, deliberately
      // designed columns (rather than just forcing single-column) fixes
      // that bug and puts the desktop width to actual use.

      // ----- LEFT: the RSS Packs shelf — the front door. All official
      // Packs pinned first (each with its own follow/unfollow toggle,
      // generalized so there can be more than just the one flagship),
      // then the reader's own RSS Packs, then a "+ New RSS Pack" tile. Tapping
      // any tile opens the SAME detail sheet shape, just with different
      // contents — one interaction pattern for everything. -----
      let leftHtml = `
        <div class="sources-area-head">
          <div class="sources-area-rule"></div>
          <div class="sources-area-title">Your RSS Packs</div>
          <div class="sources-area-sub">An RSS Pack is a bundle of outlets you follow together. Tap any tile to follow, edit, or build something new.</div>
        </div>`;
      leftHtml += renderSpraysShelf(bar, myMixes, officialPacksCache);

      // ----- LEFT: Public RSS Packs — made and shared by OTHER
      // readers. Fully browsable/searchable with no account required
      // (GET /api/mixes is already anonymous-safe), distinct from the
      // Official row above and from "Your RSS Packs" (private by
      // default). A small teaser here, "Browse all" opens the full
      // searchable screen. -----
      const teaser = publicPacksCache.slice(0, 3);
      leftHtml += `
        <div class="sources-area-head" style="margin-top:28px;">
          <div class="sources-area-rule"></div>
          <div class="sources-area-title">Top RSS Packs</div>
          <div class="sources-area-sub">Made and shared by other readers.</div>
        </div>`;
      if (teaser.length > 0) {
        leftHtml += `<div class="spray-shelf">` + teaser.map(p => `
            <button class="spray-tile" data-tile="public" data-slug="${escapeHtml(p.slug)}">
              <span class="spray-tile-icon">${p.featured ? "⭐" : "🌐"}</span>
              <span class="spray-tile-name">${escapeHtml(p.name)}</span>
              <span class="spray-tile-meta">${p.source_count || 0} source${p.source_count === 1 ? "" : "s"}</span>
            </button>`).join("") + `
            <button class="spray-tile spray-tile-new" data-tile="browse-public">
              <span class="spray-tile-plus">🔎</span>
              <span class="spray-tile-name">Browse all</span>
            </button>
          </div>`;
      } else {
        leftHtml += `<button class="btn" id="browsePublicBtn" style="width:100%;">Browse RSS Packs from other readers</button>`;
      }

      // ----- LEFT: reordering your Read toggle (which RSS Packs show up as
      // pills, and in what order) is about managing Packs, same as the
      // shelf above — belongs in the same column, not with individual
      // sources. -----
      if (currentUser) {
        leftHtml += `<div class="section-label" style="margin-top:28px;">Reading order</div>` + renderYourSpraysSection(bar);
      } else {
        leftHtml += `<p class="sources-signin-hint">Sign in (on the You tab) to save and organize your own Packs.</p>`;
      }

      // ----- RIGHT: quick "Add a feed" — a fast, Pack-free path to add a
      // single custom RSS URL. POST /api/my/custom-sources has existed
      // since Super RSS Reader Session 1 and works standalone, but the
      // only UI that ever called it was buried inside the guided
      // Create-a-RSS Pack flow (name it, pick a topic, add sources, save).
      // Someone who already knows exactly which feed they want shouldn't
      // have to build a whole Pack around it first — this box adds it
      // directly to their reading list (custom sources already blend
      // into the unfiltered wire automatically) and offers the RSS Pack
      // picker as an optional next step, not a required one. Lives in
      // the RIGHT column, not the left — despite the name, this isn't a
      // Packs action, it's an individual-source action (see the box's
      // own copy: "no RSS Pack required"), grouped with Your Sources
      // below for the same reason. -----
      let rightHtml = `
        <div class="sources-area-head">
          <div class="sources-area-rule"></div>
          <div class="sources-area-title">Add a Feed</div>
          <div class="sources-area-sub">Paste a site, article, or feed URL — we'll find the RSS feed. It starts showing up in your reading list right away, no RSS Pack required.</div>
        </div>`;
      if (currentUser) {
        rightHtml += `
          <div class="quick-add-feed-row">
            <input type="text" class="create-flow-input" id="quickAddFeedInput" placeholder="https://example.com" style="flex:1;">
            <button class="btn primary" id="quickAddFeedBtn">+ Add</button>
          </div>`;
        rightHtml += `
          <div class="opml-import">
            <div class="opml-title">Bring your feeds from another reader</div>
            <div class="opml-sub">Export an OPML file from Feedly, Inoreader, NetNewsWire or another reader, then choose it here. Folders become private RSS Packs.</div>
            <button class="btn" id="opmlImportBtn" type="button">Choose OPML file</button>
            <input type="file" id="opmlFile" accept=".opml,.xml,text/xml,application/xml,text/x-opml" hidden>
          </div>`;
      } else {
        rightHtml += `<p class="sources-signin-hint">Sign in (on the You tab) to add your own RSS feeds.</p>
          <div class="opml-import">
            <div class="opml-title">Bring your feeds from another reader</div>
            <div class="opml-sub">Export an OPML file from Feedly, Inoreader, NetNewsWire or another reader. You'll sign in first, then choose the file.</div>
            <button class="btn" id="opmlImportSignedOutBtn" type="button">Import from another reader</button>
          </div>`;
      }

      // ----- RIGHT: registry browsing. On desktop this list gets a
      // capped height with internal scroll (.sources-browse-list in
      // source.css) since the sidebar shouldn't grow to match a
      // 150+-outlet registry — mobile keeps showing the full list
      // inline, unchanged. -----
      rightHtml += `<div class="sources-area-head" style="margin-top:28px;">
          <div class="sources-area-rule"></div>
          <div class="sources-area-title">Your Feeds</div>
          <div class="sources-area-sub">Everything you can build an RSS Pack from. Tap one to see where it already lives. <span class="source-corporate-mark">*</span> = corporate/conglomerate-owned — hover for the parent company.</div>
        </div>`;
      rightHtml += `<div class="section-label" style="margin-top:8px;">All feeds (${orgSources.length})</div>`;
      rightHtml += `<input class="create-flow-input" id="sourcesBrowseSearch" placeholder="Search sources..." value="${escapeHtml(sourcesBrowseFilter)}" style="margin:8px 0 10px;">`;

      const filtered = sourcesBrowseFilter
        ? orgSources.filter(s => (s.outlet || s.name || "").toLowerCase().includes(sourcesBrowseFilter.toLowerCase()))
        : orgSources;

      rightHtml += filtered.length === 0
        ? `<div class="card"><div class="card-meta">No sources match.</div></div>`
        : `<div class="card sources-browse-list" style="padding:0;">` + filtered.map((s, i) => renderSourceRow(s, i > 0)).join("") + `</div>`;

      // ----- RIGHT: Expand Your Mind -----
      rightHtml += `
        <div class="sources-area-head" style="margin-top:28px;">
          <div class="sources-area-rule"></div>
          <div class="sources-area-title">Expand Your Mind</div>
          <div class="sources-area-sub">A few you might like — tap one to add it to an RSS Pack, or start something brand new.</div>
        </div>`;

      if (suggestions.length > 0) {
        rightHtml += `<div class="source-suggest-grid">${suggestions.map(s => `
            <button class="source-suggest-pill" data-outlet="${escapeHtml(s.outlet)}">
              ${escapeHtml(s.outlet)}${s.section ? `<span class="source-suggest-sub">${escapeHtml(s.section)}</span>` : ""}
            </button>`).join("")}
          </div>`;
      }
      rightHtml += `<button class="btn" id="startNewSprayBtn" style="margin-top:14px;width:100%;">+ Start a brand-new RSS Pack</button>`;

      main.innerHTML = `
        <div class="sources-two-col">
          <div class="sources-back-row"><button class="btn" id="sourcesBackToYou" type="button">‹ You</button><span class="sources-back-title">Feeds</span></div>
          <div class="sources-col-left">${leftHtml}</div>
          <div class="sources-col-right">${rightHtml}</div>
        </div>`;

      document.getElementById("sourcesBackToYou")?.addEventListener("click", () => switchTab("you"));
      wireSpraysShelf();
      wireQuickAddFeed();
    wireOpmlImport();
    const opmlOut = document.getElementById("opmlImportSignedOutBtn");
    if (opmlOut) opmlOut.addEventListener("click", () => openImportSheet());
      wireYourSpraysSection();
      wireSourcesArea1();

      const browsePublicBtn = document.getElementById("browsePublicBtn");
      if (browsePublicBtn) browsePublicBtn.addEventListener("click", openBrowsePublicScreen);

      main.querySelectorAll(".source-suggest-pill").forEach(btn => {
        btn.addEventListener("click", () => openSprayPicker({ source_type: "admin_outlet", outlet: btn.dataset.outlet, label: btn.dataset.outlet }));
      });
      document.getElementById("startNewSprayBtn").addEventListener("click", openCreateFlow);
    } catch (e) {
      main.innerHTML = stateBlock({ glyph: "!", title: "REGISTRY UNREACHABLE", body: e.message || "Could not load sources." });
    }
  }

  // ----- OPML import: bring feeds from another reader -----
  function parseOpml(text) {
    const doc = new DOMParser().parseFromString(text, "text/xml");
    if (doc.querySelector("parsererror") || !doc.documentElement || doc.documentElement.tagName.toLowerCase() !== "opml") return null;
    const feeds = [];
    const seen = new Set();
    const label = (n) => (n.getAttribute("text") || n.getAttribute("title") || "").trim();
    const walk = (node, folder) => {
      for (const child of Array.from(node.children)) {
        if (child.tagName.toLowerCase() !== "outline") continue;
        const url = (child.getAttribute("xmlUrl") || child.getAttribute("xmlurl") || "").trim();
        if (url) {
          if (!seen.has(url) && feeds.length < 300) { seen.add(url); feeds.push({ title: label(child), url, folder }); }
        } else {
          walk(child, label(child) || folder);
        }
      }
    };
    const body = doc.querySelector("body");
    if (body) walk(body, "");
    return feeds;
  }
  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ""));
      r.onerror = () => reject(new Error("Couldn't read that file."));
      r.readAsText(file);
    });
  }
  async function runOpmlImport(feeds, onProgress) {
    const results = [];
    for (let i = 0; i < feeds.length; i += 10) {
      const batch = feeds.slice(i, i + 10);
      onProgress(Math.min(i + 10, feeds.length), feeds.length);
      try {
        const r = await api("/api/my/opml-import", { method: "POST", body: JSON.stringify({ feeds: batch }) });
        r.results.forEach((x, j) => results.push({ ...x, folder: batch[j].folder }));
      } catch (e) {
        batch.forEach(f => results.push({ ...f, status: "failed", reason: "Network error" }));
      }
    }
    // Folders become private RSS Packs (25 sources each, at most 12 Packs).
    const byFolder = new Map();
    for (const r of results) {
      if (!["matched", "added", "exists"].includes(r.status)) continue;
      const k = r.folder || "Imported feeds";
      const src = r.status === "matched" ? { source_type: "admin_outlet", outlet: r.outlet } : { source_type: "custom", custom_source_id: r.custom_source_id };
      const arr = byFolder.get(k) || [];
      if (!arr.some(x => JSON.stringify(x) === JSON.stringify(src))) arr.push(src);
      byFolder.set(k, arr);
    }
    let packs = 0;
    for (const [folder, srcs] of byFolder) {
      for (let i = 0; i < srcs.length && packs < 12; i += 25) {
        const name = (folder + (i ? ` (${i / 25 + 1})` : "")).slice(0, 40);
        try { await api("/api/mixes", { method: "POST", body: JSON.stringify({ name, is_public: false, sources: srcs.slice(i, i + 25) }) }); packs++; } catch (e) { /* skip this Pack */ }
      }
    }
    try { await loadMyMixes(true); } catch (e) { /* fail soft */ }
    return { results, packs };
  }
  function openOpmlSheet(html) {
    closeTuneSheet();
    const el = document.createElement("div");
    el.id = "tuneOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `<div class="spray-picker-card" id="opmlSheet">${html}</div>`;
    document.body.appendChild(el);
    return el;
  }
  async function startOpmlImport(file) {
    let feeds;
    try { feeds = parseOpml(await readFileText(file)); } catch (e) { feeds = null; }
    if (!feeds) { toast("That doesn't look like an OPML file."); return; }
    if (feeds.length === 0) { toast("That file has no feeds in it."); return; }
    const folders = new Set(feeds.map(f => f.folder).filter(Boolean)).size;
    const el = openOpmlSheet(`
      <div class="spray-picker-head"><span>Import ${feeds.length} feed${feeds.length === 1 ? "" : "s"}</span><button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button></div>
      <p class="spray-picker-sub">${folders ? `Found ${folders} folder${folders === 1 ? "" : "s"}. ` : ""}Outlets SOURCE! already carries are matched for free. The rest are added as your own feeds, up to 50. Each folder becomes a private RSS Pack.</p>
      <button class="btn primary" id="opmlGo" style="width:100%;">Import</button>
      <button class="btn" id="opmlCancel" style="width:100%; margin-top:8px;">Cancel</button>`);
    el.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
    el.querySelector("#opmlCancel").addEventListener("click", closeTuneSheet);
    el.querySelector("#opmlGo").addEventListener("click", async () => {
      const sheet = el.querySelector("#opmlSheet");
      sheet.innerHTML = `<div class="spray-picker-head"><span>Importing...</span></div><p class="spray-picker-sub" id="opmlProg">Starting...</p>`;
      const { results, packs } = await runOpmlImport(feeds, (done, total) => {
        const p = el.querySelector("#opmlProg");
        if (p) p.textContent = `Importing ${done} of ${total}...`;
      });
      const n = (s) => results.filter(r => r.status === s).length;
      const failed = results.filter(r => r.status === "failed");
      const lines = [];
      if (n("matched")) lines.push(`${n("matched")} already on SOURCE!`);
      if (n("added")) lines.push(`${n("added")} added as your own feeds`);
      if (n("exists")) lines.push(`${n("exists")} you already had`);
      if (failed.length) lines.push(`${failed.length} couldn't be read`);
      if (n("capped")) lines.push(`${n("capped")} couldn't be added because you've reached 50 feeds of your own`);
      const ok = n("matched") + n("added") + n("exists");
      sheet.innerHTML = `
        <div class="spray-picker-head"><span>Imported ${ok} of ${results.length}</span><button class="spray-picker-close" id="tuneClose" aria-label="Close">\u00d7</button></div>
        <p class="spray-picker-sub">${lines.map(escapeHtml).join(". ")}.${packs ? ` Created ${packs} private RSS Pack${packs === 1 ? "" : "s"}.` : ""}</p>
        ${failed.length ? `<div class="tune-peek-list" style="border:0;">${failed.slice(0, 8).map(f => `<span class="tune-opt-sub">${escapeHtml(f.title || f.url)}</span>`).join("")}${failed.length > 8 ? `<span class="tune-opt-sub">and ${failed.length - 8} more</span>` : ""}</div>` : ""}
        <button class="btn primary" id="opmlDone" style="width:100%; margin-top:10px;">${packs ? "See my RSS Packs" : "Done"}</button>`;
      sheet.querySelector("#tuneClose").addEventListener("click", closeTuneSheet);
      sheet.querySelector("#opmlDone").addEventListener("click", () => { closeTuneSheet(); if (activeTab === "sources") renderActiveTab(); else switchTab("sources"); });
    });
  }
  function wireOpmlImport() {
    const btn = document.getElementById("opmlImportBtn");
    const input = document.getElementById("opmlFile");
    if (!btn || !input) return;
    btn.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      const f = input.files && input.files[0];
      input.value = "";
      if (f) startOpmlImport(f);
    });
  }

  function wireQuickAddFeed() {
    const input = document.getElementById("quickAddFeedInput");
    const btn = document.getElementById("quickAddFeedBtn");
    if (!input || !btn) return;
    const submit = () => quickAddFeed(input, btn);
    btn.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submit(); }
    });
  }

  // Entry point for the Sources tab's "+ Add a Feed" box. Accepts a bare
  // domain, a homepage URL, an article URL, or a direct feed URL — figures
  // out which one it got. A URL that already looks like a direct feed (by
  // extension) skips straight to the existing add flow, no discovery
  // round-trip needed; everything else goes through POST /api/feed-discovery
  // first. Whatever feed URL is eventually chosen still goes through the
  // exact same POST /api/my/custom-sources validation either way.
  async function quickAddFeed(input, btn) {
    const value = input.value.trim();
    if (!value) { toast("Paste a site or feed URL first."); return; }

    // A YouTube channel belongs on Videos, not in the reading list.
    if (/^(https?:\/\/)?((www|m)\.)?youtube\.com\//i.test(value) && !/feeds\/videos\.xml/i.test(value)) {
      input.value = "";
      switchTab("videos");
      startAddChannel(value);
      return;
    }

    if (/\.(xml|rss|atom)(\?.*)?$/i.test(value)) {
      await addCustomSourceDirect(value, input, btn);
      return;
    }

    btn.disabled = true;
    input.disabled = true;
    try {
      const result = await api("/api/feed-discovery", { method: "POST", body: JSON.stringify({ url: value }) });
      if (result.known) toast(`SOURCE! already carries ${result.known}. You can find it in your feeds, or keep going to add this one anyway.`);
      if (result.sourceUrlWasAlreadyAFeed) {
        await addCustomSourceDirect((result.candidates[0] || {}).url || value, input, btn);
        return;
      }
      if (!result.candidates || result.candidates.length === 0) {
        toast("We couldn't find a source at that address. Try pasting the site's direct link instead.");
        return;
      }
      openFeedDiscoveryPicker(result.candidates, input);
    } catch (e) {
      toast(e.message || "Couldn't check that URL — try pasting the direct feed URL instead.");
    } finally {
      btn.disabled = false;
      input.disabled = false;
    }
  }

  // The actual save step, shared by: a URL that already looked like a feed,
  // a discovery result with exactly one candidate, and a candidate the
  // reader picked from the discovery picker's list.
  async function addCustomSourceDirect(feedUrl, input, btn) {
    if (btn) btn.disabled = true;
    if (input) input.disabled = true;
    try {
      const created = await api("/api/my/custom-sources", { method: "POST", body: JSON.stringify({ feed_url: feedUrl }) });
      if (input) input.value = "";
      if (created.is_video) {
        toast(`"${created.name || feedUrl}" added to your videos.`);
        switchTab("videos");
        return;
      }
      if (created.is_podcast) {
        toast(`"${created.name || feedUrl}" added to your podcasts.`);
        videosPill = "podcasts";
        videoTopShown = false;
        switchTab("videos");
        return;
      }
      toast(`"${created.name || feedUrl}" added — it's already in your reading list.`);
      // Optional next step, not required: offer to fold it straight into
      // an existing RSS Pack (or start a new one) via the same picker every
      // other "+ RSS Pack" entry point in the app already uses.
      openSprayPicker({ source_type: "custom", custom_source_id: created.id, label: created.name || feedUrl });
    } catch (e) {
      toast(e.message || "Couldn't add that feed.");
    } finally {
      if (btn) btn.disabled = false;
      if (input) input.disabled = false;
    }
  }

  // ----- Feed discovery picker — shown when a pasted site/article URL
  // resolves to one or more candidate feeds. Always shows what was found
  // before adding anything (even for a single candidate) rather than
  // silently auto-adding, per the locked scoping doc. Reuses the same
  // .spray-picker-overlay/.spray-picker-card modal shell as openSprayPicker
  // above — same bottom-sheet shape, different contents inside. -----
  let feedDiscoveryCandidates = null;
  let feedDiscoverySelected = null;
  let feedDiscoveryInputEl = null;

  function openFeedDiscoveryPicker(candidates, inputEl) {
    feedDiscoveryCandidates = candidates;
    feedDiscoverySelected = candidates[0]?.url || null; // pre-select when there's just one, still shown rather than auto-added
    feedDiscoveryInputEl = inputEl || null;
    renderFeedDiscoveryPicker();
  }

  function closeFeedDiscoveryPicker() {
    const el = document.getElementById("feedDiscoveryOverlay");
    if (el) el.remove();
    feedDiscoveryCandidates = null;
    feedDiscoverySelected = null;
    feedDiscoveryInputEl = null;
  }

  function renderFeedDiscoveryPicker() {
    let el = document.getElementById("feedDiscoveryOverlay");
    if (!el) {
      el = document.createElement("div");
      el.id = "feedDiscoveryOverlay";
      el.className = "spray-picker-overlay";
      document.body.appendChild(el);
      el.addEventListener("click", (e) => { if (e.target === el) closeFeedDiscoveryPicker(); });
    }
    if (!feedDiscoveryCandidates) return;
    const count = feedDiscoveryCandidates.length;
    const list = feedDiscoveryCandidates.map(c => `
      <label class="spray-picker-row feed-discovery-row">
        <input type="radio" name="feedDiscoveryChoice" value="${escapeHtml(c.url)}" ${feedDiscoverySelected === c.url ? "checked" : ""}>
        <span class="feed-discovery-row-text">
          <span class="feed-discovery-row-title">${escapeHtml(c.title || c.url)}</span>
          ${c.title ? `<span class="feed-discovery-row-url">${escapeHtml(c.url)}</span>` : ""}
        </span>
      </label>`).join("");
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span>${count === 1 ? "Found a feed" : `Found ${count} feeds`}</span>
          <button class="spray-picker-close" id="feedDiscoveryClose" aria-label="Close">×</button>
        </div>
        <p class="spray-picker-sub">${count === 1 ? "This is what we found on that page." : "That page links more than one feed — pick the one you want to follow."}</p>
        <div class="spray-picker-list">${list}</div>
        <button class="btn primary" id="feedDiscoveryAddBtn" style="width:100%; margin-top:12px;">+ Add this feed</button>
      </div>`;
    document.getElementById("feedDiscoveryClose").addEventListener("click", closeFeedDiscoveryPicker);
    el.querySelectorAll('input[name="feedDiscoveryChoice"]').forEach(radio => {
      radio.addEventListener("change", () => { feedDiscoverySelected = radio.value; });
    });
    document.getElementById("feedDiscoveryAddBtn").addEventListener("click", async () => {
      if (!feedDiscoverySelected) { toast("Pick a feed first."); return; }
      const chosen = feedDiscoverySelected;
      const inputEl = feedDiscoveryInputEl;
      closeFeedDiscoveryPicker();
      await addCustomSourceDirect(chosen, inputEl, null);
    });
  }

  // A single row in the searchable registry list. Tapping it toggles an
  // inline detail (fetched lazily, only while open) showing which of the
  // reader's own RSS Packs already carry it, ending in the same "+ RSS Pack"
  // picker used from a post — the drill-down IS the edit action, not a
  // separate mechanism.
  function renderSourceRow(s, needsBorder) {
    const outlet = s.outlet || s.name || "";
    const isOpen = sourcesDetailOutlet === outlet;
    let detail = "";
    if (isOpen) {
      if (!currentUser) {
        detail = `<div class="source-row-detail"><p class="sources-signin-hint" style="margin:0;">Sign in on the You tab to add this to a Pack.</p></div>`;
      } else if (!sourcesDetailMixes) {
        detail = `<div class="source-row-detail"><div class="state-block-mini">Loading…</div></div>`;
      } else {
        const inMixes = sourcesDetailMixes.filter(m => m.has_source);
        detail = `<div class="source-row-detail">
          ${inMixes.length > 0
            ? `<div class="source-row-in">In your RSS Packs: ${inMixes.map(m => escapeHtml(m.name)).join(", ")}</div>`
            : `<div class="source-row-in muted">Not in any of your RSS Packs yet.</div>`}
          <button class="btn" data-detail-add="${escapeHtml(outlet)}">+ Add to an RSS Pack</button>
        </div>`;
      }
    }
    return `
      <div class="source-row${needsBorder ? " bordered" : ""}" data-outlet="${escapeHtml(outlet)}">
        <button class="source-row-head">
          <span>${escapeHtml(outlet)}${s.is_corporate ? `<span class="source-corporate-mark" title="${escapeHtml(s.parent_company || "Corporate/conglomerate-owned")}">*</span>` : ""}</span>
          <span class="source-row-chevron">${isOpen ? "−" : "+"}</span>
        </button>
        ${detail}
      </div>`;
  }

  function wireSourcesArea1() {
    const search = document.getElementById("sourcesBrowseSearch");
    if (search) {
      search.addEventListener("input", debounce((e) => {
        sourcesBrowseFilter = e.target.value;
        sourcesSearchTyping = true;
        renderSources();
      }, 200));
      // keep focus after a debounced re-render triggered by typing
      if (sourcesSearchTyping) {
        sourcesSearchTyping = false;
        search.focus();
        search.setSelectionRange(search.value.length, search.value.length);
      }
    }

    document.querySelectorAll(".source-row-head").forEach(btn => {
      btn.addEventListener("click", async () => {
        const row = btn.closest(".source-row");
        const outlet = row.dataset.outlet;
        if (sourcesDetailOutlet === outlet) {
          sourcesDetailOutlet = null;
          sourcesDetailMixes = null;
          renderSources();
          return;
        }
        sourcesDetailOutlet = outlet;
        sourcesDetailMixes = null;
        renderSources();
        if (!currentUser) return;
        try {
          const result = await api(`/api/my/mixes/for-source?outlet=${encodeURIComponent(outlet)}`);
          if (sourcesDetailOutlet === outlet) {
            sourcesDetailMixes = result;
            renderSources();
          }
        } catch (e) {
          if (sourcesDetailOutlet === outlet) {
            sourcesDetailMixes = [];
            renderSources();
          }
        }
      });
    });

    document.querySelectorAll("[data-detail-add]").forEach(btn => {
      btn.addEventListener("click", () => {
        const outlet = btn.dataset.detailAdd;
        openSprayPicker({ source_type: "admin_outlet", outlet, label: outlet });
      });
    });
  }

  // ----- "Your RSS Packs" bar editor -----

  let newsPickerOpen = false;

  function renderYourSpraysSection(bar) {
    const newsRow = `
      <div class="card" style="padding:12px;">
        <div class="spray-bar-row" style="padding:0;">
          <span class="spray-bar-name">📰 News: ${escapeHtml(sprayDisplayName(bar.news.slug, bar.news.name) || "SOURCE! News")}</span>
          <button class="spray-bar-btn" id="changeNewsBtn">${newsPickerOpen ? "Cancel" : "Change"}</button>
        </div>
        ${newsPickerOpen ? `
          <div style="margin-top:10px;">
            <input class="create-flow-input" id="newsPickerSearch" placeholder="Search public RSS Packs by name...">
            <div id="newsPickerResults" style="margin-top:8px;"></div>
          </div>` : ""}
      </div>`;

    const barRows = bar.sprays.length === 0
      ? `<div class="card"><div class="card-meta">Nothing added to your Read toggle yet — add one when you create an RSS Pack, or from any RSS Pack's page.</div></div>`
      : `<div class="card" style="padding:0;">` + bar.sprays.map((s, i) => `
        <div class="spray-bar-row${i > 0 ? " " : ""}" style="${i > 0 ? "border-top:1px solid var(--line);" : ""}" data-slug="${escapeHtml(s.slug)}">
          <span class="spray-bar-name">${escapeHtml(s.name)}</span>
          <button class="spray-bar-btn" data-action="up" ${i === 0 ? "disabled" : ""}>↑</button>
          <button class="spray-bar-btn" data-action="down" ${i === bar.sprays.length - 1 ? "disabled" : ""}>↓</button>
          <button class="spray-bar-btn remove" data-action="remove">×</button>
        </div>`).join("") + `</div>`;

    return newsRow + barRows;
  }

  function wireYourSpraysSection() {
    const changeBtn = document.getElementById("changeNewsBtn");
    if (changeBtn) {
      changeBtn.addEventListener("click", () => { newsPickerOpen = !newsPickerOpen; renderSources(); });
    }
    const search = document.getElementById("newsPickerSearch");
    if (search) {
      search.addEventListener("input", debounce(() => runNewsPickerSearch(search.value), 250));
      runNewsPickerSearch("");
    }

    document.querySelectorAll(".spray-bar-row[data-slug]").forEach(row => {
      const slug = row.dataset.slug;
      row.querySelectorAll(".spray-bar-btn").forEach(btn => {
        btn.addEventListener("click", async () => {
          const action = btn.dataset.action;
          if (action === "remove") {
            await api(`/api/my/spray-bar/${encodeURIComponent(slug)}`, { method: "DELETE" });
            await loadSprayBar(true);
            renderSources();
            return;
          }
          if (action === "up" || action === "down") {
            const slugs = sprayBarData.sprays.map(s => s.slug);
            const idx = slugs.indexOf(slug);
            const swapWith = action === "up" ? idx - 1 : idx + 1;
            if (swapWith < 0 || swapWith >= slugs.length) return;
            [slugs[idx], slugs[swapWith]] = [slugs[swapWith], slugs[idx]];
            await api("/api/my/spray-bar", { method: "POST", body: JSON.stringify({ sprays: slugs }) });
            await loadSprayBar(true);
            renderSources();
          }
        });
      });
    });
  }

  async function runNewsPickerSearch(query) {
    const results = document.getElementById("newsPickerResults");
    if (!results) return;
    try {
      const directory = await api("/api/mixes");
      const q = query.trim().toLowerCase();
      const matches = (Array.isArray(directory) ? directory : [])
        .filter(m => !q || (m.name || "").toLowerCase().includes(q))
        .slice(0, 8);
      results.innerHTML = matches.length === 0
        ? `<div class="card-meta">No RSS Packs match.</div>`
        : matches.map(m => `<button class="btn" style="width:100%; margin-bottom:6px; text-align:left;" data-slug="${escapeHtml(m.slug)}">${escapeHtml(m.name)}</button>`).join("");
      results.querySelectorAll("[data-slug]").forEach(btn => {
        btn.addEventListener("click", async () => {
          await api("/api/my/news-pref", { method: "POST", body: JSON.stringify({ slug: btn.dataset.slug }) });
          newsPickerOpen = false;
          await loadSprayBar(true);
          renderSources();
          toast("News updated.");
        });
      });
    } catch (e) { /* fail soft — leave results untouched */ }
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  }

  // ----- "Add to an RSS Pack" quick picker — opens straight off a post (card
  // or reader pane). Check/uncheck which of your own RSS Packs this source
  // belongs to, or spin up a brand new one with it pre-added. Toggles
  // happen immediately, no separate Save step — same "tap it, it's done"
  // feel as a save-to-a-playlist picker. This is also the general answer
  // to "editing an RSS Pack is hard" — it's the one place a reader can add a
  // source to an EXISTING RSS Pack at all; the guided Create flow only ever
  // builds new ones. -----

  let sprayPickerSource = null;
  let sprayPickerMixes = null; // [{slug, name, has_source}] once loaded

  function closeSprayPicker() {
    const el = document.getElementById("sprayPickerOverlay");
    if (el) el.remove();
    const closedSource = sprayPickerSource;
    sprayPickerSource = null;
    sprayPickerMixes = null;
    // If the Sources tab's drill-down detail was open on the exact source
    // this picker just edited, refresh it — otherwise it'd show stale
    // "in your RSS Packs" membership after a toggle.
    if (closedSource && closedSource.source_type === "admin_outlet" &&
        activeTab === "sources" && sourcesDetailOutlet === closedSource.outlet) {
      sourcesDetailMixes = null;
      renderSources();
    }
  }

  async function openSprayPicker(source) {
    if (!requireSignIn("Sign in to add this to a Pack.", () => openSprayPicker(source))) return;
    if (!source) { toast("Can't add this to an RSS Pack."); return; }
    sprayPickerSource = source;
    sprayPickerMixes = null;
    renderSprayPicker(true);
    try {
      const params = source.source_type === "custom"
        ? `custom_source_id=${source.custom_source_id}`
        : `outlet=${encodeURIComponent(source.outlet)}`;
      sprayPickerMixes = await api(`/api/my/mixes/for-source?${params}`);
    } catch (e) {
      sprayPickerMixes = [];
      toast(e.message || "Couldn't load your RSS Packs.");
    }
    renderSprayPicker(false);
  }

  function renderSprayPicker(loading) {
    let el = document.getElementById("sprayPickerOverlay");
    if (!el) {
      el = document.createElement("div");
      el.id = "sprayPickerOverlay";
      el.className = "spray-picker-overlay";
      document.body.appendChild(el);
      el.addEventListener("click", (e) => { if (e.target === el) closeSprayPicker(); });
    }
    if (!sprayPickerSource) return; // closed mid-fetch
    const label = sprayPickerSource.label || "this source";
    let body;
    if (loading) {
      body = `<div class="state-block-mini">Loading your RSS Packs…</div>`;
    } else if (!sprayPickerMixes || sprayPickerMixes.length === 0) {
      body = `<div class="spray-picker-empty">You don't have any RSS Packs yet — start one below.</div>`;
    } else {
      body = `<div class="spray-picker-list">` + sprayPickerMixes.map(m => `
        <label class="spray-picker-row">
          <input type="checkbox" data-slug="${escapeHtml(m.slug)}" ${m.has_source ? "checked" : ""}>
          <span>${escapeHtml(m.name)}</span>
        </label>`).join("") + `</div>`;
    }
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span>Add <strong>${escapeHtml(label)}</strong> to an RSS Pack</span>
          <button class="spray-picker-close" id="sprayPickerClose" aria-label="Close">×</button>
        </div>
        <p class="spray-picker-sub">You'll follow all of ${escapeHtml(label)}'s future posts in the RSS Pack you pick — not just this one article.</p>
        ${body}
        <div class="spray-picker-newrow">
          <input type="text" id="sprayPickerNewName" placeholder="New RSS Pack name…" maxlength="80">
          <button class="btn" id="sprayPickerNewBtn">+ New</button>
        </div>
      </div>`;
    document.getElementById("sprayPickerClose").addEventListener("click", closeSprayPicker);
    if (!loading) {
      el.querySelectorAll(".spray-picker-row input[type=checkbox]").forEach(cb => {
        cb.addEventListener("change", () => toggleSprayPickerMix(cb.dataset.slug, cb));
      });
    }
    const newBtn = document.getElementById("sprayPickerNewBtn");
    if (newBtn) newBtn.addEventListener("click", createSprayFromPicker);
  }

  // Lightweight overlay for quickly following a PUBLIC RSS Pack without
  // leaving wherever you currently are (Read tab, Classic view, mid-
  // article) — reuses the exact same .spray-picker-overlay/.spray-picker-
  // card shell as openSprayPicker() above, same reasoning as the feed-
  // discovery picker's own reuse of it (see source.css comment). This is
  // deliberately a SEPARATE, smaller entry point from openBrowsePublicScreen()
  // (the Sources tab's full-page searchable directory with drill-down into
  // Manage) — that one's still the right tool for actually exploring; this
  // one is for "I saw a name I want, follow it, get back to reading."
  let publicPackPickerState = null; // { query } while open, null when closed

  async function openPublicPackPicker() {
    publicPackPickerState = { query: "" };
    renderPublicPackPickerShell();
    renderPublicPackPickerResults(!publicPacksCache);
    const fetches = [];
    if (!publicPacksCache) fetches.push(api("/api/mixes?include_official=1").then(d => { publicPacksCache = d; }).catch(e => { publicPacksCache = []; toast(e.message || "Couldn't load public RSS Packs."); }));
    if (!sprayBarData) fetches.push(loadSprayBar());
    if (fetches.length) await Promise.all(fetches);
    renderPublicPackPickerResults(false);
  }

  function closePublicPackPicker() {
    const el = document.getElementById("publicPackPickerOverlay");
    if (el) el.remove();
    publicPackPickerState = null;
  }

  // Sets up the overlay/card/search-input ONCE — the debounced search
  // handler below only calls renderPublicPackPickerResults() (not this),
  // same split openBrowsePublicScreen's own renderBrowseScreen/
  // renderBrowseResults use, so the input never gets recreated mid-type
  // and never loses focus/cursor position on each keystroke.
  function renderPublicPackPickerShell() {
    let el = document.getElementById("publicPackPickerOverlay");
    if (!el) {
      el = document.createElement("div");
      el.id = "publicPackPickerOverlay";
      el.className = "spray-picker-overlay";
      document.body.appendChild(el);
      el.addEventListener("click", (e) => { if (e.target === el) closePublicPackPicker(); });
    }
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span>RSS Packs</span>
          <button class="spray-picker-close" id="publicPackPickerClose" aria-label="Close">×</button>
        </div>
        <p class="spray-picker-sub">Collections of independent reporting. Tap one to see what is inside, or follow it straight into your Read toggle.</p>
        <input type="text" id="publicPackPickerSearch" placeholder="Search by name or place…" style="width:100%;margin-bottom:8px;">
        <div id="publicPackPickerResults"></div>
      </div>`;
    document.getElementById("publicPackPickerClose").addEventListener("click", closePublicPackPicker);
    const searchInput = document.getElementById("publicPackPickerSearch");
    searchInput.addEventListener("input", debounce(() => {
      publicPackPickerState.query = searchInput.value;
      renderPublicPackPickerResults(false);
    }, 150));
  }

  function renderPublicPackPickerResults(loading) {
    const container = document.getElementById("publicPackPickerResults");
    if (!container || !publicPackPickerState) return;
    if (loading) {
      container.innerHTML = `<div class="state-block-mini">Loading public RSS Packs…</div>`;
      return;
    }
    const followedSlugs = new Set((sprayBarData && sprayBarData.sprays || []).map(s => s.slug));
    const q = publicPackPickerState.query.trim().toLowerCase();
    const pool = publicPacksCache || [];
    const filtered = q
      ? pool.filter(p =>
          (p.name || "").toLowerCase().includes(q) ||
          (p.location_label || "").toLowerCase().includes(q) ||
          (p.source_preview || []).some(s => s.toLowerCase().includes(q))
        )
      : pool;
    const rowHtml = (p) => {
      const following = followedSlugs.has(p.slug);
      const preview = p.source_preview || [];
      const extra = Math.max(0, (p.source_count || preview.length) - preview.length);
      const previewLine = p.description
        ? escapeHtml(p.description)
        : (preview.length ? `${escapeHtml(preview.join(", "))}${extra ? ` +${extra} more` : ""}` : "No sources yet");
      const byLine = p.by && p.by !== "SOURCE!" ? `<span class="spray-picker-source-preview">by ${escapeHtml(p.by)}</span>` : "";
      return `
        <div class="spray-picker-row" style="justify-content:space-between;align-items:flex-start;">
          <a href="/source/?pack=${encodeURIComponent(p.slug)}" class="pack-row-link" style="min-width:0;color:inherit;text-decoration:none;display:flex;gap:12px;align-items:flex-start;">
            ${packCoverHtml(p.slug, p.name, 56)}<span style="min-width:0;">
            <span style="display:block;">${escapeHtml(p.name)}${p.location_label ? ` <span style="color:var(--ink-muted);font-weight:400;">\u00b7 ${escapeHtml(p.location_label)}</span>` : ""}</span>
            ${byLine}<span class="spray-picker-source-preview">${previewLine}</span>
          </span></a>
          <button class="btn" data-slug="${escapeHtml(p.slug)}" style="flex:0 0 auto;">${following ? "Following \u2713" : "+ Follow"}</button>
        </div>`;
    };
    const topicSlug = publicPackPickerState.topic || "";
    const topicPool = topicSlug ? pool.filter(p => (p.topics || []).some(tp => tp.slug === topicSlug)) : null;
    if (q || topicSlug) {
      const list = q ? filtered : topicPool;
      const topicName = topicSlug ? ((pool.flatMap(p => p.topics || []).find(tp => tp.slug === topicSlug) || {}).name || "Topic") : "";
      container.innerHTML = (topicSlug && !q ? `<div class="store-shelf-head"><span>${escapeHtml(topicName)}</span><button type="button" class="caption-link" id="storeTopicBack">\u2190 All Packs</button></div>` : "")
        + (list.length === 0 ? `<div class="spray-picker-empty">No public RSS Packs match.</div>` : `<div class="spray-picker-list">${list.map(rowHtml).join("")}</div>`);
    } else {
      const featured = pool.filter(p => p.featured);
      const others = pool.filter(p => !p.featured && p.by !== "SOURCE!");
      const houseMore = pool.filter(p => !p.featured && p.by === "SOURCE!").sort((a, b) => (b.official ? 1 : 0) - (a.official ? 1 : 0));
      const topicMap = new Map();
      for (const pk of pool) for (const tp of (pk.topics || [])) if (!topicMap.has(tp.slug)) topicMap.set(tp.slug, { name: tp.name, category: tp.category || "other" });
      const topicGroups = [["news", "News"], ["fun", "Fun"], ["work", "Work"], ["local", "Local"], ["other", "More"]]
        .map(([cat, label]) => [label, [...topicMap].filter(([, v]) => v.category === cat)])
        .filter(([, list]) => list.length);
      const topicsHtml = topicGroups.map(([label, list]) => `<div class="store-topic-group"><span class="store-topic-label">${label}</span><div class="store-topics">${list.map(([sl, v]) => `<button type="button" class="store-topic" data-topic="${escapeHtml(sl)}">${escapeHtml(v.name)}</button>`).join("")}</div></div>`).join("");
      const tile = (pk) => {
        const following = followedSlugs.has(pk.slug);
        return `<div class="store-tile">
          <a href="/source/?pack=${encodeURIComponent(pk.slug)}" style="color:inherit;text-decoration:none;">${packCoverHtml(pk.slug, pk.name, 112)}
          <div class="store-tile-name">${escapeHtml(pk.name)}</div></a>
          <button class="btn store-tile-follow" data-slug="${escapeHtml(pk.slug)}">${following ? "Following \u2713" : "+ Follow"}</button>
        </div>`;
      };
      container.innerHTML =
        (featured.length ? `<div class="store-shelf-head"><span>Editor\u2019s picks</span></div><div class="store-shelf">${featured.map(tile).join("")}</div>` : "")
        + (topicMap.size ? `<div class="store-shelf-head"><span>Browse by topic</span></div>${topicsHtml}` : "")
        + (houseMore.length ? `<div class="store-shelf-head"><span>More from SOURCE!</span></div><div class="spray-picker-list">${houseMore.map(rowHtml).join("")}</div>` : "")
        + (others.length ? `<div class="store-shelf-head"><span>Lists readers share</span></div><div class="spray-picker-list">${others.map(rowHtml).join("")}</div>` : "")
        + (!featured.length && !others.length && !houseMore.length ? `<div class="spray-picker-empty">No public RSS Packs yet.</div>` : "");
    }
    container.querySelectorAll("[data-topic]").forEach(btn => btn.addEventListener("click", () => { publicPackPickerState.topic = btn.dataset.topic; renderPublicPackPickerResults(false); }));
    const topicBack = container.querySelector("#storeTopicBack");
    if (topicBack) topicBack.addEventListener("click", () => { publicPackPickerState.topic = ""; renderPublicPackPickerResults(false); });
    container.querySelectorAll("[data-slug]").forEach(btn => {
      btn.addEventListener("click", () => togglePublicPackFollow(btn.dataset.slug, btn));
    });
  }

  async function togglePublicPackFollow(slug, btnEl) {
    if (!requireSignIn("Sign in to follow this Pack.", () => togglePublicPackFollow(slug, btnEl))) return;
    const followedSlugs = new Set((sprayBarData && sprayBarData.sprays || []).map(s => s.slug));
    const alreadyFollowing = followedSlugs.has(slug);
    btnEl.disabled = true;
    try {
      if (alreadyFollowing) {
        await api(`/api/my/spray-bar/${encodeURIComponent(slug)}`, { method: "DELETE" });
      } else {
        await api("/api/my/spray-bar/add", { method: "POST", body: JSON.stringify({ slug }) });
      }
      sprayBarData = await api("/api/my/spray-bar"); // refresh so both this picker and the bars below reflect the change
      renderPublicPackPickerResults(false);
      renderSprayToggle(); // no-op if not currently the visible bar
      renderClassicSidebar(); // no-op if #classicSidebar isn't on screen
      toast(alreadyFollowing ? "Unfollowed." : "Followed — added to your Read toggle.");
    } catch (e) {
      toast(e.message || "Couldn't update that RSS Pack.");
    } finally {
      btnEl.disabled = false;
    }
  }

  async function toggleSprayPickerMix(slug, checkboxEl) {
    checkboxEl.disabled = true;
    try {
      const body = sprayPickerSource.source_type === "custom"
        ? { source_type: "custom", custom_source_id: sprayPickerSource.custom_source_id }
        : { source_type: "admin_outlet", outlet: sprayPickerSource.outlet };
      const result = await api(`/api/my/mixes/${encodeURIComponent(slug)}/toggle-source`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const mix = sprayPickerMixes.find(m => m.slug === slug);
      if (mix) mix.has_source = result.added;
      toast(result.added ? "Added." : "Removed.");
    } catch (e) {
      checkboxEl.checked = !checkboxEl.checked;
      toast(e.message || "Couldn't update that RSS Pack.");
    } finally {
      checkboxEl.disabled = false;
    }
  }

  async function createSprayFromPicker() {
    const input = document.getElementById("sprayPickerNewName");
    const name = (input.value || "").trim();
    if (!name) { toast("Name your RSS Pack first."); return; }
    const btn = document.getElementById("sprayPickerNewBtn");
    btn.disabled = true;
    try {
      const sources = sprayPickerSource.source_type === "custom"
        ? [{ source_type: "custom", custom_source_id: sprayPickerSource.custom_source_id }]
        : [{ source_type: "admin_outlet", outlet: sprayPickerSource.outlet }];
      const created = await api("/api/mixes", { method: "POST", body: JSON.stringify({ name, sources }) });
      sprayPickerMixes = sprayPickerMixes || [];
      sprayPickerMixes.unshift({ slug: created.slug, name, has_source: true });
      toast(`Created "${name}."`);
      renderSprayPicker(false);
    } catch (e) {
      toast(e.message || "Couldn't create that RSS Pack.");
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ----- Guided Create flow: name -> add one -> suggest 5 -> repeat -----

  function openCreateFlow() {
    if (!requireSignIn("Sign in to create a Pack.", openCreateFlow)) return;
    createFlowState = newCreateFlowState();
    renderSources();
  }

  function closeCreateFlow() {
    createFlowState = null;
    renderSources();
  }

  async function refreshSuggestions() {
    const outletNames = createFlowState.picked.filter(p => p.source_type === "admin_outlet").map(p => p.outlet);
    createFlowState.loadingSuggestions = true;
    renderCreateFlow();
    try {
      const params = outletNames.length ? `?sources=${encodeURIComponent(outletNames.join(","))}&limit=5` : "?limit=5";
      const suggestions = await api(`/api/spray-suggestions${params}`);
      const pickedNames = new Set(createFlowState.picked.map(p => p.outlet).filter(Boolean));
      createFlowState.suggestions = (Array.isArray(suggestions) ? suggestions : []).filter(s => !pickedNames.has(s.outlet));
    } catch (e) {
      createFlowState.suggestions = [];
    }
    createFlowState.loadingSuggestions = false;
    renderCreateFlow();
  }

  function addPicked(entry) {
    if (createFlowState.picked.some(p => (p.outlet && p.outlet === entry.outlet) || (p.custom_source_id && p.custom_source_id === entry.custom_source_id))) return;
    createFlowState.picked.push(entry);
  }

  const MIX_TOPIC_CAP = 6; // matches the server-side cap — keep the client warning consistent

  async function toggleBranch(cat) {
    const state = createFlowState;
    if (state.openBranch === cat) { state.openBranch = null; renderCreateFlow(); return; }
    state.openBranch = cat;
    if (cat !== "local" && !state.branchLeaves[cat]) {
      renderCreateFlow(); // show the branch open immediately, leaves fill in once loaded
      try {
        const leaves = await api(`/api/topics?category=${encodeURIComponent(cat)}`);
        state.branchLeaves[cat] = Array.isArray(leaves) ? leaves : [];
      } catch (e) {
        state.branchLeaves[cat] = [];
      }
    }
    renderCreateFlow();
  }

  function toggleTopic(id, name) {
    const state = createFlowState;
    if (state.topicIds.includes(id)) {
      state.topicIds = state.topicIds.filter(t => t !== id);
    } else {
      if (state.topicIds.length >= MIX_TOPIC_CAP) { toast(`RSS Packs can carry up to ${MIX_TOPIC_CAP} tags.`); return; }
      state.topicIds.push(id);
      state.topicLabels[id] = name;
    }
    renderCreateFlow();
  }

  async function runWorkQuery() {
    const state = createFlowState;
    const q = state.workQuery.trim();
    if (!q) return;
    state.workLoading = true;
    renderCreateFlow();
    try {
      const results = await api(`/api/spray-suggestions?query=${encodeURIComponent(q)}&limit=6`);
      const pickedNames = new Set(state.picked.map(p => p.outlet).filter(Boolean));
      state.workResults = (Array.isArray(results) ? results : []).filter(s => !pickedNames.has(s.outlet));
    } catch (e) {
      state.workResults = [];
    }
    state.workLoading = false;
    renderCreateFlow();
  }

  function renderBranchTiles(state) {
    const BRANCHES = [
      { key: "news", label: "News" },
      { key: "fun", label: "Fun" },
      { key: "work", label: "Work" },
      { key: "local", label: "Local" },
    ];
    const tiles = BRANCHES.map(b => `
      <button class="cf-branch-tile${state.openBranch === b.key ? " open" : ""}" data-branch="${b.key}">${b.label}</button>
    `).join("");

    let expanded = "";
    if (state.openBranch === "local") {
      expanded = `
        <div class="create-flow-step" style="margin-top:2px;">
          <div class="create-flow-label">Place (any granularity — town, state, region)</div>
          <input class="create-flow-input" id="cfLocation" placeholder="e.g. Ann Arbor, MI" value="${escapeHtml(state.location)}">
        </div>`;
    } else if (state.openBranch === "work") {
      const leaves = state.branchLeaves.work;
      const leafChips = leaves === undefined
        ? `<div class="card-meta">Loading...</div>`
        : leaves.map(t => `
            <button class="cf-leaf-chip${state.topicIds.includes(t.id) ? " selected" : ""}" data-topic-id="${t.id}" data-topic-name="${escapeHtml(t.name)}">${escapeHtml(t.name)}</button>
          `).join("");
      const workResultsHtml = state.workLoading
        ? `<div class="card-meta">Searching the registry...</div>`
        : state.workResults.length === 0
          ? ""
          : state.workResults.map((s, i) => `
            <div class="create-flow-suggestion">
              <input type="checkbox" id="workres-${i}" data-outlet="${escapeHtml(s.outlet)}">
              <label for="workres-${i}">${escapeHtml(s.outlet)}${s.section ? ` <span class="card-meta" style="display:inline;">— ${escapeHtml(s.section)}</span>` : ""}</label>
            </div>`).join("");
      expanded = `
        <div class="create-flow-step" style="margin-top:2px;">
          <div class="cf-leaf-chips">${leafChips}</div>
          <div class="create-flow-label">What do you do? We'll match sources already in the registry — no AI, just keyword search.</div>
          <div style="display:flex; gap:8px;">
            <input class="create-flow-input" id="cfWorkQuery" placeholder="e.g. freelance writing, product management" value="${escapeHtml(state.workQuery)}">
            <button class="btn" id="cfWorkSearch">Find</button>
          </div>
          ${state.workResults.length > 0 || state.workLoading ? `<div style="margin-top:8px;">${workResultsHtml}</div>
            <button class="btn primary" id="cfAddWorkResults" style="width:100%; margin-top:8px;">Add checked</button>` : ""}
        </div>`;
    } else if (state.openBranch === "news" || state.openBranch === "fun") {
      const leaves = state.branchLeaves[state.openBranch];
      const leafChips = leaves === undefined
        ? `<div class="card-meta">Loading...</div>`
        : leaves.map(t => `
            <button class="cf-leaf-chip${state.topicIds.includes(t.id) ? " selected" : ""}" data-topic-id="${t.id}" data-topic-name="${escapeHtml(t.name)}">${escapeHtml(t.name)}</button>
          `).join("");
      expanded = `<div class="cf-leaf-chips" style="margin-top:2px;">${leafChips}</div>`;
    }

    const pickedTagChips = Object.entries(state.topicLabels)
      .filter(([id]) => state.topicIds.includes(Number(id)))
      .map(([id, name]) => `
        <span class="outlet-chip" style="background:var(--surface); padding:5px 10px; border-radius:999px; gap:6px; display:inline-flex; align-items:center;">
          ${escapeHtml(name)}
          <button class="spray-bar-btn remove" data-remove-topic="${id}" style="padding:0; font-size:14px;">×</button>
        </span>`).join("");
    const locationChip = state.location ? `
        <span class="outlet-chip" style="background:var(--surface); padding:5px 10px; border-radius:999px; gap:6px; display:inline-flex; align-items:center;">
          📍 ${escapeHtml(state.location)}
          <button class="spray-bar-btn remove" id="cfRemoveLocation" style="padding:0; font-size:14px;">×</button>
        </span>` : "";

    return `
      <div class="create-flow-step">
        <div class="create-flow-label">Tag it (optional)</div>
        <div class="cf-branch-tiles">${tiles}</div>
        ${expanded}
        ${(pickedTagChips || locationChip) ? `<div class="cf-tags-picked">${pickedTagChips}${locationChip}</div>` : ""}
      </div>`;
  }

  function wireBranchTiles(main) {
    const state = createFlowState;
    main.querySelectorAll("[data-branch]").forEach(btn => {
      btn.addEventListener("click", () => toggleBranch(btn.dataset.branch));
    });
    main.querySelectorAll("[data-topic-id]").forEach(btn => {
      btn.addEventListener("click", () => toggleTopic(Number(btn.dataset.topicId), btn.dataset.topicName));
    });
    main.querySelectorAll("[data-remove-topic]").forEach(btn => {
      btn.addEventListener("click", () => toggleTopic(Number(btn.dataset.removeTopic), state.topicLabels[btn.dataset.removeTopic]));
    });
    const locInput = document.getElementById("cfLocation");
    if (locInput) locInput.addEventListener("input", (e) => { state.location = e.target.value; });
    const removeLoc = document.getElementById("cfRemoveLocation");
    if (removeLoc) removeLoc.addEventListener("click", () => { state.location = ""; renderCreateFlow(); });
    const workInput = document.getElementById("cfWorkQuery");
    if (workInput) {
      workInput.addEventListener("input", (e) => { state.workQuery = e.target.value; });
      workInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); runWorkQuery(); } });
    }
    const workSearchBtn = document.getElementById("cfWorkSearch");
    if (workSearchBtn) workSearchBtn.addEventListener("click", runWorkQuery);
    const addWorkBtn = document.getElementById("cfAddWorkResults");
    if (addWorkBtn) {
      addWorkBtn.addEventListener("click", () => {
        main.querySelectorAll("[data-outlet]").forEach(cb => {
          if (cb.type === "checkbox" && cb.checked && cb.id.startsWith("workres-")) {
            addPicked({ source_type: "admin_outlet", outlet: cb.dataset.outlet, label: cb.dataset.outlet });
          }
        });
        state.workResults = [];
        state.workQuery = "";
        refreshSuggestions();
      });
    }
  }

  function renderCreateFlow() {
    const main = document.getElementById("main");
    const state = createFlowState;
    const pickedChips = state.picked.map((p, i) => `
      <span class="outlet-chip" style="background:var(--surface); padding:5px 10px; border-radius:999px; gap:6px; display:inline-flex; align-items:center;">
        ${escapeHtml(p.label)}
        <button class="spray-bar-btn remove" data-remove-idx="${i}" style="padding:0; font-size:14px;">×</button>
      </span>`).join("");

    const suggestionsHtml = state.loadingSuggestions
      ? `<div class="card-meta">Finding related sources...</div>`
      : state.suggestions.length === 0
        ? `<div class="card-meta">No more suggestions right now.</div>`
        : state.suggestions.map((s, i) => `
          <div class="create-flow-suggestion">
            <input type="checkbox" id="sugg-${i}" data-outlet="${escapeHtml(s.outlet)}" data-section="${escapeHtml(s.section || "")}">
            <label for="sugg-${i}">${escapeHtml(s.outlet)}${s.section ? ` <span class="card-meta" style="display:inline;">— ${escapeHtml(s.section)}</span>` : ""}</label>
          </div>`).join("");

    main.innerHTML = `
      <div class="source-single-col-screen">
      <button class="btn" id="cfBack" style="margin-bottom:14px;">‹ Back</button>

      <div class="create-flow-step">
        <div class="create-flow-label">Name your RSS Pack</div>
        <input class="create-flow-input" id="cfName" placeholder="e.g. Movies, AI, Local Politics" value="${escapeHtml(state.name)}">
      </div>

      ${renderBranchTiles(state)}

      <div class="create-flow-step">
        <div class="create-flow-label">Add a source</div>
        <input class="create-flow-input" id="cfAddSource" list="cfSourceList" placeholder="Type an outlet name, or paste an RSS URL">
        <datalist id="cfSourceList">${(sourcesRegistryCache || []).map(s => `<option value="${escapeHtml(s.outlet)}">`).join("")}</datalist>
      </div>

      ${state.picked.length > 0 ? `<div class="create-flow-picked">${pickedChips}</div>` : ""}

      ${state.picked.length > 0 ? `
        <div class="create-flow-step">
          <div class="create-flow-label">You might also like</div>
          ${suggestionsHtml}
          <div style="display:flex; gap:8px; margin-top:10px;">
            <button class="btn primary" id="cfAddChecked" style="flex:1;">Add checked</button>
            <button class="btn" id="cfMoreSuggestions" style="flex:1;">More suggestions</button>
          </div>
        </div>` : ""}

      <div class="create-flow-checkbox-row">
        <input type="checkbox" id="cfAddToBar" ${state.addToBar ? "checked" : ""}>
        <label for="cfAddToBar">Add to my Read toggle</label>
      </div>
      <div class="create-flow-checkbox-row">
        <input type="checkbox" id="cfPublic" ${state.isPublic ? "checked" : ""}>
        <label for="cfPublic">Share publicly in the RSS Pack directory (optional)</label>
      </div>

      <button class="btn primary" id="cfSave" style="width:100%; margin-top:6px;">Save RSS Pack</button>
      </div>
    `;

    document.getElementById("cfBack").addEventListener("click", closeCreateFlow);
    document.getElementById("cfName").addEventListener("input", (e) => { state.name = e.target.value; });
    document.getElementById("cfAddToBar").addEventListener("change", (e) => { state.addToBar = e.target.checked; });
    document.getElementById("cfPublic").addEventListener("change", (e) => { state.isPublic = e.target.checked; });

    main.querySelectorAll("[data-remove-idx]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.picked.splice(Number(btn.dataset.removeIdx), 1);
        refreshSuggestions();
      });
    });

    const addInput = document.getElementById("cfAddSource");
    addInput.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      await addSourceFromInput(addInput.value.trim());
      addInput.value = "";
    });

    const addChecked = document.getElementById("cfAddChecked");
    if (addChecked) {
      addChecked.addEventListener("click", () => {
        main.querySelectorAll(".create-flow-suggestion input:checked").forEach(cb => {
          addPicked({ source_type: "admin_outlet", outlet: cb.dataset.outlet, label: cb.dataset.outlet });
        });
        refreshSuggestions();
      });
    }
    const moreBtn = document.getElementById("cfMoreSuggestions");
    if (moreBtn) moreBtn.addEventListener("click", refreshSuggestions);

    wireBranchTiles(main);

    document.getElementById("cfSave").addEventListener("click", saveCreateFlow);
  }

  async function addSourceFromInput(value) {
    if (!value) return;
    const state = createFlowState;
    if (/^https?:\/\//i.test(value)) {
      try {
        const created = await api("/api/my/custom-sources", { method: "POST", body: JSON.stringify({ feed_url: value }) });
        addPicked({ source_type: "custom", custom_source_id: created.id, label: created.name || value });
        toast("Source added.");
      } catch (e) {
        toast(e.message || "Couldn't add that RSS URL.");
        return;
      }
    } else {
      const match = (sourcesRegistryCache || []).find(s => (s.outlet || "").toLowerCase() === value.toLowerCase());
      if (!match) { toast("No source matches that name — try picking from the list, or paste a full RSS URL."); return; }
      addPicked({ source_type: "admin_outlet", outlet: match.outlet, label: match.outlet });
    }
    refreshSuggestions();
  }

  async function saveCreateFlow() {
    const state = createFlowState;
    const name = state.name.trim();
    if (!name) { toast("Give your RSS Pack a name first."); return; }
    if (state.picked.length === 0) { toast("Add at least one source."); return; }

    try {
      const sources = state.picked.map(p => p.source_type === "admin_outlet"
        ? { source_type: "admin_outlet", outlet: p.outlet }
        : { source_type: "custom", custom_source_id: p.custom_source_id });
      const body = { name, is_public: state.isPublic, sources };
      if (state.topicIds.length > 0) body.topic_ids = state.topicIds;
      if (state.location.trim()) body.location_label = state.location.trim();
      const mix = await api("/api/mixes", { method: "POST", body: JSON.stringify(body) });
      if (state.addToBar) {
        await api("/api/my/spray-bar/add", { method: "POST", body: JSON.stringify({ slug: mix.slug }) });
      }
      await loadSprayBar(true);
      closeCreateFlow();
      toast(`"${name}" created.`);
    } catch (e) {
      toast(e.message || "Couldn't save that RSS Pack.");
    }
  }

  // ---------------------------------------------------------------
  // Desktop side panel — a stack of small stat/context modules filling
  // the dead space beyond the centered main column on wide screens.
  // Replaces the old flat "Most Popular on Bluesky" list with several
  // independent modules a reader can show/hide individually, or hide
  // the whole panel. Hiding always works locally (localStorage) whether
  // signed in or not — signing in just carries that choice across
  // devices, same pattern as the Read-tab RSS Pack bar and Edit Layout.
  // ---------------------------------------------------------------
  const PANEL_MODULES_KEY = "source_panel_hidden_modules";

  // Today panel width — replaces the old "Hide this panel" checkbox
  // (source_panel_hidden boolean) with a drag-to-resize width, same
  // pattern as source_layout_reader_width / source_classic_list_width.
  // Unset = use the CSS-authored 260px default. A stored 0 = fully
  // collapsed (the old "hidden" state), reversible by dragging the
  // handle back out rather than re-checking a box.
  const TODAY_PANEL_WIDTH_KEY = "source_today_panel_width";
  const TODAY_PANEL_DEFAULT_WIDTH = 260;
  const TODAY_PANEL_MAX_WIDTH = 420;
  const TODAY_PANEL_SNAP_THRESHOLD = 50;

  function getStoredTodayPanelWidth() {
    const n = parseInt(localStorage.getItem(TODAY_PANEL_WIDTH_KEY), 10);
    return Number.isFinite(n) ? n : null;
  }
  function setStoredTodayPanelWidth(px) {
    localStorage.setItem(TODAY_PANEL_WIDTH_KEY, String(px));
  }
  function isTodayPanelCollapsed() {
    const px = getStoredTodayPanelWidth();
    return px !== null && px <= 0;
  }
  function applyTodayPanelWidth(el) {
    const px = getStoredTodayPanelWidth();
    if (px !== null) {
      el.style.setProperty("--today-panel-w", `${px}px`);
      // The panel's own CSS margin (14px/28px) reserves real dead space
      // even at width:0 — without this, "collapsed" still leaves a
      // visible ~40px gap instead of actually feeling gone. Zero it out
      // specifically at 0; restore to the CSS-authored default the
      // moment it's open again.
      if (px <= 0) el.style.setProperty("margin", "0");
      else el.style.removeProperty("margin");
    } else {
      el.style.removeProperty("--today-panel-w");
      el.style.removeProperty("margin");
    }
  }

  // Drag handler for the Today panel's own resizer — deliberately NOT
  // wirePaneResizer() above: that helper always resizes the element
  // BEFORE the handle in the DOM (true for Layout/Classic, where the
  // resized pane is on the left); here the resized element (the aside)
  // comes AFTER the handle, and dragging LEFT should WIDEN the panel
  // (mouse moving left = negative dx = width grows), the opposite
  // relationship from the other two resizers. The handle itself is a
  // static element in index.html (not rebuilt on every render the way
  // Layout/Classic's resizer is, since it's part of #main's own
  // innerHTML each time) — wired once, guarded by a flag, rather than
  // re-attaching a fresh listener on every renderDesktopSidePanel() call.
  let todayPanelResizerWired = false;
  function wireTodayPanelResizer() {
    if (todayPanelResizerWired) return;
    const handle = document.getElementById("todayPanelResizer");
    if (!handle) return;
    todayPanelResizerWired = true;
    handle.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const panel = document.getElementById("desktopSidePanel");
      if (!panel) return;
      const startWidth = panel.getBoundingClientRect().width;
      const startX = e.clientX;
      document.body.classList.add("pane-resizing");
      function onMove(ev) {
        const next = Math.min(TODAY_PANEL_MAX_WIDTH, Math.max(0, startWidth - (ev.clientX - startX)));
        panel.style.setProperty("--today-panel-w", `${next}px`);
        panel.style.setProperty("margin", next < TODAY_PANEL_SNAP_THRESHOLD ? "0" : "");
      }
      function onUp() {
        document.body.classList.remove("pane-resizing");
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        let applied = parseInt(panel.style.getPropertyValue("--today-panel-w"), 10);
        if (!Number.isFinite(applied)) applied = TODAY_PANEL_DEFAULT_WIDTH;
        if (applied < TODAY_PANEL_SNAP_THRESHOLD) applied = 0; // snap fully closed near zero
        setStoredTodayPanelWidth(applied);
        applyTodayPanelWidth(panel); // reapplies width + margin from the now-saved value, consistently
        savePanelPrefsToAccount();
        renderDesktopSidePanel(); // reflect collapsed/open content state immediately
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  }

  function getHiddenModules() {
    try {
      const raw = JSON.parse(localStorage.getItem(PANEL_MODULES_KEY) || "[]");
      return new Set(Array.isArray(raw) ? raw : []);
    } catch (e) { return new Set(); }
  }
  function setHiddenModules(set) { localStorage.setItem(PANEL_MODULES_KEY, JSON.stringify([...set])); }

  let panelPrefsSynced = false; // only pull the account's saved prefs once per page load
  async function syncPanelPrefsFromAccount() {
    if (!currentUser || panelPrefsSynced) return;
    panelPrefsSynced = true;
    try {
      const prefs = await api("/api/my/panel-prefs");
      if (prefs && prefs.saved) {
        // The account still only stores a collapsed/open boolean (no
        // new backend field for this) — seed the width from it ONLY if
        // this device has no local width preference yet, same
        // "follows you across devices on first visit" courtesy the old
        // checkbox had. Once a reader actually drags the handle on
        // THIS device, that local px value wins from then on, same as
        // the un-synced Layout/Classic pane widths.
        if (getStoredTodayPanelWidth() === null) {
          setStoredTodayPanelWidth(prefs.panelHidden ? 0 : TODAY_PANEL_DEFAULT_WIDTH);
        }
        setHiddenModules(new Set(prefs.hiddenModules || []));
      }
    } catch (e) { /* fail soft, keep whatever localStorage already has */ }
  }
  async function savePanelPrefsToAccount() {
    if (!currentUser) return;
    try {
      await api("/api/my/panel-prefs", {
        method: "POST",
        body: JSON.stringify({ panelHidden: isTodayPanelCollapsed(), hiddenModules: [...getHiddenModules()] }),
      });
    } catch (e) { /* fail soft — local state already applied regardless */ }
  }

  // Desktop-only side panel: fills the dead space beyond the centered
  // main column on wide screens. Fetches once per page load (cached);
  // only fetches when the layout is actually Desktop, since CSS hides
  // the panel entirely otherwise.
  //
  // Lives in a real flex row with #main (.source-body-row in
  // index.html) rather than position:fixed — el.hidden = true/false
  // here is all that's needed to add/remove it (and its resizer
  // handle) from that row entirely; #main automatically reclaims the
  // space via its own flex:1, no manual width/margin coordination
  // required. That's a SEPARATE mechanism from the drag-to-resize
  // width below: el.hidden fully removes the panel for layout modes
  // where it never belongs (Mobile, Scroll, Columns, fullscreen);
  // the width (--today-panel-w) is what a reader controls directly by
  // dragging, including collapsing it to 0 — replaces the old
  // "Hide this panel" checkbox, reversible by dragging back out
  // instead of re-checking a box.
  async function renderDesktopSidePanel() {
    const el = document.getElementById("desktopSidePanel");
    const resizer = document.getElementById("todayPanelResizer");
    if (!el) return;
    if (getLayoutMode() !== "desktop") {
      el.hidden = true;
      if (resizer) resizer.hidden = true;
      return;
    }
    // Scroll's whole point is a calm, centered, one-story feed — a stats
    // dashboard pinned to the right undermines that (visually pulls the
    // page off-center even though #main itself is still truly centered).
    // Columns mode needs every inch of width for its columns for the same
    // reason, just more so. Hidden only while actually on Read in either
    // mode; reappears the moment either condition changes.
    if (activeTab === "buzz" || (activeTab === "read" && (getReadDisplay() === "scroll" || getReadDisplay() === "columns" || readerFullscreen))) {
      el.hidden = true;
      if (resizer) resizer.hidden = true;
      return;
    }
    el.hidden = false;
    if (resizer) resizer.hidden = false;
    applyTodayPanelWidth(el);
    wireTodayPanelResizer();
    await syncPanelPrefsFromAccount();
    applyTodayPanelWidth(el); // re-apply in case sync just seeded a first-visit width

    if (isTodayPanelCollapsed()) {
      // Width is 0 (or effectively invisible) — overflow:hidden on the
      // panel clips content regardless, so there's nothing worth
      // rendering (or fetching data for) until a reader drags it back
      // open. The resizer handle stays visible/draggable the whole
      // time; it's a sibling element, unaffected by the panel's own
      // width collapsing.
      el.innerHTML = "";
      return;
    }

    const rows = await topPublicationRows();
    el.innerHTML = `<div class="panel-head"><div class="panel-head-text"><span class="desktop-bsky-rail-head">Your top publications</span></div><button type="button" class="btn top-pub-edit">Edit</button></div>${topPublicationsBodyHtml(rows)}`;
  }

  // ---------------------------------------------------------------
  // Your top publications: the sources the reader marked "Top source"
  // (up to 10), each with its newest story, most recent first. The order
  // is printed under the title. Nothing is scored; no counts of any kind.
  // Lives in the desktop right rail and on top of Buzz on phones. The
  // choice itself is the existing per-source mode (held on the device when
  // signed out, in My Feed when signed in), so no new data is stored.
  // ---------------------------------------------------------------
  function topPublicationNames() {
    const modes = currentUser ? (myFeed ? Array.from(myFeed.modes.entries()) : []) : Object.entries(readHeldFeedEdits());
    return modes.filter(([, m]) => m === "top").map(([o]) => o);
  }
  let topPubWireCache = null; // { at, items }
  async function topPublicationWire() {
    if (topPubWireCache && Date.now() - topPubWireCache.at < 60000) return topPubWireCache.items;
    let items = [];
    try { items = await api("/api/dispatches"); } catch (e) { items = []; }
    topPubWireCache = { at: Date.now(), items: Array.isArray(items) ? items : [] };
    return topPubWireCache.items;
  }
  async function topPublicationRows() {
    const names = topPublicationNames();
    if (!names.length) return [];
    const wire = await topPublicationWire();
    const newest = new Map();
    for (const d of wire) {
      const o = (d.outlet || d.source || "").trim();
      if (!names.includes(o)) continue;
      const t = new Date(d.date || 0).getTime();
      if (!newest.has(o) || t > new Date(newest.get(o).date || 0).getTime()) newest.set(o, d);
    }
    const rows = names.map((o) => ({ outlet: o, d: newest.get(o) || null }));
    rows.sort((a, b) => new Date(b.d ? b.d.date || 0 : 0) - new Date(a.d ? a.d.date || 0 : 0));
    return rows;
  }
  function topPublicationsBodyHtml(rows) {
    if (!rows.length) {
      return `<p class="top-pub-empty">Pick up to ${TOP_CAP} top publications. Their newest stories will show up here. You can also use the \u22ef on any headline.</p>`;
    }
    return `<p class="top-pub-sub">Newest story from each, most recent first.</p>` + rows.map((r) => {
      if (!r.d) return `<div class="top-pub-row"><div class="top-pub-main"><span class="top-pub-outlet">${escapeHtml(r.outlet)}</span><span class="top-pub-quiet">Nothing new lately</span></div></div>`;
      const link = r.d.link ? ` href="${escapeHtml(r.d.link)}" target="_blank" rel="noopener"` : "";
      return `<div class="top-pub-row"><a class="top-pub-main"${link}><span class="top-pub-outlet">${escapeHtml(r.outlet)} <span class="top-pub-time">${escapeHtml(relTime(r.d.date))}</span></span><span class="top-pub-headline">${escapeHtml(r.d.headline || r.d.title || "")}</span></a>${tuneButton(r.d)}</div>`;
    }).join("");
  }
  function refreshTopPublications() {
    topPubWireCache = null;
    renderDesktopSidePanel();
  }

  // Suggest from what I read. OFF by default. When on, the app keeps a small
  // count on THIS device only (local storage, never sent anywhere): stories you
  // expand or open in the Classic list, and stories you save, per publication,
  // for the last 30 days. It only ever suggests; you tap to add. It never
  // changes the order of anything.
  const READ_ON_KEY = "source_suggest_on";
  const READ_COUNTS_KEY = "source_read_counts";
  const READ_WINDOW_DAYS = 30;
  const READ_MIN = 3;
  function suggestOn() { try { return localStorage.getItem(READ_ON_KEY) === "1"; } catch (_) { return false; } }
  function readCounts() {
    try { const o = JSON.parse(localStorage.getItem(READ_COUNTS_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch (_) { return {}; }
  }
  function writeCounts(o) { try { localStorage.setItem(READ_COUNTS_KEY, JSON.stringify(o)); } catch (_) {} }
  function localDayKey(offsetDays) {
    const d = new Date(Date.now() - (offsetDays || 0) * 86400000);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function pruneCounts(o) {
    const cutoff = localDayKey(READ_WINDOW_DAYS);
    for (const name of Object.keys(o)) {
      for (const day of Object.keys(o[name] || {})) if (day < cutoff) delete o[name][day];
      if (!Object.keys(o[name] || {}).length) delete o[name];
    }
    const names = Object.keys(o);
    if (names.length > 200) {
      names.sort((a, b) => readTotal(o[a]) - readTotal(o[b]));
      names.slice(0, names.length - 200).forEach(n => delete o[n]);
    }
    return o;
  }
  function readTotal(days) { return Object.values(days || {}).reduce((a, b) => a + (Number(b) || 0), 0); }
  function bumpRead(outlet) {
    outlet = (outlet || "").trim();
    if (!outlet) return;
    const o = readCounts();
    const day = localDayKey(0);
    o[outlet] = o[outlet] || {};
    o[outlet][day] = (o[outlet][day] || 0) + 1;
    writeCounts(pruneCounts(o));
  }
  function readSuggestions(registryOutlets, chosen) {
    const o = pruneCounts(readCounts());
    const reg = new Set(registryOutlets);
    return Object.keys(o)
      .filter(n => reg.has(n) && !chosen.includes(n) && feedModeFor(n) !== "hidden" && readTotal(o[n]) >= READ_MIN)
      .map(n => ({ outlet: n, n: readTotal(o[n]) }))
      .sort((a, b) => b.n - a.n || a.outlet.localeCompare(b.outlet))
      .slice(0, 5);
  }
  document.addEventListener("click", (e) => {
    if (!suggestOn()) return;
    const t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    const save = t.closest(".save-btn");
    if (save) {
      try { bumpRead((JSON.parse(save.dataset.savePayload) || {}).outlet); } catch (_) {}
      return;
    }
    const head = t.closest(".mc-head");
    const open = t.closest(".mc-open, .mc-img-link");
    if (!head && !open) return;
    if (head && head.getAttribute("aria-expanded") === "true") return; // closing a row is not reading it
    const holder = t.closest(".mc-row");
    const tb = holder && holder.querySelector(".tune-btn");
    if (!tb) return;
    try { const sx = JSON.parse(tb.dataset.tune); if (sx && sx.source_type !== "custom") bumpRead(sx.outlet); } catch (_) {}
  }, true);


  // ---------------------------------------------------------------
  // Stories row: the reader's Top sources as a row of tiles above the Read
  // list on phones (like the Substack app's top row). Tiles are the existing
  // per-source "top" mode, so nothing new is stored on the server. Order is
  // latest post first and is printed under the row. The orange dot means that
  // source posted something since you last opened its tile; the seen times are
  // kept on this device only (localStorage). Tapping a tile opens a sheet of
  // that source's recent stories, newest first. No counts anywhere.
  // ---------------------------------------------------------------
  const STORY_SEEN_KEY = "source_story_seen";
  const STORY_TILE_COLORS = ["#2E5F82", "#6b4f9a", "#1f7a6b", "#8a4a2a", "#3d4655", "#7a3f63"];
  function storySeenMap() {
    try { const o = JSON.parse(localStorage.getItem(STORY_SEEN_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch (_) { return {}; }
  }
  function storySeenWrite(o) { try { localStorage.setItem(STORY_SEEN_KEY, JSON.stringify(o)); } catch (_) {} }
  function storyInitials(name) {
    const w = String(name || "").replace(/^the\s+/i, "").split(/[\s\-\u2014]+/).filter(Boolean);
    if (!w.length) return "?";
    return (w.length === 1 ? w[0].slice(0, 2) : w[0][0] + w[1][0]).toUpperCase();
  }
  function storyTileColor(name) {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return STORY_TILE_COLORS[h % STORY_TILE_COLORS.length];
  }
  function storiesForOutlet(wire, outlet) {
    const regs = muteRegexes();
    return wire
      .filter(d => (d.outlet || d.source || "").trim() === outlet)
      .filter(d => !regs.length || !mutedWordsIn(d, regs).length)
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  }
  async function setStoryFilter(outlet) {
    const t0 = document.querySelector("#storiesRow .stories-tiles");
    storyTilesScroll = t0 ? t0.scrollLeft : 0;
    if (storyFilter && storyFilter.outlet === outlet) storyFilter = null;
    else {
      storyFilter = { outlet, keys: Array.from(activeSprayKeys).sort().join(",") };
      const wire = await topPublicationWire();
      const list = storiesForOutlet(wire, outlet);
      if (list.length) { const seen = storySeenMap(); seen[outlet] = new Date(list[0].date || 0).getTime(); storySeenWrite(seen); }
    }
    renderReadBody(lastAllShown, lastTrending);
    if (document.body.dataset.layout !== "desktop") window.scrollTo(0, 0);
  }
  async function maybeStoriesRow() {
    if (coverageView) { document.getElementById("storiesRow")?.remove(); return; }
    try {
      if (activeTab !== "read") return;
      const main = document.getElementById("main");
      if (!main || main.classList.contains("read-columns") || document.getElementById("storiesRow") || document.querySelector(".onboarding")) return;
      // Phones and single-column views: top of #main. Desktop two-pane views:
      // top of the list column, so the grid isn't disturbed.
      const host = document.getElementById("readerFeed") || main;
      // Insert the row's box right away (its height is reserved in CSS) and fill
      // it in below, so the list never jumps down when the data arrives.
      const el = document.createElement("div");
      el.id = "storiesRow";
      el.className = "stories-row";
      const lastTop = Array.from(host.querySelectorAll(".mc-list .mc-row.mc-top")).pop();
      // Place the row AFTER the whole Top Stories block (its footer), never between the
      // last story and the footer.
      const tsFoot = Array.from(host.querySelectorAll(".ts-foot")).pop();
      if (storyFilter || !lastTop) host.insertAdjacentElement("afterbegin", el);
      else (tsFoot || lastTop).insertAdjacentElement("afterend", el);
      try { await ensureMyFeedLoaded(); } catch (_) {}
      const names = topPublicationNames();
      const wire = names.length ? await topPublicationWire() : [];
      if (activeTab !== "read" || !el.isConnected) { el.remove(); return; }
      const seen = storySeenMap();
      let changed = false;
      const tiles = names.map((o) => {
        const list = storiesForOutlet(wire, o);
        const newest = list.length ? new Date(list[0].date || 0).getTime() : 0;
        if (newest && seen[o] == null) { seen[o] = newest; changed = true; } // first time: nothing is "new" yet
        return { o, newest, isNew: !!(newest && seen[o] != null && newest > seen[o]) };
      });
      if (changed) storySeenWrite(seen);
      tiles.sort((a, b) => b.newest - a.newest);
      const active = storyFilter && names.includes(storyFilter.outlet) ? storyFilter.outlet : null;
      const tileHtml = tiles.map(t => `<button type="button" class="story-tile${t.o === active ? " is-active" : ""}" data-outlet="${escapeHtml(t.o)}" aria-pressed="${t.o === active ? "true" : "false"}" aria-label="${escapeHtml(t.o)}${t.isNew && t.o !== active ? ", new stories" : ""}"><span class="story-tile-box" style="background:${storyTileColor(t.o)}">${escapeHtml(storyInitials(t.o))}${t.isNew && t.o !== active ? `<span class="story-dot" aria-hidden="true"></span>` : ""}</span><span class="story-tile-name">${escapeHtml(t.o)}</span></button>`).join("");
      let capHtml;
      if (active) {
        const list = storiesForOutlet(wire, active);
        const support = list.map(tipSubscribeInfo).find(Boolean);
        const lead = list[0] || { outlet: active, source: active };
        capHtml = `<div class="stories-filter"><span class="stories-filter-text">${list.length ? "Showing only" : "Nothing lately from"} <strong>${escapeHtml(active)}</strong>${list.length ? ", newest first." : "."} Top Stories is paused.</span><span class="stories-filter-tools">${support ? `<a class="mc-support" href="${escapeHtml(support.url)}" target="_blank" rel="noopener" aria-label="${escapeHtml(support.label)}">Support</a>` : ""}${tuneButton(lead)}<button type="button" class="stories-filter-clear" id="storyClear">Show everything</button></span></div>`;
      } else {
        capHtml = tiles.length
          ? `<div class="stories-cap">Your top sources, latest post first. An orange dot means something new.</div>`
          : `<div class="stories-cap stories-cap-empty">Pick 3 to 10 sources. A dot shows when one has something new.</div>`;
      }
      const emptyTiles = [0, 1, 2].map(() => `<button type="button" class="story-tile top-pub-edit" aria-label="Pick your top sources"><span class="story-tile-box story-add-box">+</span></button>`).join("");
      const headHtml = `<div class="stories-head"><span class="stories-head-title">Top sources</span><button type="button" class="stories-head-link top-pub-edit">${tiles.length ? "Edit" : "Set these"}</button></div>`;
      el.innerHTML = `
        ${active ? "" : headHtml}
        <div class="stories-tiles">${tiles.length ? tileHtml : emptyTiles}</div>
        ${capHtml}`;
      const strip = el.querySelector(".stories-tiles");
      if (strip && storyTilesScroll) { strip.scrollLeft = storyTilesScroll; storyTilesScroll = 0; }
      const clr = el.querySelector("#storyClear");
      if (clr) clr.addEventListener("click", () => { if (storyFilter) setStoryFilter(storyFilter.outlet); });
      el.querySelectorAll(".story-tile[data-outlet]").forEach(b => b.addEventListener("click", () => setStoryFilter(b.dataset.outlet)));
    } catch (e) { /* the row is a nicety; never break Read */ }
  }
  function closeStorySheet() { const el = document.getElementById("storySheetOverlay"); if (el) el.remove(); }
  async function openStorySheet(outlet) {
    closeStorySheet();
    const wire = await topPublicationWire();
    const list = storiesForOutlet(wire, outlet).slice(0, 8);
    const seen = storySeenMap();
    if (list.length) { seen[outlet] = new Date(list[0].date || 0).getTime(); storySeenWrite(seen); }
    const support = list.map(tipSubscribeInfo).find(Boolean);
    const lead = list[0] || { outlet, source: outlet };
    const el = document.createElement("div");
    el.id = "storySheetOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card story-sheet">
        <div class="spray-picker-head">
          <span class="story-sheet-id"><span class="story-tile-box story-sheet-box" style="background:${storyTileColor(outlet)}">${escapeHtml(storyInitials(outlet))}</span><span><strong>${escapeHtml(outlet)}</strong><span class="story-sheet-sub">Recent stories, newest first</span></span></span>
          <span class="story-sheet-tools">${support ? `<a class="mc-support" href="${escapeHtml(support.url)}" target="_blank" rel="noopener" aria-label="${escapeHtml(support.label)}">Support</a>` : ""}${tuneButton(lead)}<button class="spray-picker-close" id="storySheetClose" aria-label="Close">\u00d7</button></span>
        </div>
        ${list.length ? list.map(d => `<a class="story-sheet-row" href="${escapeHtml(d.link || "#")}" target="_blank" rel="noopener"><span class="story-sheet-title">${escapeHtml(d.headline || d.title || "")}</span><span class="story-sheet-time">${escapeHtml(relTime(d.date))}</span></a>`).join("") : `<p class="top-pub-empty">Nothing from ${escapeHtml(outlet)} in the last few days.</p>`}
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el || e.target.closest("#storySheetClose")) { closeStorySheet(); const r = document.getElementById("storiesRow"); if (r) r.remove(); maybeStoriesRow(); } });
  }

  // Edit your top publications: search the registry and tap to add or remove.
  // Same per-source "top" mode the three-dot sheet sets, so nothing new is stored.
  function closeTopPicker() { const el = document.getElementById("topPickOverlay"); if (el) el.remove(); }
  async function openTopPicker() {
    closeTopPicker();
    if (!sourcesRegistryCache) {
      try {
        const reg = await api("/api/sources");
        sourcesRegistryCache = (Array.isArray(reg) ? reg : []).filter(r => r.feed_type !== "journalist");
      } catch (e) { sourcesRegistryCache = []; }
    }
    const seen = new Set();
    const outlets = [];
    for (const r of sourcesRegistryCache) {
      const o = (r.outlet || "").trim();
      if (!o || seen.has(o)) continue;
      seen.add(o); outlets.push(o);
    }
    outlets.sort((a, b) => a.localeCompare(b));
    const el = document.createElement("div");
    el.id = "topPickOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span><strong>Your top publications</strong></span>
          <button class="spray-picker-close" id="topPickClose" aria-label="Close">\u00d7</button>
        </div>
        <p class="spray-picker-sub" id="topPickCount"></p>
        <div class="top-suggest">
          <button type="button" class="top-suggest-switch" id="topSuggestSwitch" role="switch" aria-checked="false">
            <span class="top-suggest-label">Suggest from what I read</span>
            <span class="rel-switch" aria-hidden="true"><span class="rel-knob"></span></span>
          </button>
          <p class="top-suggest-sub" id="topSuggestSub"></p>
          <div id="topSuggestList"></div>
        </div>
        <div class="top-share">
          <div class="top-share-title">Share this list</div>
          <input type="text" id="topShareBy" class="top-pick-search" maxlength="40" placeholder="Name on the card (blank = anonymous)" autocomplete="off">
          <button type="button" class="btn top-share-btn" id="topShareBtn">Share my top publications</button>
          <p class="top-suggest-sub" id="topShareSub">Shares a snapshot of the publications above, as a link and a card. Only the names are shared.</p>
        </div>
        <input type="text" id="topPickSearch" class="top-pick-search" placeholder="Search publications" autocomplete="off">
        <div id="topPickList" class="top-pick-list"></div>
      </div>`;
    document.body.appendChild(el);
    const listEl = el.querySelector("#topPickList");
    const countEl = el.querySelector("#topPickCount");
    const input = el.querySelector("#topPickSearch");
    const sw = el.querySelector("#topSuggestSwitch");
    const subEl = el.querySelector("#topSuggestSub");
    const sugEl = el.querySelector("#topSuggestList");
    function paintSuggest(names) {
      const on = suggestOn();
      sw.setAttribute("aria-checked", on ? "true" : "false");
      sw.classList.toggle("on", on);
      if (!on) {
        subEl.textContent = "Off. When on, SOURCE! counts the stories you open or save on this device only, and suggests publications you read a lot. Nothing is sent anywhere, and nothing is added unless you tap.";
        sugEl.innerHTML = "";
        return;
      }
      const sug = readSuggestions(outlets, names);
      subEl.innerHTML = sug.length
        ? `Counted on this device for the last ${READ_WINDOW_DAYS} days. <button type="button" class="caption-link" id="topSuggestClear">Clear what it\u2019s counted</button>`
        : `Counting on this device. Nothing to suggest yet; open a few stories in the Classic list. <button type="button" class="caption-link" id="topSuggestClear">Clear what it\u2019s counted</button>`;
      sugEl.innerHTML = sug.map(x => `<div class="top-pick-row"><span class="top-pick-name">${escapeHtml(x.outlet)}<span class="top-suggest-why">You opened or saved ${x.n} stor${x.n === 1 ? "y" : "ies"} from them in the last ${READ_WINDOW_DAYS} days.</span></span><button type="button" class="btn top-pick-btn" data-outlet="${escapeHtml(x.outlet)}">+ Add</button></div>`).join("");
    }
    function paint() {
      const q = input.value.trim().toLowerCase();
      const names = topPublicationNames();
      paintSuggest(names);
      countEl.textContent = `${names.length} of ${TOP_CAP} chosen. Their newest stories sit at the top of your list.`;
      let rows = outlets.filter(o => !q || o.toLowerCase().includes(q));
      if (!q) rows = [...rows.filter(o => names.includes(o)), ...rows.filter(o => !names.includes(o))];
      rows = rows.slice(0, 80);
      listEl.innerHTML = rows.length ? rows.map(o => {
        const on = names.includes(o);
        return `<div class="top-pick-row"><span class="top-pick-name">${escapeHtml(o)}</span><button type="button" class="btn top-pick-btn${on ? " on" : ""}" data-outlet="${escapeHtml(o)}" aria-pressed="${on}">${on ? "\u2713 Top" : "+ Add"}</button></div>`;
      }).join("") : `<p class="top-pub-empty">No match. Add a feed from the + Add menu on Read.</p>`;
    }
    // Share this list: a stored public snapshot (names + optional byline).
    const shBy = el.querySelector("#topShareBy");
    const shBtn = el.querySelector("#topShareBtn");
    const shSub = el.querySelector("#topShareSub");
    let sharedList = null;
    function paintShare() {
      shBtn.textContent = sharedList && sharedList.is_public ? "Update and share again" : "Share my top publications";
      if (sharedList && sharedList.hidden) {
        shSub.textContent = "A moderator has hidden your shared list, so its link no longer works. Your list itself is untouched.";
        shBtn.disabled = true;
        return;
      }
      shSub.innerHTML = sharedList && sharedList.is_public
        ? `Shared. Changes you make above don\u2019t reach the link until you update it. <button type="button" class="caption-link" id="topShareStop">Stop sharing</button>`
        : "Shares a snapshot of the publications above, as a link and a card. Only the names are shared.";
    }
    if (currentUser) {
      api("/api/my/top-list").then(r => { sharedList = r && r.list; if (sharedList) shBy.value = sharedList.byline || ""; paintShare(); }).catch(() => {});
    }
    shBtn.addEventListener("click", async () => {
      if (!requireSignIn("Sign in to share your list.", () => shBtn.click())) return;
      const names = topPublicationNames();
      if (!names.length) { toast("Add at least one top publication first."); return; }
      shBtn.disabled = true;
      try {
        const r = await api("/api/my/top-list", { method: "PUT", body: JSON.stringify({ names, is_public: true, byline: shBy.value }) });
        sharedList = r.list;
        paintShare();
        const url = location.origin + "/source/?top=" + sharedList.slug;
        const text = "The publications I read first:\n" + url;
        if (navigator.share) { try { await navigator.share({ text }); } catch (_) {} }
        else { try { await navigator.clipboard.writeText(text); toast("Link copied."); } catch (_) { toast(url); } }
      } catch (e) { toast((e && e.message) || "Couldn\u2019t share the list."); }
      shBtn.disabled = false;
    });
    el.addEventListener("click", async (e) => {
      if (!(e.target.closest && e.target.closest("#topShareStop"))) return;
      try { const r = await api("/api/my/top-list", { method: "PUT", body: JSON.stringify({ is_public: false }) }); sharedList = r.list; paintShare(); toast("Stopped sharing. The link no longer works."); } catch (_) { toast("Couldn\u2019t stop sharing. Try again."); }
    });
    sw.addEventListener("click", () => {
      try { localStorage.setItem(READ_ON_KEY, suggestOn() ? "0" : "1"); } catch (_) {}
      paint();
    });
    el.addEventListener("click", (e) => {
      if (e.target.closest && e.target.closest("#topSuggestClear")) {
        try { localStorage.removeItem(READ_COUNTS_KEY); } catch (_) {}
        toast("Cleared. Nothing is counted until you read more.");
        paint();
      }
    });
    sugEl.addEventListener("click", async (e) => {
      const b = e.target.closest(".top-pick-btn");
      if (!b) return;
      b.disabled = true;
      await setFeedMode({ source_type: "admin_outlet", outlet: b.dataset.outlet }, b.dataset.outlet, "top");
      paint();
    });
    listEl.addEventListener("click", async (e) => {
      const b = e.target.closest(".top-pick-btn");
      if (!b) return;
      const o = b.dataset.outlet;
      const on = topPublicationNames().includes(o);
      b.disabled = true;
      await setFeedMode({ source_type: "admin_outlet", outlet: o }, o, on ? "on" : "top");
      paint();
    });
    input.addEventListener("input", paint);
    el.addEventListener("click", (e) => { if (e.target === el) closeTopPicker(); });
    el.querySelector("#topPickClose").addEventListener("click", closeTopPicker);
    paint();
    input.focus();
  }
  document.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest(".top-pub-edit")) openTopPicker();
  });

  let actionsExpanded = false;

  const HIDE_ACTIONS_KEY = "source_share_actions_hidden";
  function actionsHidden() { try { return localStorage.getItem(HIDE_ACTIONS_KEY) === "1"; } catch (_) { return false; } }

  function rackHtml(title, detail, buttons) {
    return `<div class="rack"><div class="rack-text"><div class="rack-name">${title}</div><div class="rack-detail">${detail}</div></div>${buttons}</div>`;
  }

  // The shows and channels in Play, one row each, with the same three-dot sheet.
  const openRacks = new Set();
  function followedFrom(items, custom, isMine) {
    const by = new Map();
    items.forEach(d => { const c = videoChannelOf(d); if (c && !by.has(c)) by.set(c, d); });
    custom.filter(isMine).forEach(c => {
      const d = by.get(c.name) || { outlet: c.name };
      by.set(c.name, Object.assign({}, d, { reader_added: true, custom_source_id: c.id, feed_url: c.feed_url }));
    });
    return [...by].map(([name, d]) => ({ name, d })).sort((a, b) => a.name.localeCompare(b.name));
  }

  function followMode(kind, name) {
    const was = videosPill;
    videosPill = kind;
    const mode = videoModeFor(name);
    videosPill = was;
    return mode;
  }

  function followRackHtml(kind, title, rows, word) {
    const open = openRacks.has(kind);
    const labels = { top: "Top " + word, fold: "Showing fewer", hidden: "Hidden" };
    let html = `<div class="rack"><button type="button" class="rack-text rack-open" data-kind="${kind}" aria-expanded="${open}"><span class="rack-name">${title} ${open ? "\u25be" : "\u25b8"}</span><span class="rack-detail">${rows.length ? `${rows.length} ${word}${rows.length === 1 ? "" : "s"}` : "Nothing here yet."}</span></button>`
      + `<button type="button" class="share-link rack-open" data-kind="${kind}" aria-expanded="${open}">${open ? "Done" : "Edit"}</button>`
      + (rows.length ? `<button type="button" class="btn share-${kind}">Share</button>` : "") + `</div>`;
    if (open) html += `<div class="follow-row"><button type="button" class="share-link" id="${kind === "podcasts" ? "showsAdd" : "channelsAdd"}">+ Add a ${word}</button></div>` + rows.map((r, i) => {
      const mode = followMode(kind, r.name);
      return `<div class="follow-row"><div class="rack-text"><div>${escapeHtml(r.name)}</div>${mode === "on" ? "" : `<div class="rack-detail">${labels[mode] || ""}</div>`}</div><button type="button" class="follow-dots" data-kind="${kind}" data-i="${i}" aria-label="Options for ${escapeHtml(r.name)}">${DOTS_SVG}</button></div>`;
    }).join("");
    return html;
  }

  function racksHtml(topNames, packs, follows) {
    const n = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
    let html = `<h2 class="share-h">Your racks</h2>`;
    html += rackHtml("News sources", topNames.length ? escapeHtml(topNames.join(", ")) : "Pick your top sources to share them.",
      `<button type="button" class="share-link top-pub-edit">Edit</button>${topNames.length ? `<button type="button" class="btn" id="shareSources">Share</button>` : ""}`);
    const share = (cls, extra) => `<button type="button" class="btn ${cls}"${extra || ""}>Share</button>`;
    html += followRackHtml("podcasts", "Podcasts", follows.podcasts, "show");
    html += followRackHtml("youtube", "Channels", follows.youtube, "channel");
    if (!packs.length) html += rackHtml("Packs", "Follow or make a Pack and it shows here.", `<button type="button" class="share-link" id="packsEdit">Edit</button>`);
    else {
      html += `<div class="share-head"><h3 class="share-sub">Packs</h3><button type="button" class="share-link" id="packsEdit">Edit</button></div>`;
      packs.forEach(m => {
        html += rackHtml(escapeHtml(m.name), m.is_public === false || m.is_public === 0 ? "Private" : "Pack",
          share("share-pack", ` data-slug="${escapeHtml(m.slug)}" data-name="${escapeHtml(m.name)}" data-private="${m.is_public === false || m.is_public === 0 ? 1 : ""}"`));
      });
    }
    return html;
  }

  // Plain text through the phone's share sheet. Podcast feed addresses are left
  // out on purpose: paid feeds carry a personal key in the address.
  async function sharePlainList(title, lines) {
    const text = `${title}\n${lines.join("\n")}`;
    if (navigator.share) { try { await navigator.share({ title, text }); } catch (e) { /* cancelled */ } return; }
    try { await navigator.clipboard.writeText(text); toast("List copied"); } catch (e) { toast("Couldn\u2019t copy the list."); }
  }

  async function sharePack(el) {
    const { slug, name } = el.dataset;
    if (el.dataset.private) {
      if (!window.confirm(`Sharing makes \u201c${name}\u201d public. Anyone with the link can see it. Continue?`)) return;
      try { await api("/api/mixes/" + encodeURIComponent(slug), { method: "PUT", body: JSON.stringify({ is_public: true }) }); }
      catch (e) { toast((e && e.message) || "Couldn\u2019t share that Pack."); return; }
      await renderBuzz();
      toast("Pack is public. Tap Share again to send it.");
      return;
    }
    await doShare(location.origin + "/source/?pack=" + encodeURIComponent(slug), name);
  }

  async function shareSourceList(btn) {
    if (!requireSignIn("Sign in to share your list.", () => btn.click())) return;
    btn.disabled = true;
    try {
      const old = await api("/api/my/top-list");
      const r = await api("/api/my/top-list", { method: "PUT", body: JSON.stringify({ names: topPublicationNames(), is_public: true, byline: (old && old.list && old.list.byline) || "" }) });
      await doShare(location.origin + "/source/?top=" + r.list.slug, "The publications I read first");
    } catch (e) { toast((e && e.message) || "Couldn\u2019t share the list."); }
    btn.disabled = false;
  }

  // Best of Bluesky in the Top Stories look, in time order.
  let blueskyShowAll = false;
  function blueskyTopHtml(posts) {
    const all = posts.filter(d => d.link).sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
    const five = blueskyShowAll ? all : all.slice(0, 5);
    if (!five.length) return "";
    return `<section class="bsk-top"><div class="rel-group plain top-head ts-head"><div class="ts-band"><span class="ts-band-title">Best of Bluesky</span></div><div class="ts-rule">Top recent posts</div></div>`
      + five.map(d => `<a class="bsk-row" href="${escapeHtml(d.link)}" target="_blank" rel="noopener"><span class="bsk-body"><span class="bsk-meta"><span>${escapeHtml(d.outlet || "")}</span><span>${d.date ? relTime(d.date) : ""}</span></span><span class="bsk-title">${escapeHtml(d.title)}</span></span></a>`).join("")
      + (all.length > 5 ? `<button type="button" class="share-link" id="bskyAll">${blueskyShowAll ? "Show fewer" : "See all"}</button>` : "")
      + `</section>`;
  }

  async function renderBuzz() {
    const main = document.getElementById("main");
    const keepY = main.querySelector(".share-tab") ? (window.scrollY || 0) : null;
    if (keepY === null) main.innerHTML = stateBlock({ spin: true });
    const [actionsResult, postsResult, packsResult, customResult, barResult, showsResult, channelsResult] = await Promise.allSettled([
      api("/api/actions-feed"),
      fetchItemsForSprayKey("__bluesky"),
      loadMyMixes(true),
      currentUser ? api("/api/my/custom-sources") : Promise.resolve([]),
      loadSprayBar(true),
      fetchItemsForSprayKey("__podcasts"),
      fetchItemsForSprayKey("__youtube"),
    ]);
    if (activeTab !== "buzz") return;
    const list = r => r.status === "fulfilled" && Array.isArray(r.value) ? r.value : [];
    const actions = list(actionsResult), posts = list(postsResult), custom = list(customResult);
    // Packs you made, then Packs you follow (followed ones are already public).
    const own = list(packsResult).filter(m => !m.is_official && !m.is_my_feed);
    const bar = barResult.status === "fulfilled" && barResult.value ? barResult.value.sprays || [] : [];
    const packs = own.concat(bar.filter(b => !list(packsResult).some(m => m.slug === b.slug)));

    let html = `<div class="source-single-col-screen share-tab">`;
    if (actions.length > 0) {
      html += actionsHidden()
        ? `<button type="button" class="share-link" id="actionsShow">Show What you can do</button>`
        : `<div class="share-head"><h2 class="share-h">What you can do</h2><button type="button" class="share-link" id="actionsHide">Hide</button></div>${renderActionsSection(actions)}`;
    }
    html += youDidReadRowHtml();
    const follows = {
      podcasts: followedFrom(list(showsResult), custom, c => c.is_podcast),
      youtube: followedFrom(list(channelsResult), custom, c => c.is_video),
    };
    html += racksHtml(topPublicationNames(), packs, follows);
    html += blueskyTopHtml(posts);
    main.innerHTML = html + `</div>`;
    if (keepY !== null) window.scrollTo(0, keepY);

    main.querySelectorAll(".rack-open").forEach(el => el.addEventListener("click", () => {
      const k = el.dataset.kind;
      if (openRacks.has(k)) openRacks.delete(k); else openRacks.add(k);
      renderBuzz();
    }));
    main.querySelectorAll(".follow-dots").forEach(el => el.addEventListener("click", () => {
      const kind = el.dataset.kind, row = follows[kind][+el.dataset.i], d = row.d;
      videosPill = kind; // the sheet saves to whichever list is selected
      openVideoTuneSheet(Object.assign({}, sprayableSource(d) || {}, {
        outlet: row.name, video: true, podcast: kind === "podcasts", support_url: d.tip_url || d.subscribe_url || "",
        reader_added: !!d.reader_added, custom_source_id: d.custom_source_id,
      }));
    }));

    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener("click", () => fn(el)); };
    const setHidden = v => { try { localStorage.setItem(HIDE_ACTIONS_KEY, v); } catch (_) {} renderBuzz(); };
    on("actionsHide", () => setHidden("1"));
    on("actionsShow", () => setHidden("0"));
    on("actionsExpandToggle", () => { actionsExpanded = !actionsExpanded; renderBuzz(); });
    on("shareSources", shareSourceList);
    on("bskyAll", () => { blueskyShowAll = !blueskyShowAll; renderBuzz(); });
    main.querySelectorAll(".share-pack").forEach(el => el.addEventListener("click", () => sharePack(el)));
    on("showsAdd", () => { if (requireSignIn("Sign in to add a podcast.", () => openAddPodcastSheet())) openAddPodcastSheet(); });
    on("channelsAdd", () => startAddChannel());
    on("packsEdit", () => { switchTab("sources"); });
    const shared = kind => follows[kind].filter(r => followMode(kind, r.name) !== "hidden");
    main.querySelectorAll(".share-podcasts").forEach(el => el.addEventListener("click", () =>
      sharePlainList("Podcasts I listen to", shared("podcasts").map(r => r.name))));
    main.querySelectorAll(".share-youtube").forEach(el => el.addEventListener("click", () =>
      sharePlainList("Channels I watch", shared("youtube").map(r => {
        const id = String(r.d.feed_url || "").match(/channel_id=(UC[\w-]{22})/);
        return id ? `${r.name} https://www.youtube.com/channel/${id[1]}` : r.name;
      }))));
  }

  function renderActionsSection(actions) {
    const [top, ...rest] = actions;
    let html = "";
    if (top) {
      const excerpt = (top.excerpt || "").trim();
      html += `<p class="section-sub">Latest from Rogan's List</p>`;
      html += `
        <div class="card">
          <a class="card-link" href="${escapeHtml(top.link || "#")}" target="_blank" rel="noopener">
            <div class="card-body">
              <div class="card-text">
                <div class="card-title">${escapeHtml(top.title || "")}</div>
                ${excerpt ? `<div class="card-excerpt">${escapeHtml(excerpt.slice(0, 160))}</div>` : ""}
              </div>
              ${top.image ? `<img class="card-thumb loaded" src="${escapeHtml(top.image)}" alt="" loading="lazy" onerror="this.classList.remove('loaded')">` : ""}
            </div>
          </a>
        </div>`;
    }
    if (rest.length > 0) {
      if (actionsExpanded) {
        html += `<div class="card">` + rest.map(a => `
          <a class="card-link plain-row" href="${escapeHtml(a.link || "#")}" target="_blank" rel="noopener">${escapeHtml(a.title || "")}</a>
        `).join("") + `</div>`;
        html += `<button class="link-toggle" id="actionsExpandToggle">Show less</button>`;
      } else {
        html += `<button class="link-toggle" id="actionsExpandToggle">See ${rest.length} more from Rogan's List →</button>`;
      }
    }
    return html;
  }

  function renderBluePost(p, extraClass) {
    const cls = typeof extraClass === "string" ? ` ${extraClass}` : "";
    return `
      <a class="card card-link${cls}" href="${escapeHtml(p.link || p.postUrl || "#")}" target="_blank" rel="noopener" style="display:block;">
        <div class="card-meta"><span>${escapeHtml(p.author || p.outlet || "")}</span><span>${relTime(p.indexedAt || p.date)}</span></div>
        <div class="card-title">${escapeHtml(p.text || p.title || "")}</div>
      </a>`;
  }

  // ---------------------------------------------------------------
  // Standalone (installed/Home-Screen) detection — used to explain a
  // real, known limitation: on iOS specifically, an installed web app
  // runs in a separate storage context from Safari. The sign-in email's
  // link always opens in Safari (Mail can't launch straight into an
  // installed web app), so a cookie/token set there doesn't carry over
  // to the docked app today. This is a genuine platform gap that only
  // goes away with a real native (Capacitor) wrap or a dedicated device-
  // pairing flow — neither built yet. Rather than let sign-in silently
  // "not stick" with no explanation, tell the reader plainly.
  // ---------------------------------------------------------------
  function isStandaloneApp() {
    return (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true;
  }

  // ---------------------------------------------------------------
  // YOU — account + shareable reading list. Maps to Account +
  // RSS Packs/custom-sources management.
  // ---------------------------------------------------------------
  // The emailed-code sign-in form, mountable anywhere: the You tab's card
  // and the sign-in sheet that opens at the moment of a gated action.
  // `card` is the container element; opts.title is the prompt line;
  // opts.onSignedIn runs after the session is established.
  function mountSignInForm(card, opts) {
    opts = opts || {};
    card.innerHTML = `
      <div class="card-meta"><span>ACCESS</span></div>
      <div class="card-title" style="margin-bottom:10px;">${escapeHtml(opts.title || "Sign in to continue.")}</div>
      <input id="youEmail" type="email" placeholder="you@domain.com" enterkeyhint="send" autocomplete="email" autocapitalize="none" autocorrect="off" data-reveal-next="youSendLink"
        style="width:100%; padding:9px; background:var(--bg); border:1px solid var(--line); color:var(--ink); font-family:var(--body); margin-bottom:8px; border-radius:8px;">
      <button class="btn primary" id="youSendLink">SEND ME A SIGN-IN CODE</button>
      ${isStandaloneApp() ? `<p style="font-size:12.5px; color: var(--ink-muted); margin-top:10px;">Heads up: on an installed/Home-Screen app, the sign-in link opens in your regular browser, not this app — you'll need to sign in there for now. We're working on fixing this for the installed app.</p>` : ""}`;
    const sendBtn = card.querySelector("#youSendLink");
    const emailInput = card.querySelector("#youEmail");
    // Step 1: request. Step 2 (showCodeStep): type the emailed 6-digit
    // code. The emailed link still works as the fallback, so the second
    // step also says so.
    async function requestCode(email) {
      const data = await api("/api/auth/request-link", { method: "POST", body: JSON.stringify({ email, client: "source" }) });
      return data;
    }
    function showCodeStep(email) {
              card.innerHTML = `
        <div class="card-meta"><span>CHECK YOUR EMAIL</span></div>
        <div class="card-title" style="margin-bottom:6px;">Enter the 6-digit code we sent to ${escapeHtml(email)}.</div>
        <input id="youCode" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6"
          autocomplete="one-time-code" enterkeyhint="go" data-reveal-next="youVerifyCode" placeholder="123456" aria-label="6-digit sign-in code"
          style="width:100%; padding:10px; background:var(--bg); border:1px solid var(--line); color:var(--ink); font-family:var(--display); font-size:24px; letter-spacing:6px; text-align:center; margin:8px 0; border-radius:8px;">
        <button class="btn primary" id="youVerifyCode" disabled>SIGN IN</button>
        <p id="youCodeMsg" style="font-size:13px; color: var(--ink-muted); margin:10px 0 0;" aria-live="polite">
          Or tap the link in the same email. It can take a minute, and it may land in spam.
        </p>
        <div style="display:flex; gap:14px; margin-top:12px; font-size:13px;">
          <button class="btn" id="youResend" style="padding:6px 10px;" disabled>Resend code</button>
          <button class="btn" id="youChangeEmail" style="padding:6px 10px;">Use a different email</button>
        </div>`;
      const codeInput = card.querySelector("#youCode");
      const verifyBtn = card.querySelector("#youVerifyCode");
      const resendBtn = card.querySelector("#youResend");
      const msg = card.querySelector("#youCodeMsg");
      let verifying = false;

      let cooldown = 30;
      const tick = setInterval(() => {
        if (!document.body.contains(resendBtn)) { clearInterval(tick); return; }
        cooldown -= 1;
        if (cooldown <= 0) { resendBtn.disabled = false; resendBtn.textContent = "Resend code"; clearInterval(tick); }
        else resendBtn.textContent = `Resend code (${cooldown}s)`;
      }, 1000);
      resendBtn.textContent = "Resend code (30s)";

      async function submitCode() {
        if (verifying) return;
        const code = codeInput.value.replace(/\D/g, "");
        if (code.length !== 6) return;
        verifying = true;
        verifyBtn.disabled = true;
        verifyBtn.textContent = "CHECKING...";
        try {
          const data = await api("/api/auth/verify-code", { method: "POST", body: JSON.stringify({ email, code }) });
          if (data && data.token) setToken(data.token);
          await refreshSession();
          await opts.onSignedIn();
        } catch (e) {
          verifying = false;
          verifyBtn.textContent = "SIGN IN";
          verifyBtn.disabled = codeInput.value.replace(/\D/g, "").length !== 6;
          msg.style.color = "var(--alert)";
          msg.textContent = e.message || "That code didn't work.";
          codeInput.select();
        }
      }
      codeInput.addEventListener("input", () => {
        codeInput.value = codeInput.value.replace(/\D/g, "").slice(0, 6);
        verifyBtn.disabled = codeInput.value.length !== 6;
        // Autofill from the keyboard's one-time-code suggestion lands all
        // six digits at once: submit without another tap.
        if (codeInput.value.length === 6) submitCode();
      });
      codeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submitCode(); });
      verifyBtn.addEventListener("click", submitCode);
      resendBtn.addEventListener("click", async () => {
        resendBtn.disabled = true;
        try {
          await requestCode(email);
          msg.style.color = "var(--ink-muted)";
          msg.textContent = "New code sent. Only the newest one works.";
          cooldown = 30; resendBtn.textContent = "Resend code (30s)";
          const t2 = setInterval(() => {
            if (!document.body.contains(resendBtn)) { clearInterval(t2); return; }
            cooldown -= 1;
            if (cooldown <= 0) { resendBtn.disabled = false; resendBtn.textContent = "Resend code"; clearInterval(t2); }
            else resendBtn.textContent = `Resend code (${cooldown}s)`;
          }, 1000);
        } catch (e) {
          msg.style.color = "var(--alert)";
          msg.textContent = e.message || "Couldn't resend. Try again in a moment.";
          resendBtn.disabled = false;
        }
      });
      card.querySelector("#youChangeEmail").addEventListener("click", () => mountSignInForm(card, opts));
      codeInput.focus();
    }
    emailInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sendBtn.click(); } });
    sendBtn.addEventListener("click", async () => {
      const email = emailInput.value.trim();
      if (!email) return;
      try {
        sendBtn.disabled = true;
        sendBtn.textContent = "SENDING...";
        const data = await requestCode(email);
        if (data && data.code) { showCodeStep(email); return; }
        // Fallback (server without code support): the old link-only confirmation.
        toast("Access link sent!");
        emailInput.disabled = true;
        sendBtn.textContent = "LINK SENT ✓";
        const confirmMsg = document.createElement("p");
        confirmMsg.style.cssText = "font-size:13px; color: var(--ink-muted); margin-top:10px;";
        confirmMsg.textContent = `Check ${email} for a sign-in link (and your spam folder — it can take a minute or two).`;
        sendBtn.insertAdjacentElement("afterend", confirmMsg);
      } catch (e) {
        sendBtn.disabled = false;
        sendBtn.textContent = "SEND ME A SIGN-IN CODE";
        toast(e.message || "Could not send link.");
      }
    });
  }

  // ----- Sign-in sheet: "delay the wall" -----
  // A gated action (Save, Follow, add to an RSS Pack, Create) used to toast
  // and bounce the reader to the You tab, losing their place. Now it opens
  // this sheet over whatever they're doing; after a successful sign-in the
  // sheet closes and the action they tapped runs, in place. The resume
  // closure only survives the emailed CODE path (same page); a tapped
  // magic link reloads the app and drops it, same as before.
  function requireSignIn(reason, resume) {
    if (currentUser) return true;
    openSignInSheet(reason, resume);
    return false;
  }
  function openSignInSheet(reason, resume) {
    closeSignInSheet();
    const el = document.createElement("div");
    el.id = "signInSheetOverlay";
    el.className = "spray-picker-overlay signin-sheet-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head">
          <span>Sign in</span>
          <button class="spray-picker-close" id="signInSheetClose" aria-label="Close">×</button>
        </div>
        <div class="spray-picker-sub">${escapeHtml(reason)} An account is free and keeps your saves and Packs with you.</div>
        <div class="card" id="signInSheetCard" style="margin-bottom:0;"></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeSignInSheet(); });
    el.querySelector("#signInSheetClose").addEventListener("click", closeSignInSheet);
    mountSignInForm(el.querySelector("#signInSheetCard"), {
      title: "We'll email you a 6-digit code.",
      onSignedIn: async () => {
        closeSignInSheet();
        // Pick up everything that depends on being signed in without
        // re-rendering the whole tab (that would lose scroll position and
        // the very row the reader was on).
        myMixesCache = null;
        try { await loadSprayBar(true); } catch (e) { /* non-fatal */ }
        renderDesktopSidePanel();
        renderSprayToggle();
        renderClassicSidebar();
        toast(currentUser ? `Signed in as ${currentUser.email}` : "Signed in.");
        if (typeof resume === "function") {
          try { await resume(); } catch (e) { toast(e.message || "Signed in, but that didn't go through. Try again."); }
        }
      },
    });
    const first = el.querySelector("#youEmail");
    if (first) first.focus();
  }
  function closeSignInSheet() {
    const el = document.getElementById("signInSheetOverlay");
    if (el) el.remove();
  }

  // The You tab is the hub: Sources & RSS Packs is a sub-screen reached from
  // here (activeTab "sources", with a "‹ You" back button), and Contact /
  // Support + Privacy live in the footer. Shared by the signed-in and
  // signed-out versions so both reach Sources and Support.
  function youSourcesRowHtml() {
    return `
      <button class="card you-sources-row" id="youSourcesRow" type="button" style="width:100%; text-align:left; cursor:pointer; margin-bottom:18px;">
        <div class="card-meta"><span>FEEDS</span></div>
        <div class="card-title" style="margin-bottom:4px;">Choose what you read ›</div>
        <div class="section-sub" style="margin:0; font-size:13px;">RSS Packs to follow, feeds to add, and your own to build. No account needed to browse.</div>
      </button>`;
  }
  function youDidReadRowHtml() {
    return `
      <button class="card you-sources-row" id="youDidReadRow" type="button" style="width:100%; text-align:left; cursor:pointer; margin-bottom:18px;">
        <div class="card-title notes-title">Your notes on stories \u203a</div>
        <div class="section-sub" style="margin:0; font-size:13px;">What you made of the news. Private, and they stay attached to the story.</div>
      </button>`;
  }
  function youFooterHtml() {
    return `
      <div class="you-footer" style="margin-top:28px; padding-top:16px; border-top:1px solid var(--line);">
        <a href="/source/support.html" target="_blank" rel="noopener" style="display:block; font-size:15px; font-weight:600; color: var(--ink);">Contact / Support</a>
        <a href="/source/privacy.html" target="_blank" rel="noopener" style="display:block; margin-top:8px; font-size:13px; color: var(--ink-muted);">Privacy Policy</a>
      </div>`;
  }
  function wireYouSourcesRow(root) {
    const row = root.querySelector("#youSourcesRow");
    if (row) row.addEventListener("click", () => switchTab("sources"));
  }

  // ----- "Publications I support" card (You tab, top) -----
  // The reader's list of outlets they pay for or want to back. It is an
  // ordinary RSS Pack named SUPPORT_PACK_NAME (private unless shared), so
  // editing it here edits the same Pack Manage shows. Signed out, the list
  // is held on the device (SUPPORT_LOCAL_KEY) and merged in at sign-in.
  const SUPPORT_LOCAL_KEY = "source_support_local";
  const SUPPORT_SLUG_KEY = "source_support_pack_slug";
  const SUPPORT_CAP = 25;
  function readSupportLocal() {
    try {
      const v = JSON.parse(localStorage.getItem(SUPPORT_LOCAL_KEY) || "null");
      if (v && Array.isArray(v.outlets)) return { outlets: v.outlets.map(String), listed: cleanListedLocal(v.listed), isPublic: !!v.isPublic };
    } catch (e) { /* fall through */ }
    return { outlets: [], listed: [], isPublic: false };
  }
  function cleanListedLocal(arr) {
    return (Array.isArray(arr) ? arr : []).filter(x => x && x.name && x.url).map(x => ({ name: String(x.name), url: String(x.url), support_url: x.support_url ? String(x.support_url) : null }));
  }
  function writeSupportLocal(outlets, isPublic, listed) {
    if (!outlets.length && !(listed || []).length) localStorage.removeItem(SUPPORT_LOCAL_KEY);
    else localStorage.setItem(SUPPORT_LOCAL_KEY, JSON.stringify({ outlets, listed: listed || [], isPublic: !!isPublic }));
  }
  async function loadSupportState() {
    if (!currentUser) {
      const l = readSupportLocal();
      return { signedIn: false, slug: null, outlets: l.outlets, listed: l.listed, customs: [], isPublic: l.isPublic };
    }
    const mixes = await loadMyMixes(true);
    const remembered = localStorage.getItem(SUPPORT_SLUG_KEY);
    const mine = (mixes || []).filter(m => !m.is_official);
    const found = mine.find(m => m.slug === remembered)
      || mine.find(m => (m.name || "").trim().toLowerCase() === SUPPORT_PACK_NAME.toLowerCase());
    if (!found) return { signedIn: true, slug: null, outlets: [], listed: [], customs: [], isPublic: false };
    const full = await api(`/api/mixes/${encodeURIComponent(found.slug)}`);
    const srcs = full.sources || [];
    return {
      signedIn: true,
      slug: found.slug,
      outlets: srcs.filter(x => x.source_type === "admin_outlet").map(x => x.outlet),
      customs: srcs.filter(x => x.source_type === "custom" && x.custom_source_id).map(x => ({ source_type: "custom", custom_source_id: x.custom_source_id })),
      isPublic: !!full.is_public,
      listed: cleanListedLocal(full.listed),
      byline: full.byline || "",
    };
  }
  // Saves the optional public byline on the support Pack (blank = anonymous).
  async function saveSupportByline(st, byline) {
    if (!st.signedIn || !st.slug) throw new Error("Sign in and share the list first.");
    await api(`/api/mixes/${encodeURIComponent(st.slug)}`, { method: "PUT", body: JSON.stringify({ byline }) });
    return { ...st, byline };
  }
  // Writes the list to the account (signed in) or the device (signed out).
  // Returns the new state. Removing the last outlet retires the Pack.
  async function saveSupportState(st, outlets, isPublic, listed = st.listed || []) {
    if (outlets.length + listed.length > SUPPORT_CAP) throw new Error(`A list holds up to ${SUPPORT_CAP} publications.`);
    if (!st.signedIn) {
      writeSupportLocal(outlets, isPublic, listed);
      return { ...st, outlets, isPublic, listed };
    }
    const sources = [...outlets.map(o => ({ source_type: "admin_outlet", outlet: o })), ...st.customs];
    let slug = st.slug;
    if (!sources.length && !listed.length) {
      if (slug) await api(`/api/mixes/${encodeURIComponent(slug)}`, { method: "DELETE" });
      localStorage.removeItem(SUPPORT_SLUG_KEY);
      slug = null;
      isPublic = false;
    } else if (slug) {
      await api(`/api/mixes/${encodeURIComponent(slug)}`, { method: "PUT", body: JSON.stringify({ sources, listed, is_public: !!isPublic }) });
    } else {
      const mix = await api("/api/mixes", { method: "POST", body: JSON.stringify({ name: SUPPORT_PACK_NAME, is_public: !!isPublic, sources, listed }) });
      slug = mix.slug;
      localStorage.setItem(SUPPORT_SLUG_KEY, slug);
    }
    try { await loadMyMixes(true); await loadSprayBar(true); } catch (e) { /* fail soft */ }
    return { ...st, slug, outlets, isPublic, listed };
  }
  async function applySupportLocal() {
    const l = readSupportLocal();
    if (!currentUser || (!l.outlets.length && !l.listed.length)) return;
    localStorage.removeItem(SUPPORT_LOCAL_KEY); // clear first so a failure can't double-apply
    try {
      const st = await loadSupportState();
      const merged = [...new Set([...st.outlets, ...l.outlets])].slice(0, SUPPORT_CAP);
      const have = new Set((st.listed || []).map(x => x.name.toLowerCase()));
      const mergedListed = [...(st.listed || []), ...l.listed.filter(x => !have.has(x.name.toLowerCase()))].slice(0, Math.max(0, SUPPORT_CAP - merged.length));
      await saveSupportState(st, merged, st.slug ? st.isPublic : l.isPublic, mergedListed);
      toast("Your supported publications are saved.");
    } catch (e) {
      toast("Couldn't save your supported publications. Add them again from the You tab.");
    }
    const el = document.getElementById("youSupportCard");
    if (el) mountSupportCard(el);
  }
  async function mountSupportCard(el) {
    el.innerHTML = `<div class="section-label" style="margin-top:2px;">PUBLICATIONS I SUPPORT</div><div class="card"><div class="card-meta">Loading…</div></div>`;
    let st;
    try { st = await loadSupportState(); }
    catch (e) { st = { signedIn: !!currentUser, slug: null, outlets: [], listed: [], customs: [], isPublic: false }; }
    if (!sourcesRegistryCache) {
      try {
        const reg = await api("/api/sources");
        sourcesRegistryCache = (Array.isArray(reg) ? reg : []).filter(r => r.feed_type !== "journalist");
      } catch (e) { sourcesRegistryCache = []; }
    }
    const registry = [...sourcesRegistryCache].sort((a, b) => (a.outlet || "").localeCompare(b.outlet || ""));
    let picking = false, filter = "", busy = false, adding = false, addErr = "";
    const totalCount = () => st.outlets.length + (st.listed || []).length;

    async function persist(outlets, isPublic, listed) {
      if (busy) return;
      busy = true;
      try { st = await saveSupportState(st, outlets, isPublic, listed); }
      catch (e) { toast(e.message || "Couldn't save that. Try again."); }
      busy = false;
      draw();
    }
    function pickRows() {
      const f = filter.trim().toLowerCase();
      return registry.filter(r => !f || (r.outlet || "").toLowerCase().includes(f)).slice(0, 60)
        .map(r => `<button type="button" class="support-pick-row${st.outlets.includes(r.outlet) ? " on" : ""}" data-outlet="${escapeHtml(r.outlet)}" aria-pressed="${st.outlets.includes(r.outlet)}">${escapeHtml(r.outlet)}</button>`).join("")
        || `<div class="manage-screen-stat">No matches.</div>`;
    }
    function draw() {
      const has = totalCount() > 0;
      const listedArr = st.listed || [];
      const chips = st.outlets.map(o => `<span class="tile-sheet-chip">${escapeHtml(o)}<button type="button" class="support-chip-x" data-remove="${escapeHtml(o)}" aria-label="Remove ${escapeHtml(o)}">×</button></span>`).join("")
        + listedArr.map((x, i) => `<span class="tile-sheet-chip" title="No RSS feed. Listed by name and website only.">${escapeHtml(x.name)}<span class="manage-screen-stat" style="margin:0 0 0 6px; display:inline;">no feed</span><button type="button" class="support-chip-x" data-remove-listed="${i}" aria-label="Remove ${escapeHtml(x.name)}">×</button></span>`).join("");
      el.innerHTML = `
        <div class="section-label" style="margin-top:2px;">PUBLICATIONS I SUPPORT</div>
        <div class="card" style="padding:12px;">
          ${has ? `<div class="manage-screen-stat">${totalCount()} publication${totalCount() === 1 ? "" : "s"}${st.signedIn ? "" : " · saved on this device until you sign in"}</div>
            <div class="tile-sheet-sources" style="margin-top:8px;">${chips}</div>`
            : `<div class="section-sub" style="margin:0 0 10px;">The outlets you pay for or want to back. Private unless you share it.${st.signedIn ? "" : " Saved on this device until you sign in."}</div>`}
          ${picking ? `
            <input type="search" class="create-flow-input" id="supportFilter" placeholder="Search publications" value="${escapeHtml(filter)}" autocomplete="off" style="margin-top:10px;">
            <div class="support-pick-list" id="supportPickList">${pickRows()}</div>
            <button class="btn primary" id="supportDone" style="width:100%; margin-top:10px;">Done</button>`
          : `<button class="btn" id="supportAdd" style="width:100%; margin-top:10px;">${has ? "Add more" : "Add publications"}</button>
             ${adding ? `
               <div class="manage-screen-field" style="margin-top:12px;" id="supportListedForm">
                 <div class="create-flow-label">A publication with no RSS feed</div>
                 <input class="create-flow-input" id="supportListedName" maxlength="80" placeholder="Name" autocomplete="off" style="margin-bottom:6px;">
                 <input class="create-flow-input" id="supportListedUrl" type="url" inputmode="url" placeholder="Website, like example.com" autocomplete="off" style="margin-bottom:6px;">
                 <input class="create-flow-input" id="supportListedSupport" type="url" inputmode="url" placeholder="Where to support it (optional)" autocomplete="off">
                 ${addErr ? `<div class="manage-screen-stat" style="margin-top:6px; color:var(--alert);" role="alert">${escapeHtml(addErr)}</div>` : ""}
                 <div style="display:flex; gap:8px; margin-top:8px;">
                   <button class="btn primary" id="supportListedSave" type="button" style="flex:1;">Add to my list</button>
                   <button class="btn" id="supportListedCancel" type="button">Cancel</button>
                 </div>
                 <div class="manage-screen-stat" style="margin-top:6px;">It shows on your list as a link. It never adds headlines to Read.</div>
               </div>`
             : `<button class="btn" id="supportAddListed" type="button" style="width:100%; margin-top:8px;">Add one with no RSS feed</button>`}`}
          ${has ? `
            <div class="tile-sheet-toggle-row" style="margin-top:12px;">
              <span>Share this list</span>
              <button class="tile-sheet-switch${st.isPublic ? " on" : ""}" id="supportShareToggle" role="switch" aria-checked="${st.isPublic}" aria-label="Share this list publicly"></button>
            </div>
            ${st.isPublic && st.signedIn && st.slug ? `
              <div class="manage-screen-field" style="margin-top:12px;">
                <div class="create-flow-label">Your name on this list (optional)</div>
                <div style="display:flex; gap:8px;">
                  <input class="create-flow-input" id="supportByline" value="${escapeHtml(st.byline || "")}" maxlength="40" placeholder="Anonymous" autocomplete="off" style="flex:1; min-width:0;">
                  <button class="btn" id="supportBylineSave" type="button">Save</button>
                </div>
                <div class="manage-screen-stat" style="margin-top:6px;">Shown publicly as "Curated by …" on the shared list. Leave it blank to stay anonymous.</div>
              </div>
              <button class="btn" id="supportShareBtn" style="width:100%; margin-top:8px;">Share this list ↗</button>` : ""}` : ""}
        </div>`;
      const add = el.querySelector("#supportAdd");
      if (add) add.addEventListener("click", () => { picking = true; draw(); });
      const addListed = el.querySelector("#supportAddListed");
      if (addListed) addListed.addEventListener("click", () => { adding = true; addErr = ""; draw(); const n = el.querySelector("#supportListedName"); if (n) n.focus(); });
      const listedCancel = el.querySelector("#supportListedCancel");
      if (listedCancel) listedCancel.addEventListener("click", () => { adding = false; addErr = ""; draw(); });
      const listedSave = el.querySelector("#supportListedSave");
      if (listedSave) listedSave.addEventListener("click", async () => {
        const name = (el.querySelector("#supportListedName").value || "").trim();
        const url = (el.querySelector("#supportListedUrl").value || "").trim();
        const sup = (el.querySelector("#supportListedSupport").value || "").trim();
        const fix = (u) => (u && !/^https?:\/\//i.test(u) ? "https://" + u : u);
        const ok = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && x.hostname.includes("."); } catch (e) { return false; } };
        if (!name) { addErr = "Add the publication's name."; draw(); return; }
        if (!ok(fix(url))) { addErr = "Add its website, like example.com."; draw(); return; }
        if (sup && !ok(fix(sup))) { addErr = "That Support link isn't a valid web address."; draw(); return; }
        if (totalCount() >= SUPPORT_CAP) { addErr = `A list holds up to ${SUPPORT_CAP} publications.`; draw(); return; }
        if ((st.listed || []).some(x => x.name.toLowerCase() === name.toLowerCase())) { addErr = "That one is already on your list."; draw(); return; }
        adding = false; addErr = "";
        await persist(st.outlets, st.isPublic, [...(st.listed || []), { name, url: fix(url), support_url: sup ? fix(sup) : null }]);
      });
      el.querySelectorAll("[data-remove-listed]").forEach(b => b.addEventListener("click", () => {
        const i = parseInt(b.getAttribute("data-remove-listed"), 10);
        persist(st.outlets, st.isPublic, (st.listed || []).filter((_, j) => j !== i));
      }));
      const done = el.querySelector("#supportDone");
      if (done) done.addEventListener("click", () => { picking = false; filter = ""; draw(); });
      const flt = el.querySelector("#supportFilter");
      if (flt) flt.addEventListener("input", () => {
        filter = flt.value;
        const list = el.querySelector("#supportPickList");
        list.innerHTML = pickRows();
        wirePickRows(list);
      });
      const list = el.querySelector("#supportPickList");
      if (list) wirePickRows(list);
      el.querySelectorAll("[data-remove]").forEach(b => b.addEventListener("click", () => {
        const o = b.getAttribute("data-remove");
        persist(st.outlets.filter(x => x !== o), st.isPublic, st.listed);
      }));
      const sw = el.querySelector("#supportShareToggle");
      if (sw) sw.addEventListener("click", () => persist(st.outlets, !st.isPublic, st.listed));
      const bylineIn = el.querySelector("#supportByline");
      const bylineBtn = el.querySelector("#supportBylineSave");
      async function commitByline() {
        if (!bylineIn || busy) return;
        const v = bylineIn.value.trim();
        if (v === (st.byline || "")) return;
        busy = true;
        try {
          st = await saveSupportByline(st, v);
          toast(v ? "Name saved." : "Your list is anonymous.");
        } catch (e) { toast(e.message || "Couldn't save that name. Try again."); }
        busy = false;
      }
      if (bylineBtn) bylineBtn.addEventListener("click", commitByline);
      if (bylineIn) bylineIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); commitByline(); } });
      const shareBtn = el.querySelector("#supportShareBtn");
      if (shareBtn) shareBtn.addEventListener("click", async () => {
        await commitByline(); // a typed-but-unsaved name shouldn't be lost when sharing
        doShare(packShareUrl(st.slug), `${SUPPORT_PACK_NAME} on SOURCE!`);
      });
    }
    function wirePickRows(list) {
      list.querySelectorAll("[data-outlet]").forEach(b => b.addEventListener("click", async () => {
        const o = b.getAttribute("data-outlet");
        const next = st.outlets.includes(o) ? st.outlets.filter(x => x !== o) : [...st.outlets, o];
        if (next.length + (st.listed || []).length > SUPPORT_CAP) { toast(`A list holds up to ${SUPPORT_CAP} publications.`); return; }
        try { st = await saveSupportState(st, next, st.isPublic); }
        catch (e) { toast(e.message || "Couldn't save that. Try again."); return; }
        b.classList.toggle("on", st.outlets.includes(o));
        b.setAttribute("aria-pressed", st.outlets.includes(o));
        const stat = el.querySelector(".manage-screen-stat");
        if (stat && /publication/.test(stat.textContent)) stat.textContent = `${totalCount()} publication${totalCount() === 1 ? "" : "s"}${st.signedIn ? "" : " · saved on this device until you sign in"}`;
      }));
    }
    draw();
  }

  // You: the reader's settings as plain sentences. Each underlined word opens
  // the control that already exists for it.
  let youAllSaves = false;
  function youSheet(title, body) {
    const el = openOpmlSheet(`<div class="spray-picker-head"><span><strong>${title}</strong></span><button class="spray-picker-close" aria-label="Close">\u00d7</button></div>${body}`);
    const done = () => { closeTuneSheet(); if (activeTab === "you") renderYou(); };
    el.querySelector(".spray-picker-close").addEventListener("click", done);
    el.addEventListener("click", (e) => { if (e.target === el) done(); });
    return el;
  }
  async function renderYou() {
    const main = document.getElementById("main");
    await refreshSession();
    let saves = [], vis = { is_public: false, share_slug: null }, sup = null;
    if (currentUser) {
      try { [saves, vis] = await Promise.all([api("/api/my/saves"), api("/api/my/saves/visibility")]); } catch (e) { /* fail soft */ }
      try { await loadMyFeed(); } catch (e) { /* counts read as zero */ }
    }
    try { sup = await loadSupportState(); } catch (e) { /* leave the sentence generic */ }
    let pills = [];
    try { pills = await getSprayBarPills(); } catch (e) { /* ignore */ }
    if (activeTab !== "you") return;
    const w = (id, text) => `<button type="button" class="yr" id="${id}">${escapeHtml(text)}</button>`;
    const n = (c, one) => `${c} ${one}${c === 1 ? "" : "s"}`;
    const c = feedEditCounts();
    const muted = c.muted + c.defs.length;
    const quiet = [muted ? `muted ${w("yMutes", n(muted, "word"))}` : "", c.hidden ? `hidden ${w("yHidden", n(c.hidden, "source"))}` : ""].filter(Boolean);
    const names = pills.slice(0, 2).map(p => p.label);
    const reading = pills.length > 2 ? `${names.join(", ")} and ${pills.length - 2} more` : names.join(" and ") || "All";
    const imgs = !document.body.classList.contains("imgs-off");
    const view = getReadDisplay();
    const backs = sup ? sup.outlets.length + (sup.listed || []).length : 0;
    const ios = (window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform() === "ios") || /iPhone/.test(navigator.userAgent);
    const shown = youAllSaves ? saves : saves.slice(0, 2);
    main.innerHTML = `<div class="source-single-col-screen you-rules">
      <h1>Your rules.</h1>
      <div class="yr-hint">Tap anything underlined to change it.</div>
      <p>You read ${w("youSourcesRow", reading)}. You can ${w("yAdd", "add any site")}, even one we don\u2019t have yet.</p>
      <p>${topN > 0 ? `${w("yTop", "Top Stories is on")}, ranked by how many of your sources cover each, showing ${w("yTopLook", `${topSize()} at a time, ${topStyle() === "picture" && imgs ? "with pictures" : "without pictures"}`)}. Below it, ` : `${w("yTop", "Top Stories is off")}. Stories show `}${w("yOrder", oldestChosen() ? "oldest comes first" : relevanceOn ? "what your sources agree on comes first" : "newest comes first")}.${quiet.length ? ` You\u2019ve ${quiet.join(" and ")}.` : ""} Stories are in ${w("yView", `${view.charAt(0).toUpperCase() + view.slice(1)} view, images ${imgs ? "on" : "off"}`)}.</p>
      <p>${currentUser ? `Your saves are ${w("ySaves", vis.is_public ? "public" : "private")}${vis.is_public ? " to anyone with the link" : ""}. ` : ""}You back ${backs ? w("yBack", n(backs, "publication")) : `nobody yet. ${w("yBack", "Add who you back")}`}. ${backs ? `That list is ${w("yBackVis", sup.isPublic ? "public" : "private")}. ` : ""}Your racks are in ${w("yShare", "Share")}.</p>
      ${ios ? `<button type="button" class="yr-widget" id="yWidget"><strong>Add the widget to your iPhone</strong><span>The day\u2019s top stories, one per source</span></button>` : ""}
      ${currentUser && saves.length ? `<h2>Saved</h2>${shown.map(x => `<div class="yr-save" data-save-id="${x.id}"><a href="${escapeHtml(x.link)}" target="_blank" rel="noopener">${escapeHtml(x.title)}<span>${escapeHtml(x.outlet || "")}</span></a><button type="button" data-rm="${x.id}" aria-label="Remove">\u00d7</button></div>`).join("")}
        <div class="yr-ends">${saves.length > 2 ? w("yAll", youAllSaves ? "Show fewer" : `See all ${saves.length}`) : ""} ${vis.is_public && vis.share_slug ? w("yCopy", "Copy saves link") : ""}</div>` : ""}
      <h2>Take it with you</h2>
      ${currentUser ? `<button type="button" class="yr" id="youExportOpml">Export your sources (OPML format)</button><br>` : ""}
      ${vis.is_public && vis.share_slug ? `<a class="yr" href="${location.origin}/api/saves/${escapeHtml(vis.share_slug)}/rss" target="_blank" rel="noopener">Follow your saves in another reader</a><br>` : ""}
      ${w("yImport", "Bring your sources from another reader")}
      ${currentUser ? `<p class="yr-small">${escapeHtml(currentUser.email)} \u00b7 Verified</p>${w("youSignOut", "Sign out")}<br>` : `<div class="card" id="youSignInCard"></div>`}
      <a class="yr" href="/source/support.html" target="_blank" rel="noopener">Contact and support</a><br>
      <a class="yr" href="/source/privacy.html" target="_blank" rel="noopener">Privacy</a>
      ${currentUser ? `<br><button type="button" class="yr" id="youDeleteAccount">Delete my account</button><div class="yr-hint">Erases your account, saves, Packs, added sites, notes, muted words, shared links and settings. This can\u2019t be undone.</div>` : ""}
    </div>`;
    const on = (sel, fn) => { const el = main.querySelector(sel); if (el) el.addEventListener("click", fn); };
    wireYouSourcesRow(main);
    on("#yAdd", () => {
      if (!requireSignIn("Sign in to add a site.", () => main.querySelector("#yAdd") && main.querySelector("#yAdd").click())) return;
      const el = youSheet("Add any site", `<p>Paste its address, even one we don\u2019t have yet.</p><input class="create-flow-input" id="quickAddFeedInput" aria-label="Site address" style="font-size:16px"><button type="button" class="btn" id="ySiteAdd">Add</button>`);
      el.querySelector("#ySiteAdd").addEventListener("click", (e) => quickAddFeed(el.querySelector("#quickAddFeedInput"), e.currentTarget));
    });
    ["#yTop", "#yTopLook", "#yOrder"].forEach(id => on(id, () => openDisplaySheet("top")));
    on("#yView", () => openDisplaySheet("view"));
    on("#yMutes", () => openYourFeedScreen());
    on("#yHidden", () => openYourFeedScreen());
    const backSheet = () => mountSupportCard(youSheet("Who you back", `<div id="ySupport"></div>`).querySelector("#ySupport"));
    on("#yBack", backSheet);
    on("#yBackVis", backSheet);
    on("#yShare", () => switchTab("buzz"));
    on("#yWidget", () => youSheet("Add the widget", `<ol><li>Touch and hold the Home Screen.</li><li>Tap Edit, then Add Widget.</li><li>Search for SOURCE!</li><li>Swipe to the large size and tap Add Widget.</li></ol>`));
    on("#ySaves", () => {
      const el = youSheet("Your saves", `<p>Public means anyone with the link can see them.</p><button type="button" class="btn" id="ySavesFlip">${vis.is_public ? "Make private" : "Make public"}</button>`);
      el.querySelector("#ySavesFlip").addEventListener("click", async () => {
        try { await api("/api/my/saves/visibility", { method: "POST", body: JSON.stringify({ is_public: !vis.is_public }) }); closeTuneSheet(); renderYou(); }
        catch (e) { toast(e.message || "Couldn\u2019t update sharing"); }
      });
    });
    on("#yAll", () => { youAllSaves = !youAllSaves; renderYou(); });
    on("#yCopy", () => {
      const url = `${location.origin}/source/?saves=${vis.share_slug}`;
      navigator.clipboard?.writeText(url).then(() => toast("Link copied")).catch(() => toast("Couldn\u2019t copy the link."));
    });
    main.querySelectorAll("[data-rm]").forEach(b => b.addEventListener("click", async () => {
      try { await api(`/api/my/saves/${b.dataset.rm}`, { method: "DELETE" }); renderYou(); }
      catch (e) { toast(e.message || "Couldn\u2019t remove that"); }
    }));
    on("#yImport", () => { if (requireSignIn("Sign in to bring your sources.", () => openImportSheet())) openImportSheet(); });
    const card = main.querySelector("#youSignInCard");
    if (card) mountSignInForm(card, { title: "Sign in to keep your saves and Packs across devices.", onSignedIn: () => { renderActiveTab(); renderDesktopSidePanel(); } });
    on("#youSignOut", async () => {
      try { await api("/api/auth/logout", { method: "POST" }); } catch (e) { /* ignore */ }
      setToken(""); currentUser = null; sprayBarData = null; renderYou();
    });
    on("#youExportOpml", async () => {
      try {
        const headers = {};
        const t = getToken();
        if (t) headers["Authorization"] = "Bearer " + t;
        const res = await fetch("/api/my/export.opml", { headers, credentials: "include" });
        if (!res.ok) throw new Error("Couldn't build your export — try again");
        const blob = await res.blob();
        const file = new File([blob], "source-sources.opml", { type: "text/x-opml" });
        // Native/mobile: the share sheet is the reliable way to save a file.
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: "SOURCE! sources" });
          return;
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url; a.download = "source-sources.opml";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        toast("Sources exported");
      } catch (e) {
        if (e && e.name === "AbortError") return; // reader closed the share sheet
        toast(e.message || "Couldn't export — try again");
      }
    });
    on("#youDeleteAccount", async () => {
      const ok = confirm(
        "Delete your account? This permanently erases your account, saves, Packs, added sites, notes, muted words, shared links and settings. This can't be undone."
      );
      if (!ok) return;
      try {
        await api("/api/my/account", { method: "DELETE" });
        setToken("");
        currentUser = null;
        sprayBarData = null;
        toast("Account deleted");
        renderYou();
      } catch (e) {
        toast(e.message || "Couldn't delete your account — try again");
      }
    });
  }

  // ----- "My Saves" (personal reading list, You tab) -----
  // Distinct from RSS Packs: an RSS Pack is a collection of SOURCES a reader
  // follows; a save is a single ITEM they wanted to keep. Snapshotted at
  // save time (see saveButton()) — the title/excerpt/image shown here is
  // frozen, not re-fetched live, so a save never breaks even after its
  // source item ages out of the wire.
  function renderMySavesSection(saves, visibility) {
    const shareUrl = visibility.share_slug ? `${location.origin}/source/?saves=${visibility.share_slug}` : null;
    const rssUrl = visibility.share_slug ? `${location.origin}/api/saves/${visibility.share_slug}/rss` : null;
    const shareRow = `
      <div class="card" style="padding:12px; margin-bottom:10px;">
        <div class="spray-bar-row" style="padding:0;">
          <span class="spray-bar-name">${visibility.is_public ? "🌐 Your saves are public" : "🔒 Your saves are private"}</span>
          <button class="spray-bar-btn" id="savesVisibilityToggle">${visibility.is_public ? "Make private" : "Share my saves"}</button>
        </div>
        ${visibility.is_public && shareUrl ? `
          <div style="margin-top:10px; display:flex; gap:8px; align-items:center;">
            <input class="create-flow-input" id="savesShareUrl" readonly value="${escapeHtml(shareUrl)}" style="flex:1;">
            <button class="btn" id="savesShareCopy">Copy</button>
          </div>
          <a class="ob-whats-this" href="${escapeHtml(rssUrl)}" target="_blank" rel="noopener" style="display:block; margin-top:8px;">📡 Subscribe via RSS</a>` : ""}
      </div>`;

    if (saves.length === 0) {
      return shareRow + `<div class="card"><div class="card-meta">Nothing saved yet — tap "☆ Save" on any post in Read or Share to keep it here.</div></div>`;
    }

    const rows = saves.map(s => `
      <div class="spray-bar-row" data-save-id="${s.id}" style="align-items:flex-start;">
        ${s.image_url ? `<img src="${escapeHtml(s.image_url)}" alt="" style="width:56px; height:56px; object-fit:cover; border-radius:6px; flex-shrink:0;" onerror="this.remove()">` : ""}
        <a href="${escapeHtml(s.link)}" target="_blank" rel="noopener" style="flex:1; min-width:0; text-decoration:none; color:inherit;">
          <span class="spray-bar-name" style="display:block; white-space:normal;">${escapeHtml(s.title)}</span>
          <span class="feed-item-meta" style="display:block; margin-top:2px;"><span>${escapeHtml(s.outlet || "")}</span></span>
        </a>
        <button class="spray-bar-btn remove" data-action="remove-save">×</button>
      </div>`).join("");

    return shareRow + `<div class="card" style="padding:0;">${rows}</div>`;
  }

  function wireMySavesSection() {
    const toggle = document.getElementById("savesVisibilityToggle");
    if (toggle) {
      toggle.addEventListener("click", async () => {
        toggle.disabled = true;
        try {
          const current = toggle.textContent.trim() === "Share my saves";
          await api("/api/my/saves/visibility", { method: "POST", body: JSON.stringify({ is_public: current }) });
          renderYou();
        } catch (e) {
          toast(e.message || "Couldn't update sharing");
          toggle.disabled = false;
        }
      });
    }
    const copyBtn = document.getElementById("savesShareCopy");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        const input = document.getElementById("savesShareUrl");
        if (!input) return;
        input.select();
        navigator.clipboard?.writeText(input.value).then(() => toast("Link copied")).catch(() => toast("Couldn't copy — select and copy manually"));
      });
    }
    document.querySelectorAll('[data-save-id] [data-action="remove-save"]').forEach(btn => {
      btn.addEventListener("click", async () => {
        const row = btn.closest("[data-save-id]");
        const id = row?.dataset.saveId;
        if (!id) return;
        btn.disabled = true;
        try {
          await api(`/api/my/saves/${id}`, { method: "DELETE" });
          renderYou();
        } catch (e) {
          toast(e.message || "Couldn't remove that");
          btn.disabled = false;
        }
      });
    });
  }

  // ---------------------------------------------------------------
  // Onboarding — first-run only. "Start with ours" lands on Read
  // (which already IS the live Headlines: Best in the World wire —
  // no clone needed to just read it). "Pick my own" heads to
  // Sources to start tuning. Per the locked scoping doc's decision
  // #9, a reader can also clone the flagship RSS Pack for real later
  // from the Sources/You flow once signed in.
  // ---------------------------------------------------------------
  const ONBOARDED_KEY = "source_onboarded";

  const WHATS_THIS_COPY = "SOURCE! gives you the news you need, without the billionaires' algorithms. You control the news, not vice versa: it's newest first unless you change it, and every change is yours to see. Choose from handpicked RSS Packs of vetted sources. Or create your own and share it with anyone as its own RSS feed.";

  // The first window: one screen, one pick. Packs become tabs on Read; Top
  // Stories is on from the start and says so. Picks stay on the device until the
  // reader signs in (ONBOARD_PENDING_KEY), and show as tabs in the meantime.
  async function showOnboarding() {
    const el = document.createElement("div");
    el.className = "onboarding ob-scroll ob2";
    el.id = "onboarding";
    el.innerHTML = `<div class="ob-wordmark">SOURCE<span class="ob-bang">!</span></div><div class="ob-rule"></div><p class="ob2-load">Loading\u2026</p>`;
    document.body.appendChild(el);
    let packs = [];
    try {
      const official = await api("/api/mixes/official");
      packs = (official || []).filter(m => m && m.slug).slice(0, 6);
    } catch (e) { /* offer the plain start below */ }
    const picked = new Set(packs.filter(m => m.auto_sync || m.slug === PUBLIC_MEDIA_SLUG).map(m => m.slug));
    const sub = (m) => m.auto_sync ? "The best of the independent web" : (m.source_count ? `${m.source_count} sources` : (m.location_label || ""));
    const draw = () => {
      el.innerHTML = `
        <div class="ob-wordmark">SOURCE<span class="ob-bang">!</span></div>
        <div class="ob-rule"></div>
        <div class="ob2-eyebrow">Take Back Your Morning</div>
        <h1>Pick your sources.</h1>
        <p class="ob2-lede">Each pick becomes a tab on Read. Change anything later.</p>
        <div class="ob2-list">${packs.map(m => `<label class="ob2-pack${picked.has(m.slug) ? " on" : ""}"><input type="checkbox" data-pack="${escapeHtml(m.slug)}" ${picked.has(m.slug) ? "checked" : ""}><span class="ob2-pack-text">${escapeHtml(sprayDisplayName(m.slug, m.name))}<span class="ob2-pack-sub">${escapeHtml(sub(m))}</span></span></label>`).join("") || `<p class="ob2-lede">Packs aren\u2019t loading right now. You can start with the news and add them later.</p>`}</div>
        <button class="ob-btn" id="obGo">Show my Top Stories</button>
        <p class="ob2-note">Top Stories is on. It counts which stories your sources cover. <a href="#" id="obTsOff">Turn off</a></p>
        <div class="ob2-links"><a href="#" id="obOwn">Set it up myself</a><a href="#" id="obWhatsThis" class="ob-whats-this">What's this?</a></div>`;
      el.querySelectorAll("[data-pack]").forEach(inp => inp.addEventListener("change", () => {
        const sl = inp.getAttribute("data-pack");
        inp.checked ? picked.add(sl) : picked.delete(sl);
        inp.closest(".ob2-pack").classList.toggle("on", inp.checked);
      }));
      let tsOff = false;
      document.getElementById("obTsOff").addEventListener("click", (ev) => {
        ev.preventDefault();
        tsOff = !tsOff;
        ev.target.textContent = tsOff ? "Turn on" : "Turn off";
        el.querySelector(".ob2-note").firstChild.textContent = tsOff ? "Top Stories is off. You can turn it on from Read. " : "Top Stories is on. It counts which stories your sources cover. ";
      });
      document.getElementById("obGo").addEventListener("click", () => {
        if (tsOff) { topN = 0; try { localStorage.setItem("source_topstories_n", "0"); } catch (_) {} }
        const names = {};
        packs.forEach(m => { names[m.slug] = sprayDisplayName(m.slug, m.name); });
        localStorage.setItem(ONBOARD_PENDING_KEY, JSON.stringify({ packs: [...picked], names, supported: [], supportPublic: false }));
        sprayBarData = null;
        el.classList.remove("ob-scroll");
        dismissOnboarding("read");
        if (currentUser) applyPendingOnboarding();
      });
      document.getElementById("obOwn").addEventListener("click", (ev) => { ev.preventDefault(); dismissOnboarding("sources"); });
      document.getElementById("obWhatsThis").addEventListener("click", (ev) => { ev.preventDefault(); toggleWhatsThis(); });
    };
    draw();
  }

  function toggleWhatsThis() {
    const existing = document.getElementById("obWhatsThisPanel");
    if (existing) { existing.remove(); return; }
    const el = document.getElementById("onboarding");
    if (!el) return;
    const panel = document.createElement("div");
    panel.className = "ob-whats-this-panel";
    panel.id = "obWhatsThisPanel";
    panel.innerHTML = `
      <p>${escapeHtml(WHATS_THIS_COPY)}</p>
      <a href="/source/privacy.html" target="_blank" rel="noopener" style="display:block; margin-top:10px; font-size:13px;">Privacy Policy</a>
      <a href="/source/support.html" target="_blank" rel="noopener" style="display:block; margin-top:4px; font-size:13px;">Support</a>
      <button class="ob-whats-this-close" id="obWhatsThisClose" aria-label="Close">×</button>
    `;
    el.appendChild(panel);
    document.getElementById("obWhatsThisClose").addEventListener("click", () => panel.remove());
  }


  // ---------------------------------------------------------------
  // "Customize a bit" onboarding. Three short steps: packs -> view ->
  // save. (The supported-publications list now lives in a card at the top
  // of the You tab.) Choices are HELD ON THE DEVICE (ONBOARD_PENDING_KEY)
  // until the reader is signed in, then applied once by
  // applyPendingOnboarding() (called from refreshSession). The view is
  // purely local so it applies immediately.
  // ---------------------------------------------------------------
  const ONBOARD_PENDING_KEY = "source_onboarding_pending";
  const SUPPORT_PACK_NAME = "Publications I Support";
  const PUBLIC_MEDIA_SLUG = "public-media-around-the-world";
  const OB_VIEWS = [
    { key: "classic", label: "Classic", sub: "Dense list, newest first. Tap a headline to read it. The most stories per screen." },
    { key: "headlines", label: "Headlines only", sub: "Headlines in cards, with Save and Follow on each. Roomier than Classic." },
    { key: "expanded", label: "Expanded", sub: "Headline, a short excerpt and a thumbnail." },
    { key: "scroll", label: "Scroll", sub: "A picture under each headline. Tap one to read more. The default on phones." },
  ];

  function readPendingOnboarding() {
    try { return JSON.parse(localStorage.getItem(ONBOARD_PENDING_KEY) || "null"); } catch (e) { return null; }
  }

  async function applyPendingOnboarding() {
    const pending = readPendingOnboarding();
    if (!pending || !currentUser) return;
    localStorage.removeItem(ONBOARD_PENDING_KEY); // clear first so a failure can't double-apply
    let failed = 0;
    for (const slug of pending.packs || []) {
      try { await api("/api/my/spray-bar/add", { method: "POST", body: JSON.stringify({ slug }) }); }
      catch (e) { failed++; }
    }
    if ((pending.supported || []).length) {
      try {
        const sources = pending.supported.map(outlet => ({ source_type: "admin_outlet", outlet }));
        const mix = await api("/api/mixes", { method: "POST", body: JSON.stringify({ name: SUPPORT_PACK_NAME, is_public: !!pending.supportPublic, sources }) });
        await api("/api/my/spray-bar/add", { method: "POST", body: JSON.stringify({ slug: mix.slug }) });
      } catch (e) { failed++; }
    }
    try { await loadSprayBar(true); await loadMyMixes(true); } catch (e) { /* fail soft */ }
    if (activeTab === "read") renderRead();
    toast(failed ? "Saved most of your setup. A few items didn't go through." : "Your setup is saved.");
  }

  async function startCustomizeFlow() {
    const el = document.getElementById("onboarding");
    if (!el) return;
    const st = { step: 1, packs: new Set(), packList: [], view: getReadDisplay(), supported: new Set(), supportPublic: false, registry: [], filter: "" };
    el.classList.add("ob-scroll");
    el.innerHTML = `<div class="ob-wordmark">SOURCE<span class="ob-bang">!</span></div><div class="ob-rule"></div><p>Loading…</p>`;
    try {
      const [official, publicList, registry] = await Promise.all([
        api("/api/mixes/official").catch(() => []),
        api("/api/mixes").catch(() => []),
        api("/api/sources").catch(() => []),
      ]);
      const seen = new Set();
      st.packList = [...official, ...(publicList || []).slice(0, 6)].filter(m => m && !seen.has(m.slug) && seen.add(m.slug));
      st.registry = (Array.isArray(registry) ? registry : []).filter(r => r.feed_type !== "journalist").sort((a, b) => (a.outlet || "").localeCompare(b.outlet || ""));
      st.packList.forEach(m => { if (m.auto_sync || m.slug === PUBLIC_MEDIA_SLUG) st.packs.add(m.slug); });
    } catch (e) { /* fall through with whatever loaded */ }
    renderObStep(st);
  }

  function obChoice(label, sub, on, attr) {
    return `<button type="button" class="ob-choice${on ? " on" : ""}" ${attr} aria-pressed="${on ? "true" : "false"}"><span class="ob-choice-label">${escapeHtml(label)}</span>${sub ? `<span class="ob-btn-sub">${escapeHtml(sub)}</span>` : ""}</button>`;
  }

  function renderObStep(st) {
    const el = document.getElementById("onboarding");
    if (!el) return;
    const head = `<div class="ob-wordmark">SOURCE<span class="ob-bang">!</span></div><div class="ob-rule"></div><div class="ob-step">Step ${st.step} of 3</div>`;
    let body = "";
    if (st.step === 1) {
      body = `<h1>Pick a few packs to start</h1>
        <p>A pack is a bundle of outlets. Public media around the world is the basic news one. Change any of this later.</p>
        ${(() => {
          const one = (m) => obChoice(sprayDisplayName(m.slug, m.name), m.slug === PUBLIC_MEDIA_SLUG ? "BBC, NPR, PBS, DW and other public broadcasters" : (m.auto_sync ? "The best of the independent web, in order" : ""), st.packs.has(m.slug), `data-pack="${escapeHtml(m.slug)}"`);
          const news = st.packList.filter(m => m.is_official || m.auto_sync);
          const more = st.packList.filter(m => !(m.is_official || m.auto_sync));
          return (news.length ? `<div class="ob-group">News</div>` + news.map(one).join("") : "") + (more.length ? `<div class="ob-group">More to explore</div>` + more.map(one).join("") : "");
        })()}
        <button class="ob-btn" id="obNext">Next</button>`;
    } else if (st.step === 2) {
      body = `<h1>How do you want to read?</h1>
        <p>Every view is sorted by time, newest first.</p>
        ${OB_VIEWS.map(v => obChoice(v.label, v.sub, st.view === v.key, `data-view="${v.key}"`)).join("")}
        <button class="ob-btn" id="obNext">Next</button>`;
    } else {
      body = `<h1>${currentUser ? "All set" : "Save your setup"}</h1>
        <p>${currentUser ? "Your picks will be applied now." : "Sign in with your email and we'll apply your picks. Until then they stay on this device."}</p>
        <button class="ob-btn" id="obFinish">${currentUser ? "Start reading" : "Sign in to save"}</button>
        ${currentUser ? "" : `<button class="ob-btn secondary" id="obLater">Not now</button>`}`;
    }
    el.innerHTML = head + body;
    const next = document.getElementById("obNext");
    if (next && st.step === 2 && currentUser) next.textContent = "Start reading";
    if (next) next.addEventListener("click", () => {
      // Signed-in readers have nothing left to confirm after the view step.
      if (st.step === 2 && currentUser) { finish(false); return; }
      st.step++; renderObStep(st); el.scrollTop = 0;
    });
    el.querySelectorAll("[data-pack]").forEach(b => b.addEventListener("click", () => {
      const slug = b.getAttribute("data-pack");
      st.packs.has(slug) ? st.packs.delete(slug) : st.packs.add(slug);
      b.classList.toggle("on"); b.setAttribute("aria-pressed", st.packs.has(slug));
    }));
    el.querySelectorAll("[data-view]").forEach(b => b.addEventListener("click", () => {
      st.view = b.getAttribute("data-view");
      renderObStep(st);
    }));
    el.querySelectorAll("[data-outlet]").forEach(b => b.addEventListener("click", () => {
      const o = b.getAttribute("data-outlet");
      st.supported.has(o) ? st.supported.delete(o) : st.supported.add(o);
      b.classList.toggle("on"); b.setAttribute("aria-pressed", st.supported.has(o));
      const n = document.getElementById("obNext"); if (n) n.textContent = st.supported.size ? "Next" : "Skip for now";
    }));
    const filter = document.getElementById("obFilter");
    if (filter) filter.addEventListener("input", () => {
      st.filter = filter.value;
      const list = el.querySelector(".ob-list");
      const f = st.filter.trim().toLowerCase();
      const rows = st.registry.filter(r => !f || (r.outlet || "").toLowerCase().includes(f)).slice(0, 60);
      list.innerHTML = rows.map(r => obChoice(r.outlet, "", st.supported.has(r.outlet), `data-outlet="${escapeHtml(r.outlet)}"`)).join("") || `<p>No matches.</p>`;
      list.querySelectorAll("[data-outlet]").forEach(b => b.addEventListener("click", () => {
        const o = b.getAttribute("data-outlet");
        st.supported.has(o) ? st.supported.delete(o) : st.supported.add(o);
        b.classList.toggle("on"); b.setAttribute("aria-pressed", st.supported.has(o));
        const n = document.getElementById("obNext"); if (n) n.textContent = st.supported.size ? "Next" : "Skip for now";
      }));
    });
    const pub = document.getElementById("obPublic");
    if (pub) pub.addEventListener("change", () => { st.supportPublic = pub.checked; });
    const finish = (goSignIn) => {
      localStorage.setItem(ONBOARD_PENDING_KEY, JSON.stringify({ packs: [...st.packs], supported: [...st.supported], supportPublic: st.supportPublic }));
      localStorage.setItem(READ_DISPLAY_KEY, st.view);
      el.classList.remove("ob-scroll");
      dismissOnboarding(goSignIn ? "you" : "read");
      if (currentUser) applyPendingOnboarding();
    };
    const fin = document.getElementById("obFinish");
    if (fin) fin.addEventListener("click", () => finish(!currentUser));
    const later = document.getElementById("obLater");
    if (later) later.addEventListener("click", () => finish(false));
  }

  function dismissOnboarding(landOnTab) {
    localStorage.setItem(ONBOARDED_KEY, "1");
    const el = document.getElementById("onboarding");
    if (el) el.remove();
    switchTab(landOnTab);
  }

  // ---------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------
  // ----- Did Read: notes on stories -----
  // A note you write on a story, attached to the story's link. Three kinds of
  // privacy, chosen on every note:
  //   device  = Just me, on this device (local storage, never sent anywhere)
  //   account = Just me, all my devices (stored in your SOURCE! account, private)
  //   (public on Bluesky comes later; shown as coming soon, never preselected)
  const DR_KEY = "source_did_read";
  const DR_CAP = 300;
  let drAccount = null; // link -> note, loaded when signed in
  function drDevice() { try { const o = JSON.parse(localStorage.getItem(DR_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch (_) { return {}; } }
  function drWriteDevice(o) {
    const keys = Object.keys(o);
    if (keys.length > DR_CAP) keys.sort((a, b) => (o[a].at || 0) - (o[b].at || 0)).slice(0, keys.length - DR_CAP).forEach(k => delete o[k]);
    try { localStorage.setItem(DR_KEY, JSON.stringify(o)); } catch (_) {}
  }
  async function drLoadAccount() {
    if (!currentUser) { drAccount = null; return; }
    try {
      const r = await api("/api/my/notes");
      drAccount = {};
      for (const n of (r.notes || [])) drAccount[n.link] = n;
    } catch (_) { drAccount = drAccount || {}; }
  }
  function drFind(link) {
    const dev = drDevice()[link];
    if (dev) return { ...dev, vis: "device" };
    const acc = drAccount && drAccount[link];
    if (acc) return { link: acc.link, headline: acc.headline, outlet: acc.outlet, body: acc.body, at: Date.parse(acc.updated_at + "Z") || 0, vis: "account" };
    return null;
  }
  function didReadButton(d) {
    const link = d && d.link;
    if (!link || !/^https?:\/\//i.test(link)) return "";
    const payload = { link, headline: (d.title || d.headline || "").slice(0, 300), outlet: (d.outlet || d.source || "").trim().slice(0, 120) };
    return `<button type="button" class="did-read-btn" data-dr='${escapeHtml(JSON.stringify(payload))}'>\u270e Note</button>`;
  }
  function closeDidRead() { const el = document.getElementById("didReadOverlay"); if (el) el.remove(); }
  async function openDidReadSheet(item) {
    closeDidRead();
    if (currentUser && drAccount === null) await drLoadAccount();
    const existing = drFind(item.link);
    const el = document.createElement("div");
    el.id = "didReadOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head"><span><strong>Note</strong></span><button class="spray-picker-close" id="drClose" aria-label="Close">\u00d7</button></div>
        <p class="spray-picker-sub">${escapeHtml(item.headline || item.link)}${item.outlet ? ` \u00b7 ${escapeHtml(item.outlet)}` : ""}</p>
        <textarea class="create-flow-input" id="drBody" rows="5" maxlength="2000" placeholder="What did you make of it?">${escapeHtml(existing ? existing.body : "")}</textarea>
        <div class="pack-actions">
          <button type="button" class="btn primary" id="drSave">Save note</button>
          <button type="button" class="btn" id="drBsky">Post on Bluesky</button>
          ${existing ? `<button type="button" class="btn" id="drDelete">Delete</button>` : ""}
        </div>
        <p class="spray-picker-sub" style="margin:10px 0 4px;">Want to say it in public? <strong>Post on Bluesky</strong> opens Bluesky\u2019s own composer with your text and the story link filled in. Nothing is posted until you tap Post there. SOURCE! never sees it.</p>
        <fieldset class="dr-vis">
          <legend>Who can see this</legend>
          <label class="dr-opt"><input type="radio" name="drVis" value="device"><span><strong>\ud83d\udd12 Just me, on this device</strong><small>Saved on this phone or browser only. Never sent anywhere. Clearing the app\u2019s data deletes it.</small></span></label>
          <label class="dr-opt"><input type="radio" name="drVis" value="account"><span><strong>\ud83d\udd12 Just me, all my devices</strong><small>Saved in your SOURCE! account so it follows you to a new phone. Private. Deleted when you delete your account.</small></span></label>
        </fieldset>
      </div>`;
    document.body.appendChild(el);
    const visInit = existing ? existing.vis : "device";
    el.querySelector(`input[name="drVis"][value="${visInit}"]`).checked = true;
    el.addEventListener("click", (e) => { if (e.target === el) closeDidRead(); });
    el.querySelector("#drClose").addEventListener("click", closeDidRead);
    const bodyEl = el.querySelector("#drBody");
    bodyEl.focus();
    el.querySelector("#drSave").addEventListener("click", async () => {
      const body = bodyEl.value.trim();
      const vis = (el.querySelector('input[name="drVis"]:checked') || {}).value || "device";
      if (!body) { toast("Write something first."); return; }
      if (vis === "account" && !requireSignIn("Sign in to keep this note in your account.", () => el.querySelector("#drSave").click())) return;
      const btn = el.querySelector("#drSave");
      btn.disabled = true;
      try {
        const dev = drDevice();
        if (vis === "account") {
          await api("/api/my/notes", { method: "PUT", body: JSON.stringify({ link: item.link, headline: item.headline, outlet: item.outlet, body }) });
          delete dev[item.link]; drWriteDevice(dev);
          await drLoadAccount();
        } else {
          if (existing && existing.vis === "account") { try { await api(`/api/my/notes?link=${encodeURIComponent(item.link)}`, { method: "DELETE" }); await drLoadAccount(); } catch (_) {} }
          dev[item.link] = { link: item.link, headline: item.headline, outlet: item.outlet, body: body.slice(0, 2000), at: Date.now() };
          drWriteDevice(dev);
        }
        toast(vis === "account" ? "Saved in your account." : "Saved on this device.");
        closeDidRead();
        drRefreshButtons();
      } catch (e) { toast((e && e.message) || "Couldn\u2019t save that note."); btn.disabled = false; }
    });
    el.querySelector("#drBsky").addEventListener("click", () => {
      const body = bodyEl.value.trim();
      if (!body) { toast("Write something first."); return; }
      const url = blueskyComposeUrl(body, item.link);
      closeDidRead();
      window.open(url, "_blank", "noopener,noreferrer");
    });
    const del = el.querySelector("#drDelete");
    if (del) del.addEventListener("click", async () => {
      try {
        if (existing.vis === "account") { await api(`/api/my/notes?link=${encodeURIComponent(item.link)}`, { method: "DELETE" }); await drLoadAccount(); }
        else { const dev = drDevice(); delete dev[item.link]; drWriteDevice(dev); }
        toast("Note deleted.");
        closeDidRead();
        drRefreshButtons();
      } catch (e) { toast("Couldn\u2019t delete that note."); }
    });
  }
  // Bluesky's compose link (a documented web intent). Posts are capped at 300
  // characters and the link counts, so the comment is trimmed to fit with the link.
  function blueskyComposeUrl(body, link) {
    const room = Math.max(0, 300 - link.length - 2);
    let text = body.replace(/\s+/g, " ").trim();
    if (text.length > room) text = text.slice(0, Math.max(0, room - 1)).trimEnd() + "\u2026";
    return "https://bsky.app/intent/compose?text=" + encodeURIComponent(text + "\n\n" + link);
  }
  function drRefreshButtons() {
    document.querySelectorAll(".did-read-btn").forEach(b => {
      try { const it = JSON.parse(b.dataset.dr); b.classList.toggle("has-note", !!drFind(it.link)); } catch (_) {}
    });
  }
  async function openDidReadList() {
    closeDidRead();
    if (currentUser && drAccount === null) await drLoadAccount();
    const notes = [];
    for (const n of Object.values(drDevice())) notes.push({ ...n, vis: "device" });
    for (const n of Object.values(drAccount || {})) notes.push({ link: n.link, headline: n.headline, outlet: n.outlet, body: n.body, at: Date.parse(n.updated_at + "Z") || 0, vis: "account" });
    notes.sort((a, b) => (b.at || 0) - (a.at || 0));
    const el = document.createElement("div");
    el.id = "didReadOverlay";
    el.className = "spray-picker-overlay";
    el.innerHTML = `
      <div class="spray-picker-card">
        <div class="spray-picker-head"><span><strong>Note</strong></span><button class="spray-picker-close" id="drClose" aria-label="Close">\u00d7</button></div>
        <p class="spray-picker-sub">Your notes on stories, newest first. Only you can see them.</p>
        <div id="drList">${notes.length ? notes.map((n, i) => `
          <div class="dr-note">
            <div class="dr-note-meta">${n.vis === "account" ? "\ud83d\udd12 In your account" : "\ud83d\udd12 On this device"}${n.outlet ? ` \u00b7 ${escapeHtml(n.outlet)}` : ""}${n.at ? ` \u00b7 ${relTime(new Date(n.at).toISOString())}` : ""}</div>
            <a class="dr-note-title" href="${escapeHtml(n.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(n.headline || n.link)}</a>
            <p class="dr-note-body">${escapeHtml(n.body)}</p>
            <button type="button" class="caption-link" data-edit="${i}">Edit</button>
          </div>`).join("") : `<div class="spray-picker-empty">Nothing here yet. Tap \u201c\u270e Note\u201d on any story to write your first one.</div>`}</div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el) closeDidRead(); });
    el.querySelector("#drClose").addEventListener("click", closeDidRead);
    el.querySelectorAll("[data-edit]").forEach(b => b.addEventListener("click", () => { const n = notes[Number(b.dataset.edit)]; openDidReadSheet({ link: n.link, headline: n.headline, outlet: n.outlet }); }));
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest(".did-read-btn");
    if (b) { try { openDidReadSheet(JSON.parse(b.dataset.dr)); } catch (_) {} return; }
    if (e.target.closest && e.target.closest("#youDidReadRow")) openDidReadList();
  });

  // ----- Who's talking about this story (tap to look up, on Bluesky) -----

  // ---------------------------------------------------------------
  // Related (Story Links, slice 1). Tap "Related" on an opened story, then tap
  // "Possibly related" to see podcast episodes and videos from the 48 hours around
  // it that share uncommon words with its headline. Runs on the device against the
  // lists Play already loads. Nothing is stored or sent. Each item says why it is
  // here, newest first, with no counts. Scope: "All me" = shows and channels you
  // added; "Me + SOURCE!" (default) also includes SOURCE!'s house lists.
  // ---------------------------------------------------------------
  const RELATED_SCOPE_KEY = "source_related_scope";
  const RELATED_WINDOW_MS = 48 * 3600 * 1000;
  const relatedStore = new Map();
  function relatedScope() { return localStorage.getItem(RELATED_SCOPE_KEY) === "mine" ? "mine" : "plus"; }
  function relatedButton(d) {
    const link = d && d.link;
    if (!link || !/^https?:\/\//i.test(link) || d.is_video || d.is_podcast) return "";
    relatedStore.set(link, d);
    return `<button type="button" class="related-btn" data-link="${escapeHtml(link)}">Related</button>`;
  }
  // Pure: story title + candidates -> [{item, shared:[display words]}], newest first.
  function relatedMatches(story, candidates) {
    const base = relTerms(story.title || story.headline || "");
    const t0 = Date.parse(story.date || "");
    const out = [];
    for (const c of candidates) {
      if (!c || !c.link || c.link === story.link) continue;
      const tc = Date.parse(c.date || "");
      if (Number.isFinite(t0) && Number.isFinite(tc) && Math.abs(tc - t0) > RELATED_WINDOW_MS) continue;
      const theirs = relTerms(c.title || c.headline || "");
      const shared = [];
      let specific = 0;
      base.forEach((disp, k) => { if (theirs.has(k)) { shared.push(disp); if (!REL_GENERIC.has(k)) specific++; } });
      if (shared.length >= 2 && specific >= 1) out.push({ item: c, shared: shared.slice(0, 3) });
    }
    out.sort((a, b) => (Date.parse(b.item.date) || 0) - (Date.parse(a.item.date) || 0));
    return out.slice(0, 5);
  }
  async function loadRelatedGroups(story, scope) {
    const [pods, vids] = await Promise.all([
      fetchItemsForSprayKey("__podcasts").catch(() => []),
      fetchItemsForSprayKey("__youtube").catch(() => []),
    ]);
    const keep = (list) => (scope === "mine" ? list.filter(x => x.reader_added) : list);
    return { podcasts: relatedMatches(story, keep(pods)), videos: relatedMatches(story, keep(vids)) };
  }
  function relatedGroupHtml(label, rows) {
    if (!rows.length) return "";
    return `<div class="related-group"><div class="related-label">${label}</div>${rows.map(r => `
      <a class="related-item" href="${escapeHtml(r.item.link)}" target="_blank" rel="noopener">
        <span class="related-title">${escapeHtml(r.item.title || r.item.headline || "")}</span>
        <span class="related-meta">${escapeHtml(r.item.outlet || "")} \u00b7 ${escapeHtml(relTime(r.item.date))} \u00b7 Shares: ${escapeHtml(r.shared.join(", "))}</span>
      </a>`).join("")}</div>`;
  }
  async function fillRelated(panel, story) {
    const res = panel.querySelector(".related-results");
    res.hidden = false;
    res.innerHTML = `<div class="related-meta">Looking\u2026</div>`;
    const scope = relatedScope();
    const g = await loadRelatedGroups(story, scope);
    const html = relatedGroupHtml("Podcasts", g.podcasts) + relatedGroupHtml("Videos", g.videos);
    res.innerHTML = html || `<div class="related-meta">Nothing close in the 48 hours around this story${scope === "mine" ? ". Try Me + SOURCE!" : ""}.</div>`;
  }
  document.addEventListener("click", (e) => {
    const sc = e.target.closest && e.target.closest(".related-scope button");
    if (sc) {
      const panel = sc.closest(".related-panel");
      localStorage.setItem(RELATED_SCOPE_KEY, sc.dataset.scope);
      panel.querySelectorAll(".related-scope button").forEach(b => { const on = b.dataset.scope === sc.dataset.scope; b.classList.toggle("active", on); b.setAttribute("aria-pressed", on); });
      if (!panel.querySelector(".related-results").hidden) fillRelated(panel, relatedStore.get(panel.dataset.link));
      return;
    }
    const more = e.target.closest && e.target.closest(".related-more");
    if (more) { const panel = more.closest(".related-panel"); more.hidden = true; fillRelated(panel, relatedStore.get(panel.dataset.link)); return; }
    const b = e.target.closest && e.target.closest(".related-btn");
    if (!b) return;
    const rows = b.parentElement;
    let panel = rows.parentElement.querySelector(".related-panel");
    if (panel) { panel.hidden = !panel.hidden; return; }
    const link = b.dataset.link;
    const scope = relatedScope();
    panel = document.createElement("div");
    panel.className = "related-panel";
    panel.dataset.link = link;
    panel.innerHTML = `
      <div class="related-scope" role="group" aria-label="What to look through">
        <button type="button" data-scope="mine" class="${scope === "mine" ? "active" : ""}" aria-pressed="${scope === "mine"}">All me</button>
        <button type="button" data-scope="plus" class="${scope === "plus" ? "active" : ""}" aria-pressed="${scope === "plus"}">Me + SOURCE!</button>
      </div>
      <p class="related-meta">Podcast episodes and videos from the 48 hours around this story that share words with its headline. Newest first. Each says why it is here.</p>
      <button type="button" class="btn related-more">Possibly related</button>
      <div class="related-results" hidden></div>`;
    rows.insertAdjacentElement("afterend", panel);
  });

  function talkButton(d) {
    const link = d && d.link;
    if (!link || !/^https?:\/\//i.test(link)) return "";
    return `<button type="button" class="story-talk-btn" data-link="${escapeHtml(link)}">\ud83d\udcac Who\u2019s talking</button>`;
  }
  document.addEventListener("click", async (e) => {
    const b = e.target.closest && e.target.closest(".story-talk-btn");
    if (!b) return;
    const holder = b.closest(".mc-actions") || b.parentElement;
    let out = holder.parentElement.querySelector(".story-talk-out");
    if (out && !out.hidden) { out.hidden = true; return; }
    if (!out) { out = document.createElement("div"); out.className = "story-talk-out"; holder.insertAdjacentElement("afterend", out); }
    out.hidden = false;
    out.innerHTML = `<div class="story-talk-note">Asking Bluesky\u2026</div>`;
    try {
      const r = await api(`/api/story-talk?link=${encodeURIComponent(b.dataset.link)}`);
      if (r.unavailable) out.innerHTML = `<div class="story-talk-note">Bluesky isn\u2019t answering right now. Try again in a minute.</div>`;
      else if (!(r.posts || []).length) {
        // Empty state only: offer a private note (the sheet opens with "Just me, on this device"
        // preselected). Reuses the Note button's own payload when it is on the row.
        const sib = holder.parentElement.querySelector(".did-read-btn[data-dr]:not(.story-talk-add)");
        const payload = sib ? sib.dataset.dr : JSON.stringify({ link: b.dataset.link, headline: "", outlet: "" });
        out.innerHTML = `<div class="story-talk-note">No one on Bluesky has linked this story yet. Add a note of your own.</div><button type="button" class="did-read-btn story-talk-add" data-dr='${escapeHtml(payload)}'>\u270e Add a note</button>`;
      }
      else out.innerHTML = `<div class="story-talk-note">On Bluesky, newest first. Names and words only.</div>` + r.posts.map(p => `
        <div class="story-talk-post"><a class="story-talk-who" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(p.name)} <span>@${escapeHtml(p.handle)}</span></a>${p.text ? `<p>${escapeHtml(p.text)}</p>` : ""}<a class="caption-link" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">See it on Bluesky \u2197</a></div>`).join("");
    } catch (_) { out.innerHTML = `<div class="story-talk-note">Couldn\u2019t reach the lookup. Try again in a minute.</div>`; }
  });

  // ----- Public story page (?story=<id>) -----
  // What a shared story link opens. Server fills og tags (see server.mjs).
  async function renderPublicStory(id, sessionPromise) {
    const main = document.getElementById("main");
    main.classList.remove("read-layout", "read-scroll-desktop", "read-mobile-classic");
    main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">Loading story…</div></div></div>`;
    let d;
    try {
      [d] = await Promise.all([api(`/api/story/${encodeURIComponent(id)}`), sessionPromise]);
    } catch (e) {
      main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">We couldn't find that story. It may be older than what SOURCE! keeps.</div></div><a href="/source/" class="ob-whats-this" style="display:block; margin-top:16px;">← Back to SOURCE!</a></div>`;
      return;
    }
    const item = { id: d.id, title: d.headline, headline: d.headline, outlet: d.outlet, date: d.date, excerpt: d.excerpt, link: d.link, image_url: d.image_url, tip_url: d.tip_url, subscribe_url: d.subscribe_url };
    const support = tipSubscribeInfo(item);
    main.innerHTML = `
      <div class="source-single-col-screen story-page">
        <a href="/source/" class="ob-whats-this" style="display:block; margin-bottom:12px;">← Back to SOURCE!</a>
        <div class="card">
          <div class="card-meta">${outletChip(item.outlet)}<span>${relTime(item.date)}</span></div>
          <h2 class="manage-screen-title" style="margin:8px 0 10px;">${escapeHtml(item.title)}</h2>
          ${item.image_url ? `<img class="mc-img loaded" alt="" src="${escapeHtml(item.image_url)}" onerror="this.remove()" style="width:100%; border-radius:6px; margin-bottom:10px;">` : ""}
          ${item.excerpt ? `<p class="mc-excerpt">${escapeHtml(String(item.excerpt).trim().slice(0, 600))}</p>` : ""}
        </div>
        ${item.link ? `<a class="btn primary" style="display:block; text-align:center; margin-top:12px;" href="${escapeHtml(item.link)}" target="_blank" rel="noopener">Read the full story at ${escapeHtml(item.outlet)} ↗</a>` : ""}
        <div class="mc-actions" style="margin-top:12px;">
          ${saveButton(item)}
          ${didReadButton(item)}
          ${talkButton(item)}
          ${storyShareButton(item)}
          ${support ? `<a class="mc-support" href="${escapeHtml(support.url)}" target="_blank" rel="noopener">Support</a>` : ""}
        </div>
        ${storyTuneHtml(item)}
      </div>`;
    wireSaveButtons(main);
    wireStoryShareButtons(main);
  }

  // Signed-in readers only (Jason's call): a visitor from a shared link has no
  // My Feed to edit. Opens the same source sheet as the three dots on a row
  // (Top source / Show fewer / Hide / Mute a word) via the document-level
  // .tune-btn handler. Worded "<Outlet> in My Feed", not "Tune" (dropped as unclear).
  function storyTuneHtml(item) {
    if (!currentUser) return "";
    const src = sprayableSource(item);
    if (!src) return "";
    return `<div class="mc-source-line" style="margin-top:14px;">
      <button type="button" class="btn tune-btn story-tune" data-tune='${escapeHtml(JSON.stringify(src))}'>${escapeHtml(src.label)} in My Feed ⋯</button>
    </div>`;
  }

  // ----- Pack share link + public Pack page (?pack=<slug>) -----
  // The shareable address for an RSS Pack. The server fills in og/twitter
  // tags for this URL so a pasted link shows a real card.
  function packShareUrl(slug) {
    return `${location.origin}/source/?pack=${encodeURIComponent(slug)}`;
  }
  function packShareButtonHtml(mix) {
    if (!mix.is_public) return "";
    return `<button class="btn" id="packShareBtn" style="width:100%; margin-top:10px;">Share this RSS Pack ↗</button>`;
  }
  function wirePackShareButton(root, mix) {
    const btn = root.querySelector("#packShareBtn");
    if (!btn) return;
    btn.addEventListener("click", () => doShare(packShareUrl(mix.slug), `${mix.name} — RSS Pack on SOURCE!`));
  }

  // Generated Pack cover: a square in one of three brand colors (picked from the
  // slug, so it never changes) with the Pack name, or initials when small.
  // No artwork to source, and nothing here says anything about popularity.
  function packCoverHtml(slug, name, size) {
    const colors = ["#FF3E1D", "#14161B", "#2E5F82"];
    let h = 0;
    for (const ch of String(slug || name || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const bg = colors[h % colors.length];
    const small = size < 80;
    const words = String(name || "").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
    const label = small ? (words.slice(0, 2).map(w => w[0]).join("").toUpperCase() || "P") : String(name || "").slice(0, 44);
    return `<div class="pack-cover${small ? " sm" : ""}" aria-hidden="true" style="width:${size}px;height:${size}px;background:${bg};font-size:${small ? 22 : 21}px;">${escapeHtml(label)}</div>`;
  }

  async function renderPublicPack(slug, sessionPromise) {
    const main = document.getElementById("main");
    main.classList.remove("read-layout", "read-scroll-desktop", "read-mobile-classic");
    main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">Loading RSS Pack…</div></div></div>`;
    let mix;
    try {
      [mix] = await Promise.all([api(`/api/mixes/${encodeURIComponent(slug)}`), sessionPromise]);
    } catch (e) {
      main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">This RSS Pack isn't public (or doesn't exist).</div></div><a href="/source/" class="ob-whats-this" style="display:block; margin-top:16px;">← Back to SOURCE!</a></div>`;
      return;
    }
    await loadSprayBar(true);
    const CHIP_CAP = 24;
    const sources = mix.sources || [];
    const chips = sources.slice(0, CHIP_CAP).map(s => `
      <div class="top-pick-row"><span class="top-pick-name">${escapeHtml(s.outlet || s.name || "Custom source")}${s.is_corporate ? `<span class="source-corporate-mark" title="${escapeHtml(s.parent_company || "Corporate/conglomerate-owned")}">*</span>` : ""}</span>${/^https?:\/\//i.test(s.support_url || "") ? `<a class="chip-support" href="${escapeHtml(s.support_url)}" target="_blank" rel="noopener noreferrer">Support</a>` : ""}</div>`).join("");
    const more = sources.length > CHIP_CAP ? `<div class="manage-screen-stat" style="margin-top:8px;">+ ${sources.length - CHIP_CAP} more</div>` : "";
    // Publications the curator backs that have no RSS feed: plain links, never fetched by SOURCE!.
    const listed = Array.isArray(mix.listed) ? mix.listed : [];
    const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return ""; } };
    const listedHtml = listed.length ? `
        <div class="manage-screen-field">
          <div class="create-flow-label">Also backs, with no RSS feed</div>
          <div class="tile-sheet-sources">${listed.map(x => `
            <span class="tile-sheet-chip"><a href="${escapeHtml(x.url)}" target="_blank" rel="nofollow noopener noreferrer ugc">${escapeHtml(x.name)}</a><span class="manage-screen-stat" style="margin:0 0 0 6px; display:inline;">${escapeHtml(hostOf(x.url))}</span>${/^https?:\/\//i.test(x.support_url || "") ? `<a class="chip-support" href="${escapeHtml(x.support_url)}" target="_blank" rel="nofollow noopener noreferrer ugc">Support</a>` : ""}</span>`).join("")}</div>
        </div>` : "";
    const latest = (mix.items || []).slice(0, 5).map(it => `
      <div class="card">
        <a class="card-link" href="${escapeHtml(it.link || "#")}" target="_blank" rel="noopener">
          <div class="card-meta">${outletChip(it.outlet || it.source || "")}<span>${relTime(it.date || it.created_at)}</span></div>
          <div class="card-title">${escapeHtml(it.title || it.headline || "")}</div>
        </a>
      </div>`).join("");
    // "Updated …" = newest dispatch among the Pack's outlets (no new tracking).
    const newestMs = (mix.items || []).reduce((m, it) => {
      const t = Date.parse(it.date || it.created_at || "");
      return t > m ? t : m;
    }, 0);
    const ago = newestMs ? relTime(new Date(newestMs).toISOString()) : "";
    const updatedLabel = ago ? ` · Updated ${ago === "now" ? "just now" : ago + " ago"}` : "";
    const isSupportList = /^\s*publications i support\s*$/i.test(mix.name || "");
    const following = (sprayBarData?.sprays || []).some(x => x.slug === mix.slug);
    const followLabel = !currentUser ? "Sign in to follow" : following ? "In your Read toggle ✓" : "Follow this RSS Pack";
    main.innerHTML = `
      <div class="source-single-col-screen pack-page">
        <div class="manage-screen-head">
          <div class="pack-head-row">
            ${packCoverHtml(mix.slug, mix.name, 132)}
            <div class="pack-head-meta">
              ${mix.curator ? `<div class="tile-sheet-badge">Curated by ${escapeHtml(mix.curator)}</div>` : ""}
              <div class="manage-screen-stat">${sources.length + listed.length} ${listed.length ? "publication" : "source"}${sources.length + listed.length === 1 ? "" : "s"}${mix.auto_sync ? " right now" : ""}${mix.location_label ? " \u00b7 " + escapeHtml(mix.location_label) : ""}${updatedLabel}</div>
            </div>
          </div>
          <h2 class="manage-screen-title">${escapeHtml(mix.name)}</h2>
          ${mix.description ? `<p class="pack-description">${escapeHtml(mix.description)}</p>` : ""}
          ${mix.forked_from ? `<div class="manage-screen-stat">Based on <a href="/source/?pack=${encodeURIComponent(mix.forked_from.slug)}">${escapeHtml(mix.forked_from.name)}</a></div>` : ""}
        </div>
        ${mix.is_public ? "" : `<div class="manage-screen-hidden-notice"><span>🔒</span><span><strong>Private.</strong> Only you can see this page. Make the Pack public in Feeds to share it.</span></div>`}
        <div class="manage-screen-field">
          <div class="create-flow-label">In this Pack</div>
          <div class="pack-source-rows">${chips}</div>${more}
        </div>
        ${listedHtml}
        <div class="pack-actions">
          <button class="btn primary" id="packFollowBtn">${followLabel}</button>
          ${packShareButtonHtml(mix)}
        </div>
        ${mix.is_public && !mix.auto_sync && sources.some(s => s.source_type === "admin_outlet") ? `<button class="btn" id="packCopyBtn" style="width:100%; margin-top:10px;">Copy and customize</button>` : ""}
        <button class="btn" id="packMakeOwnBtn" style="width:100%; margin-top:10px;">${isSupportList ? "Make your own list of publications you support" : "Make your own RSS Pack"}</button>
        <a href="${location.origin}/api/mixes/${encodeURIComponent(mix.slug)}/rss" class="tile-sheet-rss" target="_blank" rel="noopener">📡 Subscribe via RSS</a>
        ${(mix.remixes || []).length ? `<div class="section-label" style="margin-top:22px;">REMIXED BY READERS</div>${mix.remixes.map(r => `<div class="top-pick-row"><a href="/source/?pack=${encodeURIComponent(r.slug)}" class="top-pick-name" style="color:inherit;">${escapeHtml(r.name)}</a><span class="manage-screen-stat" style="margin:0;">${escapeHtml(r.by || "A reader")}</span></div>`).join("")}` : ""}
        ${latest ? `<div class="section-label" style="margin-top:22px;">LATEST</div>${latest}` : ""}
        <a href="/source/" class="ob-whats-this" style="display:block; margin-top:16px;">← Back to SOURCE!</a>
      </div>`;
    wirePackShareButton(main, mix);
    const packCopyBtn = document.getElementById("packCopyBtn");
    if (packCopyBtn) packCopyBtn.addEventListener("click", async () => {
      if (!requireSignIn("Sign in to copy this RSS Pack.", () => packCopyBtn.click())) return;
      packCopyBtn.disabled = true;
      packCopyBtn.textContent = "Copying\u2026";
      try {
        const srcs = sources.filter(s => s.source_type === "admin_outlet" && s.outlet).slice(0, 25).map(s => ({ source_type: "admin_outlet", outlet: s.outlet }));
        const created = await api("/api/mixes", { method: "POST", body: JSON.stringify({ name: `My ${mix.name} (copy)`, sources: srcs, is_public: false, forked_from: mix.slug }) });
        await loadMyMixes(true);
        try { history.replaceState(null, "", "/source/"); } catch (e) {}
        renderActiveTab();
        toast(`Created "${created.name}". It\u2019s yours to edit.`);
        openManagePack(created.slug);
      } catch (e) {
        toast(e.message || "Couldn\u2019t copy that RSS Pack.");
        packCopyBtn.disabled = false;
        packCopyBtn.textContent = "Copy and customize";
      }
    });
    document.getElementById("packMakeOwnBtn").addEventListener("click", async () => {
      // Leave the ?pack= URL so a refresh doesn't bounce back to this page.
      try { history.replaceState(null, "", "/source/"); } catch (e) {}
      if (isSupportList) {
        await switchTab("you");
        const card = document.getElementById("youSupportCard");
        if (card && card.scrollIntoView) card.scrollIntoView({ block: "start" });
      } else {
        await switchTab("sources");
        openCreateFlow();
      }
    });
    document.getElementById("packFollowBtn").addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      if (!requireSignIn("Sign in to follow this RSS Pack.", () => btn.click())) return;
      btn.disabled = true;
      try {
        if (following) await api(`/api/my/spray-bar/${encodeURIComponent(mix.slug)}`, { method: "DELETE" });
        else await api("/api/my/spray-bar/add", { method: "POST", body: JSON.stringify({ slug: mix.slug }) });
        toast(following ? "Removed from your Read toggle." : "Added to your Read toggle.");
        renderPublicPack(slug, Promise.resolve());
      } catch (e) {
        toast(e.message || "Couldn't update that.");
        btn.disabled = false;
      }
    });
  }

  // ----- Public "shared saves" view (?saves=<slug>) -----
  // A visitor opening a shared save-list link doesn't sign in or land on
  // a normal tab — this renders read-only, straight into #main, same
  // "?spray=<slug> auto-opens on load" pattern spray.html already uses
  // for its own shareable links.
  async function renderPublicTopList(slug) {
    const main = document.getElementById("main");
    main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">Loading list\u2026</div></div></div>`;
    let data;
    try { data = await api(`/api/top-lists/${encodeURIComponent(slug)}`); }
    catch (e) {
      main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">This list isn\u2019t shared (or doesn\u2019t exist).</div></div><a href="/source/" class="ob-whats-this" style="display:block; margin-top:16px;">\u2190 Back to SOURCE!</a></div>`;
      return;
    }
    const names = data.names || [];
    main.innerHTML = `
      <div class="source-single-col-screen pack-page">
        <div class="pack-page-head">
          <div class="pack-page-title">${data.byline ? escapeHtml(data.byline) + " reads these first" : "A reader reads these first"}</div>
          <div class="manage-screen-stat">${names.length} publication${names.length === 1 ? "" : "s"}</div>
        </div>
        <div>${names.map(n => `<div class="top-pick-row"><span class="top-pick-name">${escapeHtml(n.name)}</span>${/^https?:\/\//i.test(n.support_url || "") ? `<a class="chip-support" href="${escapeHtml(n.support_url)}" target="_blank" rel="noopener noreferrer">Support</a>` : ""}</div>`).join("")}</div>
        <button type="button" class="btn top-share-btn" id="topPageMake">Make your own list of top publications</button>
        <a href="/source/" class="ob-whats-this" style="display:block; margin-top:16px;">\u2190 Back to SOURCE!</a>
      </div>`;
    const mk = document.getElementById("topPageMake");
    if (mk) mk.addEventListener("click", () => {
      try { history.replaceState(null, "", "/source/"); } catch (_) {}
      renderActiveTab();
      openTopPicker();
    });
  }

  async function renderPublicSaves(slug) {
    const main = document.getElementById("main");
    main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">Loading saved items…</div></div></div>`;
    let data;
    try {
      data = await api(`/api/saves/${encodeURIComponent(slug)}`);
    } catch (e) {
      main.innerHTML = `<div class="source-single-col-screen"><div class="card"><div class="card-meta">This save list isn't public (or doesn't exist).</div></div></div>`;
      return;
    }
    const items = data.items || [];
    main.innerHTML = `
      <div class="source-single-col-screen">
      <div class="section-label">SHARED SAVES</div>
      <div class="section-sub">${items.length} item${items.length === 1 ? "" : "s"} someone chose to keep — read-only, not an RSS Pack.</div>
      ${items.length === 0
        ? `<div class="card"><div class="card-meta">Nothing here yet.</div></div>`
        : items.map(it => `
          <div class="card">
            <a class="card-link" href="${escapeHtml(it.link)}" target="_blank" rel="noopener">
              <div class="card-meta">${outletChip(it.outlet)}<span>${relTime(it.saved_at)}</span></div>
              <div class="card-title">${escapeHtml(it.title)}</div>
              ${it.excerpt ? `<div class="card-excerpt">${escapeHtml(it.excerpt)}</div>` : ""}
            </a>
          </div>`).join("")}
      <a href="/source/" class="ob-whats-this" style="display:block; margin-top:16px;">← Back to SOURCE!</a>
      </div>`;
  }

  // ---------------------------------------------------------------
  // Search (v1.1) — typeahead over recent dispatches. Retrieval only:
  // results come back newest-first from GET /api/search, never ranked,
  // never carrying engagement numbers. The panel is a normal block
  // inserted under the header (not a floating overlay), so it behaves
  // the same in Mobile, Desktop and the phone-frame preview.
  // ---------------------------------------------------------------
  const SEARCH_MIN = 2;
  const SEARCH_PREVIEW_LIMIT = 8;
  const SEARCH_ALL_LIMIT = 50;
  let searchSeq = 0;
  let searchAbort = null;
  let searchTimer = null;

  function highlightMatch(text, q) {
    const raw = String(text || "");
    if (!q) return escapeHtml(raw);
    const lower = raw.toLowerCase();
    const needle = q.toLowerCase();
    let out = "";
    let i = 0;
    while (i < raw.length) {
      const hit = lower.indexOf(needle, i);
      if (hit === -1) { out += escapeHtml(raw.slice(i)); break; }
      out += escapeHtml(raw.slice(i, hit)) + "<mark>" + escapeHtml(raw.slice(hit, hit + needle.length)) + "</mark>";
      i = hit + needle.length;
    }
    return out;
  }

  // Desktop reader-pane integration: Classic and the two-pane Headlines/
  // Expanded views have a reader pane; Scroll, Columns and Mobile don't,
  // so a search result there keeps opening the article directly.
  function searchCanUsePane() {
    if (getLayoutMode() !== "desktop") return false;
    const mode = getReadDisplay();
    return mode !== "scroll" && mode !== "columns";
  }

  function openSearchResultInPane(d) {
    const item = {
      id: d.id,
      headline: d.headline,
      title: d.headline,
      outlet: d.outlet,
      date: d.date,
      link: d.link,
      excerpt: d.excerpt,
      tip_url: d.tip_url || null,
      subscribe_url: d.subscribe_url || null,
    };
    selectedDispatch = item;
    if (activeTab === "read" && document.getElementById("readerPane")) {
      renderReaderPane(item, false, undefined);
      const feed = document.getElementById("readerFeed");
      if (feed) {
        feed.querySelectorAll(".feed-item, .feed-item-classic").forEach((b) => {
          b.classList.toggle("active", b.dataset.id === String(item.id));
        });
      }
    } else {
      // Not on Read (or Read hasn't painted its panes yet): have the
      // next Read render open with this item selected.
      pendingSearchDispatch = item;
      if (activeTab !== "read") switchTab("read");
      else renderRead();
    }
    // Pane artwork — dispatches don't store an image, so fetch it the
    // same way the list thumbnails do, then repaint the pane if the
    // reader is still looking at this item.
    if (typeof item.id === "number") {
      api(`/api/dispatches/thumbnails?ids=${item.id}`).then((map) => {
        const url = map && map[item.id];
        if (url && selectedDispatch === item && document.getElementById("readerPane")) {
          item.image_url = url;
          renderReaderPane(item, false, undefined);
        }
      }).catch(() => { /* artwork is a nice-to-have */ });
    }
  }

  // Floating nav + header that slides away while reading down (phone layout only).
  // Find and View stay reachable as two small pills; scrolling up brings it all back.
  function initChrome() {
    const mk = (id, label, cls, target) => {
      const b = document.createElement("button");
      b.type = "button"; b.id = id; b.className = "float-pill " + cls; b.textContent = label;
      b.addEventListener("click", () => { document.body.classList.remove("hdr-hidden"); const t = document.getElementById(target); if (t) t.click(); });
      document.body.appendChild(b);
    };
    document.addEventListener("click", ev => {
      const b = ev.target.closest && ev.target.closest("[data-topdelta], #topOnBtn");
      if (!b) return;
      setTopN(b.id === "topOnBtn" ? 3 : topN + parseInt(b.dataset.topdelta, 10));
    });
    // Hide on a deliberate scroll down, show on a deliberate scroll up. Needs a real
    // run in one direction (28px) and ignores rubber-banding past the ends, so the
    // header and Find/View pills no longer flicker during momentum scrolling.
    let last = window.scrollY || 0, run = 0, ticking = false;
    window.addEventListener("scroll", () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        if (document.body.dataset.layout === "desktop" || activeTab !== "read") { document.body.classList.remove("hdr-hidden"); return; }
        const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        const y = window.scrollY || 0;
        if (y < 0 || y > maxY) { last = Math.min(Math.max(y, 0), maxY); return; } // bounce
        const dy = y - last;
        run = (dy > 0) === (run > 0) ? run + dy : dy;
        last = y;
        if (y < 60) { document.body.classList.remove("hdr-hidden"); run = 0; }
        else if (run > 28 && y > 120) { document.body.classList.add("hdr-hidden"); run = 0; }
        else if (run < -28) { document.body.classList.remove("hdr-hidden"); run = 0; }
      });
    }, { passive: true });
  }
  function initSearch() {
    const btn = document.getElementById("searchBtn");
    const header = document.querySelector(".source-header");
    if (!btn || !header) return;

    const panel = document.createElement("div");
    panel.className = "search-panel";
    panel.id = "searchPanel";
    panel.hidden = true;
    panel.innerHTML = `
      <div class="search-input-row">
        <input type="search" id="searchInput" class="search-input" placeholder="Search recent headlines" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Search recent headlines" maxlength="80">
        <button type="button" class="search-close" id="searchClose" aria-label="Close search">×</button>
      </div>
      <div class="search-results" id="searchResults" role="listbox"></div>`;
    header.after(panel);

    const input = panel.querySelector("#searchInput");
    const results = panel.querySelector("#searchResults");
    let lastResults = [];

    function setHint(text) {
      results.innerHTML = `<div class="search-state">${escapeHtml(text)}</div>`;
      panel.classList.remove("search-expanded");
    }

    function openSearch() {
      panel.hidden = false;
      btn.setAttribute("aria-expanded", "true");
      if (!input.value.trim()) setHint("Type to search the last couple of weeks of headlines.");
      input.focus();
    }
    function closeSearch() {
      panel.hidden = true;
      btn.setAttribute("aria-expanded", "false");
      clearTimeout(searchTimer);
      if (searchAbort) searchAbort.abort();
    }

    async function runSearch(q, limit) {
      const seq = ++searchSeq;
      if (searchAbort) searchAbort.abort();
      searchAbort = new AbortController();
      results.innerHTML = `<div class="search-state">Searching…</div>`;
      try {
        const data = await api(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`, { signal: searchAbort.signal });
        if (seq !== searchSeq) return; // a newer keystroke already took over
        const list = (data && data.results) || [];
        const days = (data && data.window_days) || 14;
        if (list.length === 0) {
          setHint(`Nothing in the last ${days} days for "${q}".`);
          return;
        }
        const expanded = limit > SEARCH_PREVIEW_LIMIT;
        panel.classList.toggle("search-expanded", expanded);
        lastResults = list;
        results.innerHTML = list.map((d) => `
          <a class="search-result" role="option" data-id="${escapeHtml(String(d.id))}" href="${escapeHtml(d.link)}" target="_blank" rel="noopener">
            <span class="search-result-title">${highlightMatch(d.headline, q)}</span>
            <span class="search-result-meta">${outletChip(d.outlet)}<span>${relTime(d.date)}</span></span>
          </a>`).join("")
          + (!expanded && list.length >= SEARCH_PREVIEW_LIMIT
            ? `<button type="button" class="search-see-all" id="searchSeeAll">See all results</button>`
            : `<div class="search-state search-footnote">Newest first · last ${days} days</div>`);
        const seeAll = results.querySelector("#searchSeeAll");
        if (seeAll) seeAll.addEventListener("click", () => runSearch(q, SEARCH_ALL_LIMIT));
      } catch (e) {
        if (e && e.name === "AbortError") return;
        if (seq !== searchSeq) return;
        setHint(e && e.status === 429 ? "Slow down a moment, then try again." : "Search isn't available right now.");
      }
    }

    input.addEventListener("input", () => {
      clearTimeout(searchTimer);
      const q = input.value.trim();
      if (q.length < SEARCH_MIN) {
        searchSeq++;
        if (searchAbort) searchAbort.abort();
        setHint(q.length === 0 ? "Type to search the last couple of weeks of headlines." : "Keep typing…");
        return;
      }
      searchTimer = setTimeout(() => runSearch(q, SEARCH_PREVIEW_LIMIT), 250);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        const first = results.querySelector(".search-result");
        if (first) { e.preventDefault(); first.focus(); }
      } else if (e.key === "Enter") {
        const q = input.value.trim();
        if (q.length >= SEARCH_MIN) { clearTimeout(searchTimer); runSearch(q, SEARCH_ALL_LIMIT); }
      }
    });

    results.addEventListener("keydown", (e) => {
      const items = Array.from(results.querySelectorAll(".search-result"));
      const idx = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" && idx > -1 && idx < items.length - 1) { e.preventDefault(); items[idx + 1].focus(); }
      else if (e.key === "ArrowUp" && idx > -1) { e.preventDefault(); (idx === 0 ? input : items[idx - 1]).focus(); }
    });

    results.addEventListener("click", (e) => {
      const a = e.target.closest && e.target.closest(".search-result");
      if (!a) return;
      // Leave new-tab / modified clicks alone, and fall back to opening
      // the article directly anywhere there's no reader pane.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (!searchCanUsePane()) return;
      const d = lastResults.find((x) => String(x.id) === a.dataset.id);
      if (!d) return;
      e.preventDefault();
      openSearchResultInPane(d);
      closeSearch();
    });

    panel.querySelector("#searchClose").addEventListener("click", closeSearch);
    btn.addEventListener("click", () => { panel.hidden ? openSearch() : closeSearch(); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !panel.hidden) closeSearch();
    });
  }

  document.addEventListener("DOMContentLoaded", async () => {
    // Capture a bearer token handed back from the magic-link email flow
    // (see GET /api/auth/verify's `app=source` branch server-side) BEFORE
    // refreshSession() runs, so the very first /api/me call already sends
    // it. Strip it from the URL bar immediately after — a session token
    // sitting in browser history/address bar is worth cleaning up even
    // though the cookie set alongside it means this isn't the only way
    // in. This also happens to be exactly the mechanism a future
    // Capacitor deep-link handler could reuse (open the app with
    // ?auth_token=... in its own URL), so nothing here is throwaway.
    const authTokenParam = new URLSearchParams(location.search).get("auth_token");
    if (authTokenParam) {
      setToken(authTokenParam);
      const cleanUrl = new URL(location.href);
      cleanUrl.searchParams.delete("auth_token");
      history.replaceState(null, "", cleanUrl.toString());
    }

    // Capacitor deep-link handoff (native app only — see this file's
    // Capacitor App plugin bridge, loaded before this script, which is a
    // no-op outside a native context). Two cases the App plugin covers:
    // the app was already running and the reader tapped a Universal Link
    // (appUrlOpen fires), or the tap is what LAUNCHED the app cold
    // (getLaunchUrl covers that case since appUrlOpen can otherwise fire
    // before any listener has attached).
    if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform() &&
        window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
      window.Capacitor.Plugins.App.addListener("appUrlOpen", (data) => {
        if (data && data.url && !handleSourceSchemeUrl(data.url)) handleIncomingAuthUrl(data.url);
      });
      window.Capacitor.Plugins.App.getLaunchUrl()
        .then((res) => {
          if (!res || !res.url) return;
          // The launch URL is returned again after every page load, so handle it ONCE per app
          // session. Without this a widget tap reloads the page, finds the same launch URL and
          // reloads again, in a loop (and the story page's Back link could never leave it).
          let done = null;
          try { done = sessionStorage.getItem("source_launch_done"); } catch (_) {}
          if (done === res.url) return;
          try { sessionStorage.setItem("source_launch_done", res.url); } catch (_) {}
          if (!handleSourceSchemeUrl(res.url)) handleIncomingAuthUrl(res.url);
        })
        .catch(() => { /* not launched via a URL — nothing to do */ });
    }

    // In-app browser (native app only, see helper above) — safe to call
    // unconditionally, it no-ops immediately on plain web/PWA.
    setupInAppBrowserLinkHandling();

    document.body.dataset.layout = getLayoutMode();
    renderLayoutReview();
    renderViewMenu();
    renderTabBar();

    // If the viewport crosses the 700px breakpoint at runtime (window resize,
    // or rotating a tablet), re-resolve the layout mode so a narrow window
    // never stays stuck rendering Desktop with its toggle hidden.
    let lastResolvedLayout = getLayoutMode();
    window.addEventListener("resize", () => {
      const resolved = getLayoutMode();
      if (resolved !== lastResolvedLayout) {
        lastResolvedLayout = resolved;
        document.body.dataset.layout = resolved;
        renderLayoutReview();
        renderViewMenu();
        renderActiveTab();
        renderDesktopSidePanel();
      }
    });

    document.addEventListener("click", () => {
      const list = document.getElementById("viewMenuList");
      const btn = document.getElementById("viewMenuBtn");
      if (list && !list.hidden) {
        list.hidden = true;
        if (btn) btn.setAttribute("aria-expanded", "false");
      }
      const panelList = document.getElementById("panelSettingsList");
      const panelBtn = document.getElementById("panelSettingsBtn");
      if (panelList && !panelList.hidden) {
        panelList.hidden = true;
        if (panelBtn) panelBtn.setAttribute("aria-expanded", "false");
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && readerFullscreen) toggleReaderFullscreen();
    });

    initSearch();
    initGetAppStrip();
    initChrome();

    const feedsBtn = document.getElementById("feedsBtn");
    if (feedsBtn) feedsBtn.addEventListener("click", () => openDisplaySheet());
    // Coming back to the app after a while shows fresh Top Stories without a manual refresh.
    const backToApp = () => {
      if (document.visibilityState === "hidden") return;
      if (activeTab !== "read" || coverageView || document.querySelector(".onboarding")) return;
      if (Date.now() - readLoadedAt > 10 * 60 * 1000) renderRead();
    };
    document.addEventListener("visibilitychange", backToApp);
    // iOS can leave the page panned sideways after the keyboard closes. Put it back.
    document.addEventListener("focusout", () => {
      setTimeout(() => { if (window.scrollX) window.scrollTo(0, window.scrollY); }, 80);
    });
    window.addEventListener("pageshow", backToApp);
    if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
      try { window.Capacitor.Plugins.App.addListener("appStateChange", (st) => { if (st && st.isActive) backToApp(); }); } catch (_) {}
    }
    // Pull down at the top of the page to refresh (phones). Shows a small hint, then
    // runs the same refresh as the button.
    (function initPullToRefresh() {
      let startY = 0, dist = 0, active = false, hint = null, busy = false;
      const showHint = (d) => {
        if (!hint) { hint = document.createElement("div"); hint.className = "ptr-hint"; document.body.appendChild(hint); }
        hint.textContent = d >= 70 ? "Release to refresh" : "Pull to refresh";
        hint.style.opacity = String(Math.min(1, d / 50));
        hint.classList.toggle("ready", d >= 70);
      };
      const hideHint = () => { if (hint) { hint.remove(); hint = null; } };
      document.addEventListener("touchstart", (e) => {
        active = false; dist = 0;
        if (busy || e.touches.length !== 1 || (window.scrollY || 0) > 0) return;
        if (getLayoutMode() === "desktop" || document.querySelector(".spray-picker-overlay, .tune-overlay, .onboarding")) return;
        startY = e.touches[0].clientY; active = true;
      }, { passive: true });
      document.addEventListener("touchmove", (e) => {
        if (!active) return;
        const dy = e.touches[0].clientY - startY;
        if (dy <= 8) { dist = 0; hideHint(); return; }
        dist = Math.min(dy, 140); showHint(dist);
      }, { passive: true });
      const end = async () => {
        const go = active && dist >= 70;
        active = false; dist = 0; hideHint();
        if (!go || busy) return;
        busy = true;
        try { const b = document.getElementById("refreshBtn"); if (b) b.click(); } finally { setTimeout(() => { busy = false; }, 1500); }
      };
      document.addEventListener("touchend", end, { passive: true });
      document.addEventListener("touchcancel", () => { active = false; dist = 0; hideHint(); }, { passive: true });
    })();
    const refreshBtn = document.getElementById("refreshBtn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", async () => {
        refreshBtn.classList.add("spinning");
        topWatch = { before: currentTopKey };
        forceFresh = true;
        try {
          await renderActiveTab();
          toast("Refreshed");
        } catch (e) {
          toast("Couldn't refresh — try again.");
        } finally {
          forceFresh = false;
          refreshBtn.classList.remove("spinning");
        }
      });
    }

    // Fire the session check WITHOUT awaiting it before rendering — the
    // default "read" tab (activeTab always starts as "read" on a fresh
    // load) doesn't need to know sign-in state to fetch/render its own
    // list, and renderYou() already re-checks the session itself whenever
    // a reader actually visits that tab. Awaiting refreshSession() first
    // meant the app was serializing two genuinely independent network
    // round-trips (auth check, then content fetch) for no real reason —
    // this lets them run concurrently instead. renderDesktopSidePanel()
    // is kept correctly sequenced AFTER the session resolves (not
    // parallelized) since syncPanelPrefsFromAccount() inside it does
    // synchronously depend on currentUser being resolved already, to
    // correctly sync a signed-in reader's account-level panel prefs.
    const sessionPromise = refreshSession();

    const bootParams = new URLSearchParams(location.search);
    const sharedSavesSlug = bootParams.get("saves");
    const sharedPackSlug = bootParams.get("pack");
    const sharedTopSlug = bootParams.get("top");
    const sharedStoryId = bootParams.get("story");
    if (sharedSavesSlug) {
      renderPublicSaves(sharedSavesSlug);
    } else if (sharedStoryId && /^\d{1,12}$/.test(sharedStoryId)) {
      renderPublicStory(sharedStoryId, sessionPromise);
    } else if (sharedTopSlug && /^[a-f0-9]{10}$/.test(sharedTopSlug)) {
      renderPublicTopList(sharedTopSlug);
    } else if (sharedPackSlug) {
      renderPublicPack(sharedPackSlug, sessionPromise);
    } else {
      renderActiveTab();
    }

    await sessionPromise;
    renderDesktopSidePanel();

    if (!localStorage.getItem(ONBOARDED_KEY)) {
      showOnboarding();
    }

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/source/sw.js").catch(() => { /* fail soft */ });
    }
  });
})();
