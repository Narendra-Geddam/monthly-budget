/* Monthly Budget service worker: versioned cache + web push. */
const SHELL_CACHE = "mb-shell-v60";
// Supabase URL, anon key and VAPID public key, for re-registering rotated push subscriptions.
try { self.window = self; importScripts("config.js"); } catch (e) { /* optional */ }
const BASE = (self.location.pathname || "").replace(/\/sw\.js$/, "");
const SHELL_FILES = [
  "dashboard.html",
  "activity.html",
  "personal.html",
  "analytics.html",
  "notifications.html",
  "add-expense.html",
  "settle.html",
  "login.html",
  "appearance.html",
  "settings.html",
  "profile.html",
  "styles.css",
  "fonts/plus-jakarta-latin.woff2",
  "fonts/plus-jakarta-latin-ext.woff2",
  "js/common.js",
  "js/settings.js",
  "js/appearance.js",
  "js/profile.js",
  "js/dashboard.js",
  "js/activity.js",
  "js/activity-detail.js",
  "js/personal.js",
  "js/analytics.js",
  "js/notifications.js",
  "js/add-expense.js",
  "js/settle.js",
  "vendor/supabase.min.js",
  "vendor/chart.umd.min.js",
  "config.js",
  "manifest.json",
  "favicon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-192-maskable.png",
  "icons/icon-512-maskable.png",
  "icons/icon-192-monochrome.png",
  "icons/icon-512-monochrome.png",
  "icons/badge-96.png",
  "icons/badge-72.png",
  "icons/badge-48.png",
  "icons/apple-touch-icon.png",
  "icons/og.png",
  "images/illu-house.webp",
  "images/illu-receipts.webp",
  "images/illu-handshake.webp",
  "images/illu-people.webp",
  "images/illu-piggy.webp",
];
const SHELL = SHELL_FILES.map((p) => (BASE || "") + "/" + p);

function withBase(path) {
  if (!path) return (BASE || "") + "/dashboard.html";
  if (/^https?:/i.test(path)) return path;
  return (BASE || "") + "/" + String(path).replace(/^\/+/, "");
}

