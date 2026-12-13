// Web Push sender for notification inserts and in-app test sends.
// Auth is the shared x-push-secret (pg_net) or a signed-in user JWT (test button).
import * as webpush from "jsr:@negrel/webpush@0.5.0";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-push-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

function env(name: string): string {
  return Deno.env.get(name) || "";
}

function b64urlToBytes(input: string): Uint8Array {
  const s = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob(s + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function vapidKeysToJwk(publicKey: string, privateKey: string) {
  const pub = b64urlToBytes(publicKey);
  const d = b64urlToBytes(privateKey);
  if (pub.length !== 65 || pub[0] !== 4) {
    throw new Error("Invalid VAPID public key");
  }
  if (d.length !== 32) {
    throw new Error("Invalid VAPID private key");
  }
  const x = bytesToB64url(pub.slice(1, 33));
  const y = bytesToB64url(pub.slice(33, 65));
  const dB64 = bytesToB64url(d);
  return {
    publicKey: {
      kty: "EC",
      crv: "P-256",
      alg: "ES256",
      x,
      y,
      key_ops: ["verify"],
      ext: true,
    },
    privateKey: {
      kty: "EC",
      crv: "P-256",
      alg: "ES256",
      x,
      y,
      d: dB64,
      key_ops: ["sign"],
      ext: true,
    },
  };
}

function notificationFromPayload(payload: Record<string, unknown>) {
  const rec = (payload && ((payload.record || payload.notification) as Record<string, unknown>)) || payload || {};
  return {
    id: rec.id || rec.notification_id || null,
    user_id: rec.user_id as string | undefined,
    title: (rec.title as string) || "Monthly Budget",
    body: (rec.body as string) || "",
    link: (rec.link as string) || "dashboard.html",
    type: (rec.type as string) || "notification",
  };
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function endpointHost(endpoint: string): string {
  try { return new URL(endpoint).host; } catch { return "unknown"; }
}

async function restInsert(supabaseUrl: string, serviceKey: string, table: string, row: unknown, upsert = false) {
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/${table}`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: "Bearer " + serviceKey,
        "Content-Type": "application/json",
        Prefer: upsert ? "resolution=merge-duplicates,return=minimal" : "return=minimal",
      },
      body: JSON.stringify(row),
    });
    if (!res.ok) console.error(`insert into ${table} failed`, res.status, (await res.text()).slice(0, 200));
  } catch (err) {
    console.error(`insert into ${table} failed`, err instanceof Error ? err.message : String(err));
  }
}

async function describePushError(err: unknown): Promise<{ status: number; message: string }> {
  const anyErr = err as {
    message?: string;
    status?: number;
    statusCode?: number;
    response?: Response;
    isGone?: () => boolean;
  } | null;
  let status = Number(anyErr?.statusCode || anyErr?.status || anyErr?.response?.status || 0) || 0;
  let message = "";
  if (anyErr?.response && typeof anyErr.response.text === "function") {
    try {
      const text = (await anyErr.response.clone().text()).slice(0, 180);
      message = `pushing message failed: ${anyErr.response.status} ${anyErr.response.statusText}${text ? " " + text : ""}`;
      status = status || anyErr.response.status;
    } catch {
      message = `pushing message failed: ${anyErr.response.status} ${anyErr.response.statusText}`;
    }
  }
  if (!message) {
    if (err instanceof Error && err.message) message = err.message;
    else if (err && typeof err.toString === "function") {
      const s = String(err.toString());
      if (s && s !== "[object Object]") message = s;
    }
  }
  if (!message) message = "unknown push error";
  return { status, message: message.slice(0, 240) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });

  const expected = env("PUSH_WEBHOOK_SECRET");
  const gotSecret = req.headers.get("x-push-secret") || "";
  const hookAuth = !!(expected && gotSecret === expected);

  const publicKey = env("VAPID_PUBLIC_KEY");
  const privateKey = env("VAPID_PRIVATE_KEY");
  const subject = env("VAPID_SUBJECT") || "mailto:push@monthly-budget.app";
  const supabaseUrl = env("SUPABASE_URL");
  const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!publicKey || !privateKey || !supabaseUrl || !serviceKey) {
    return json(500, { error: "Push is not configured" });
  }

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return json(400, { error: "Invalid JSON" });
  }

  // Service worker pushsubscriptionchange: swap an old endpoint for a new one.
  // Proof of ownership is the old endpoint plus its auth secret, both only known to that device.
  if (payload.action === "rotate") {
    const oldEndpoint = String(payload.old_endpoint || "");
    const oldAuth = String(payload.old_auth || "");
    const next = (payload.subscription || {}) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
    if (!oldEndpoint || !oldAuth || !next.endpoint || !next.keys?.p256dh || !next.keys?.auth) {
      return json(400, { error: "Missing subscription data" });
    }
    const lookup = await fetch(
      `${supabaseUrl}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(oldEndpoint)}&auth=eq.${encodeURIComponent(oldAuth)}&select=id,user_id,user_agent`,
      { headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey } },
    );
    const rows = lookup.ok ? await lookup.json() : [];
    if (!Array.isArray(rows) || !rows.length) return json(404, { error: "Unknown subscription" });
    await fetch(`${supabaseUrl}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(next.endpoint)}`, {
      method: "DELETE", headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey },
    });
    const upd = await fetch(`${supabaseUrl}/rest/v1/push_subscriptions?id=eq.${rows[0].id}`, {
      method: "PATCH",
      headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ endpoint: next.endpoint, p256dh: next.keys.p256dh, auth: next.keys.auth, created_at: new Date().toISOString() }),
    });
    if (!upd.ok) return json(502, { error: "Could not update subscription", status: upd.status });
    return json(200, { ok: true, rotated: 1 });
  }

  const note = notificationFromPayload(payload);
  const attempt = Number(payload.attempt) || 1;
  const isTest = payload.test === true || note.type === "push_test";
  let userId = note.user_id;
  let onlyEndpoint = typeof payload.endpoint === "string" ? String(payload.endpoint) : "";

  if (!hookAuth) {
    const auth = req.headers.get("Authorization") || "";
    const jwt = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!jwt) return json(401, { error: "Unauthorized" });
    const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: "Bearer " + jwt, apikey: serviceKey },
    });
    if (!userRes.ok) return json(401, { error: "Unauthorized" });
    const user = await userRes.json();
    const uid = user && user.id;
    if (!uid) return json(401, { error: "Unauthorized" });
    userId = uid;
    if (!isTest) return json(403, { error: "Signed-in calls are only for test notifications" });
  }

  if (!userId) return json(400, { error: "Missing user_id" });

  const subRes = await fetch(
    `${supabaseUrl}/rest/v1/push_subscriptions?user_id=eq.${encodeURIComponent(userId)}&select=endpoint,p256dh,auth`,
    { headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey } },
  );
  if (!subRes.ok) {
    return json(502, { error: "Could not load subscriptions", status: subRes.status });
  }
  let subs = await subRes.json();
  if (!Array.isArray(subs) || !subs.length) {
    if (hookAuth && !isTest) {
      await restInsert(supabaseUrl, serviceKey, "push_delivery_log", {
        notification_id: note.id, user_id: userId, attempt, http_status: 200, sent: 0, attempted: 0, stale: 0,
        detail: "no_subscription",
      });
    }
    return json(200, { ok: false, sent: 0, results: [], error: "No push subscription on this account. Enable notifications first." });
  }
  if (onlyEndpoint) {
    subs = subs.filter((s: { endpoint: string }) => s.endpoint === onlyEndpoint);
    if (!subs.length) {
      return json(200, { ok: false, sent: 0, results: [], error: "This device is not registered for push. Re-enable notifications and try again." });
    }
  }

  let url = note.link || "/dashboard.html";
  if (!/^https?:/i.test(url)) {
    if (!url.startsWith("/")) url = "/" + url;
  }
  if (note.id && String(url).indexOf("n=") === -1) {
    url += (String(url).indexOf("?") >= 0 ? "&" : "?") + "n=" + encodeURIComponent(String(note.id));
  }

  const tag = note.id
    ? "mb-" + note.id
    : "mb-" + (note.type || "note") + "-" + Date.now();
  const body = {
    title: isTest ? (note.title || "Test notification") : note.title,
    body: isTest
      ? (note.body || "If you can see this, phone notifications are working.")
      : note.body,
    icon: "https://budget.audiobooknovels.in/icons/icon-192.png?v=30",
    badge: "https://budget.audiobooknovels.in/icons/badge-96.png?v=30",
    tag,
    renotify: true,
    silent: false,
    vibrate: [200, 100, 200],
    url,
    id: note.id,
  };

  let appServer: webpush.ApplicationServer;
  try {
    const vapidKeys = await webpush.importVapidKeys(vapidKeysToJwk(publicKey, privateKey), { extractable: false });
    appServer = await webpush.ApplicationServer.new({
      contactInformation: subject.startsWith("mailto:") ? subject : "mailto:" + subject,
      vapidKeys,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "vapid";
    return json(500, { error: "Could not init push", message: message.slice(0, 120) });
  }

  const results: Array<{ host: string; status: number; message?: string; tries: number }> = [];
  const stale: string[] = [];
  for (const sub of subs) {
    const host = endpointHost(sub.endpoint);
    let tries = 0;
    let last: { status: number; message: string } | null = null;
    while (tries < 2) {
      tries++;
      try {
        const subscriber = appServer.subscribe({
          endpoint: sub.endpoint,
          expirationTime: null,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        });
        await subscriber.pushTextMessage(JSON.stringify(body), {
          ttl: 60 * 60 * 12,
          urgency: webpush.Urgency?.High || "high",
        });
        last = null;
        break;
      } catch (err) {
        last = await describePushError(err);
        // Retry once only for transient failures (network, rate limit, server errors).
        const transient = last.status === 0 || last.status === 429 || last.status >= 500;
        if (!transient) break;
        if (tries < 2) await sleep(700);
      }
    }
    if (!last) {
      results.push({ host, status: 201, tries });
    } else {
      results.push({ host, status: last.status, message: last.message, tries });
      console.error("push failed", host, last.status, last.message);
      if (last.status === 404 || last.status === 410) stale.push(sub.endpoint);
    }
  }

  for (const endpoint of stale) {
    try {
      await fetch(
        `${supabaseUrl}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(endpoint)}`,
        { method: "DELETE", headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey } },
      );
      await restInsert(supabaseUrl, serviceKey, "push_dead_endpoints", {
        endpoint_hash: await sha256Hex(endpoint), status: 410, created_at: new Date().toISOString(),
      }, true);
    } catch (err) {
      console.error("stale cleanup failed", err instanceof Error ? err.message : String(err));
    }
  }

  const sent = results.filter((r) => r.status >= 200 && r.status < 300).length;
  const hardFail = sent === 0 && results.some((r) => r.status !== 404 && r.status !== 410 && (r.status < 200 || r.status >= 300));
  if (!isTest || note.id) {
    await restInsert(supabaseUrl, serviceKey, "push_delivery_log", {
      notification_id: note.id, user_id: userId, attempt, http_status: hardFail ? 502 : 200,
      sent, attempted: results.length, stale: stale.length, results,
    });
  }
  return json(hardFail ? 502 : 200, {
    ok: sent > 0,
    sent,
    stale: stale.length,
    attempted: results.length,
    results,
  });
});