function isServiceWorkerFile(pathname) {
  return pathname.endsWith("/sw.js") || pathname.endsWith("sw.js");
}
function isVersionFile(pathname) {
  return pathname.endsWith("/version.json") || pathname.endsWith("version.json");
}
function isAppShell(pathname) {
  // HTML, JS and CSS. Served instantly from the device copy and refreshed quietly in the
  // background; a new release changes this file (see SHELL_CACHE), which re-downloads
  // everything and reloads open pages, so nobody is left on old code.
  return /\.(?:html|js|css)$/i.test(pathname) || /\/$/.test(pathname);
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await Promise.all(SHELL.map(async (url) => {
      try {
        const req = new Request(url, { cache: "reload" });
        const res = await fetch(req);
        if (res && res.ok) await cache.put(req, res);
      } catch (e) { /* optional shell file */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const stale = keys.filter((k) => k !== SHELL_CACHE && k.startsWith("mb-shell-"));
    await Promise.all(stale.map((k) => caches.delete(k)));
    await self.clients.claim();
    // Old installed clients may still be showing a cache-first page and have no
    // controllerchange listener. Force them onto the new HTML/JS after an upgrade.
    if (stale.length) {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      await Promise.all(windows.map((client) => {
        try { client.postMessage({ type: "MB_RELOAD" }); } catch (e) { /* ignore */ }
        if (client && typeof client.navigate === "function" && client.url) {
          return client.navigate(client.url).catch(() => {});
        }
        return null;
      }));
    }
  })());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // includes Supabase storage avatars
  if (/\/storage\/v1\//.test(url.pathname) || /\/avatars\//.test(url.pathname)) return;
  if (url.pathname.startsWith("/.netlify/")) return;
  // Never intercept the SW script itself — a cached sw.js would prevent updates.
  if (isServiceWorkerFile(url.pathname) || isVersionFile(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    if (isAppShell(url.pathname)) {
      const key = new Request(url.origin + url.pathname);
      const hit = await cache.match(key);
      const refresh = fetch(req, { cache: "no-cache" }).then((res) => {
        if (res && res.ok && !res.redirected) cache.put(key, res.clone()).catch(() => {});
        return res;
      });
      // v57: a cached shell file is served as it is and never rewritten in the background.
      // Background refreshes used to mix a new JS file with old HTML (or the reverse) in the
      // same cache during a release. New files only arrive together, when a new sw.js
      // precaches the whole shell into a new cache and open pages reload.
      if (hit) return hit;
      try { return await refresh; } catch (err) {
        const any = await cache.match(key);
        if (any) return any;
        throw err;
      }
    }
    const cached = await cache.match(req);
    const network = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    }).catch(() => cached);
    if (cached) {
      network.catch(() => {});
      return cached;
    }
    return network;
  })());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (err) {
    try { payload = { title: "Monthly Budget", body: event.data.text() }; } catch (e2) { payload = {}; }
  }
  const title = payload.title || "Monthly Budget";
  const n = payload.id || payload.notification_id || "";
  let url = payload.url || payload.link || "dashboard.html";
  if (!/^https?:/i.test(url)) url = withBase(url);
  if (n && url.indexOf("n=") === -1) {
    url += (url.indexOf("?") >= 0 ? "&" : "?") + "n=" + encodeURIComponent(n);
  }
  const tag = payload.tag || (n ? "mb-" + n : "mb-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  const opts = {
    body: payload.body || "",
    icon: payload.icon && /^https?:/i.test(payload.icon) ? payload.icon : withBase("icons/icon-192.png"),
    badge: payload.badge && /^https?:/i.test(payload.badge) ? payload.badge : withBase("icons/badge-96.png"),
    tag,
    renotify: true,
    silent: false,
    vibrate: payload.vibrate || [200, 100, 200],
    data: { url: url, id: n, receivedAt: Date.now() },
  };
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    clients.forEach((c) => {
      try { c.postMessage({ type: "mb-push-received", payload: { title, body: opts.body, url, id: n } }); } catch (e) {}
    });
    await self.registration.showNotification(title, opts);
  })());
});

// When the browser rotates a push subscription, register the new one right away
// so notifications keep arriving without the person reopening the app.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    const url = self.SUPABASE_URL;
    const anon = self.SUPABASE_ANON_KEY;
    const vapid = self.VAPID_PUBLIC_KEY;
    const old = event.oldSubscription && event.oldSubscription.toJSON ? event.oldSubscription.toJSON() : null;
    if (!url || !anon || !vapid || !old || !old.endpoint || !old.keys || !old.keys.auth) return;
    let next = event.newSubscription;
    if (!next) {
      const pad = "=".repeat((4 - (vapid.length % 4)) % 4);
      const raw = atob((vapid + pad).replace(/-/g, "+").replace(/_/g, "/"));
      const key = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) key[i] = raw.charCodeAt(i);
      next = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    }
    const sub = next.toJSON();
    await fetch(url + "/functions/v1/send-push", {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: anon, Authorization: "Bearer " + anon },
      body: JSON.stringify({ action: "rotate", old_endpoint: old.endpoint, old_auth: old.keys.auth, subscription: sub }),
    });
  })().catch(() => {}));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || withBase("dashboard.html");
  const abs = new URL(url, self.location.origin).href;
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of list) {
      const same = client.url && new URL(client.url).origin === self.location.origin;
      if (same && "focus" in client) {
        await client.focus();
        try { client.navigate && await client.navigate(abs); } catch (e) {}
        try { client.postMessage({ type: "mb-open", url: abs }); } catch (e2) {}
        return;
      }
    }
    await self.clients.openWindow(abs);
  })());
});
