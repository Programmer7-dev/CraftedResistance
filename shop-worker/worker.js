/**
 * Crafted Resistance shop Worker.
 *
 * The static GitHub Pages site cannot hold a Razorpay secret or verify a payment. This Worker is
 * the only place that talks to Razorpay with the secret key:
 *
 *   POST /api/checkout      creates a Checkout Session with a server-side price
 *   POST /api/entitlements  lists paid purchases for an installation
 *   POST /api/claim         marks a purchase delivered (idempotent)
 *   GET  /api/session       reads a session for the thank-you page
 *   GET  /api/download      reads the per-device download total
 *   POST /api/download      counts one download, at most once per device
 *   POST /api/stripe-webhook verifies Razorpay's signature and stores the entitlement
 *
 * The client sends a player id and a random claim key. Only a SHA-256 hash of
 * player + ":" + key is stored, so a database leak does not expose a usable key.
 *
 * Bindings:
 *   ENTITLEMENTS        KV namespace
 *   DOWNLOADS           KV namespace (download counter; may be the same namespace)
 *   RAZORPAY_KEY_SECRET   secret
 *   RAZORPAY_WEBHOOK_SECRET secret
 *   SITE_URL            variable, e.g. https://programmer7-dev.github.io/CraftedResistance
 */

const CATALOG = {
    URANIUM_10: {
        name: "10 Uranium",
        amount: 199,
        kind: "BLOCK_PACK",
        block: "URANIUM",
        count: 10
    },
    WEAPON_HAMMER: {name: "Hammer", amount: 299, kind: "WEAPON", weapon: "HAMMER"},
    WEAPON_GUN: {name: "Gun", amount: 299, kind: "WEAPON", weapon: "GUN"},
    WEAPON_CRYO_LAUNCHER: {name: "Cryo Launcher", amount: 299, kind: "WEAPON", weapon: "CRYO_LAUNCHER"},
    WEAPON_PLASMA_CANNON: {name: "Plasma Cannon", amount: 399, kind: "WEAPON", weapon: "PLASMA_CANNON"},
    WEAPON_SONIC_PULSE_CANNON: {
        name: "Sonic Pulse Cannon", amount: 399, kind: "WEAPON", weapon: "SONIC_PULSE_CANNON"
    },
    WEAPON_PARTICLE_BEAM: {name: "Particle Beam", amount: 399, kind: "WEAPON", weapon: "PARTICLE_BEAM"},
    WEAPON_VOID_LAUNCHER: {name: "Void Launcher", amount: 499, kind: "WEAPON", weapon: "VOID_LAUNCHER"},
    WEAPON_NANITE_LAUNCHER: {name: "Nanite Launcher", amount: 499, kind: "WEAPON", weapon: "NANITE_LAUNCHER"},
    WEAPON_ANTIMATTER_GUN: {name: "Antimatter Gun", amount: 599, kind: "WEAPON", weapon: "ANTIMATTER_GUN"},
    WEAPON_ANTIMATTER_BLADE: {
        name: "Antimatter Blade", amount: 599, kind: "WEAPON", weapon: "ANTIMATTER_BLADE"
    }
};

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const origin = url.origin;

        if (request.method === "OPTIONS") {
            return new Response(null, {status: 204, headers: corsHeaders(env)});
        }

        try {
            if (url.pathname === "/" && request.method === "GET") {
                return text("Crafted Resistance shop is running.", 200, env);
            }
            if (url.pathname === "/api/checkout" && request.method === "POST") {
                return checkout(request, env, origin);
            }
            if (url.pathname === "/api/entitlements" && request.method === "POST") {
                return entitlements(request, env);
            }
            if (url.pathname === "/api/claim" && request.method === "POST") {
                return claim(request, env);
            }
            if (url.pathname === "/api/session" && request.method === "GET") {
                return sessionStatus(request, env);
            }
            if (url.pathname === "/api/download") {
                if (request.method === "GET") return downloadTotal(env);
                if (request.method === "POST") return recordDownload(request, env);
                return text("ERR METHOD NOT ALLOWED", 405, env);
            }
            if (url.pathname === "/api/razorpay-webhook" && request.method === "POST") {
                return razorpayWebhook(request, env);
            }
            return text("NOT FOUND", 404, env);
        } catch (error) {
            console.error("shop worker error", error && error.stack ? error.stack : error);
            return text("ERR SHOP ERROR", 500, env);
        }
    }
};

function catalogItem(sku) {
    return typeof sku === "string" && Object.prototype.hasOwnProperty.call(CATALOG, sku)
        ? CATALOG[sku] : null;
}

async function checkout(request, env, origin) {
    const form = await request.formData();
    const player = String(form.get("player") || "").trim();
    const key = String(form.get("key") || "").trim();
    const sku = String(form.get("sku") || "").trim();
    const port = clampPort(String(form.get("port") || "0"));
    const item = catalogItem(sku);

    if (!isPlayer(player) || !isClaimKey(key)) {
        return text("ERR INVALID INSTALLATION", 400, env);
    }
    if (!item) {
        return text("ERR UNKNOWN ITEM", 400, env);
    }

    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET || !env.ENTITLEMENTS) return text("ERR SHOP NOT CONFIGURED", 503, env);
    // Test mode only until the account owner verifies currency and fulfillment.
    if (!env.RAZORPAY_KEY_ID.startsWith("rzp_test_")) return text("ERR TEST MODE REQUIRED", 503, env);
    const claimHash = await sha256Hex(player + ":" + key);
    const site = siteUrl(env);
    const link = await razorpay(env, "payment_links", {
        amount: item.amount, currency: "USD", accept_partial: false,
        description: item.name,
        callback_url: site + "/shop-thanks.html?port=" + port + "&api=" + encodeURIComponent(origin),
        callback_method: "get",
        notes: {sku, player, claim_hash: claimHash}
    });
    if (!link.id || !link.short_url) return text("ERR CHECKOUT UNAVAILABLE", 502, env);
    await env.ENTITLEMENTS.put("ent:" + player + ":" + link.id, JSON.stringify({
        sessionId: link.id, player, sku, claimHash, paid: false, delivered: false
    }));
    return text("OK " + link.short_url, 200, env);
}

async function entitlements(request, env) {
    const form = await request.formData();
    const player = String(form.get("player") || "").trim();
    const key = String(form.get("key") || "").trim();
    if (!isPlayer(player) || !isClaimKey(key)) {
        return text("ERR INVALID INSTALLATION", 400, env);
    }
    if (!env.ENTITLEMENTS) {
        return text("ERR SHOP STORAGE IS NOT CONFIGURED", 503, env);
    }

    const claimHash = await sha256Hex(player + ":" + key);
    const prefix = "ent:" + player + ":";
    const lines = [];
    let cursor = undefined;
    do {
        const options = {prefix};
        if (cursor) options.cursor = cursor;
        const page = await env.ENTITLEMENTS.list(options);
        for (const listKey of page.keys) {
            const record = await env.ENTITLEMENTS.get(listKey.name, {type: "json"});
            if (!record || !record.paid || !record.claimHash) continue;
            if (!safeEqual(record.claimHash, claimHash)) continue;
            if (!record.sessionId || !catalogItem(record.sku)) continue;
            lines.push(record.sessionId + "|" + record.sku);
        }
        cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);

    // The game keeps its own delivered-session list, so returning paid purchases even after a
    // previous claim lets a reinstall restore them without handing out duplicates.
    return text("OK\n" + lines.join("\n"), 200, env);
}

async function claim(request, env) {
    const form = await request.formData();
    const player = String(form.get("player") || "").trim();
    const key = String(form.get("key") || "").trim();
    const sessionId = String(form.get("session") || "").trim();
    if (!isPlayer(player) || !isClaimKey(key) || !isSessionId(sessionId)) {
        return text("ERR INVALID REQUEST", 400, env);
    }
    if (!env.ENTITLEMENTS) {
        return text("ERR SHOP STORAGE IS NOT CONFIGURED", 503, env);
    }

    const claimHash = await sha256Hex(player + ":" + key);
    const storageKey = "ent:" + player + ":" + sessionId;
    let record = await env.ENTITLEMENTS.get(storageKey, {type: "json"});
    if (!record) {
        return text("ERR PURCHASE NOT FOUND", 404, env);
    }
    if (!record.claimHash || !safeEqual(record.claimHash, claimHash)) {
        return text("ERR NOT YOUR PURCHASE", 403, env);
    }

    // The webhook normally sets paid. If it has not arrived yet, ask Razorpay directly; a forged
    // request still cannot make an unpaid session paid.
    if (!record.paid) {
        const link = await razorpay(env, "payment_links/" + encodeURIComponent(sessionId), null, "GET");
        if (!paymentLinkIsPaid(link, record)) return text("ERR PAYMENT NOT CONFIRMED", 402, env);
        record.paid = true;
        await env.ENTITLEMENTS.put(storageKey, JSON.stringify(record));
    }

    if (!record.delivered) {
        record.delivered = true;
        record.deliveredAt = new Date().toISOString();
        await env.ENTITLEMENTS.put(storageKey, JSON.stringify(record));
    }
    return text("OK " + record.sku, 200, env);
}

async function sessionStatus(request, env) {
    const id = new URL(request.url).searchParams.get("session_id") || "";
    if (!isSessionId(id)) return json({paid:false}, 400, env);
    const link = await razorpay(env, "payment_links/" + encodeURIComponent(id), null, "GET");
    return json({paid: link.status === "paid" && link.amount_paid === link.amount, status: link.status}, 200, env);
}

async function razorpayWebhook(request, env) {
    if (!env.RAZORPAY_WEBHOOK_SECRET) return text("ERR WEBHOOK NOT CONFIGURED", 503, env);
    const payload = await request.text();
    const signature = request.headers.get("x-razorpay-signature") || "";
    const expected = await hmacHex(env.RAZORPAY_WEBHOOK_SECRET, payload);
    if (!safeEqual(signature, expected)) return text("ERR BAD SIGNATURE", 400, env);
    const event = JSON.parse(payload);
    if (event.event !== "payment_link.paid") return text("OK", 200, env);
    const link = event.payload?.payment_link?.entity;
    const player = link?.notes?.player;
    if (!isPlayer(player) || !isSessionId(link?.id || "")) return text("ERR BAD PAYMENT", 400, env);
    const key = "ent:" + player + ":" + link.id;
    const record = await env.ENTITLEMENTS.get(key, {type:"json"});
    if (!record) return text("ERR PURCHASE NOT FOUND", 503, env);
    if (!paymentLinkIsPaid(link, record)) return text("ERR PAYMENT MISMATCH", 400, env);
    if (!record.paid) {
        record.paid = true;
        await env.ENTITLEMENTS.put(key, JSON.stringify(record));
    }
    return text("OK", 200, env);
}
function paymentLinkIsPaid(link, record) {
    const item = catalogItem(record.sku);
    return !!item && link.status === "paid" && link.amount === item.amount &&
        link.amount_paid === item.amount && link.currency === "USD" &&
        link.notes?.player === record.player && link.notes?.sku === record.sku &&
        safeEqual(link.notes?.claim_hash, record.claimHash);
}

/* ---------- download counter ----------
   The page is static, so the Worker keeps the total. The browser sends one random id
   per device; only its SHA-256 hash is stored, so the KV record cannot be turned back
   into anything that identifies a visitor. A device that has already been recorded is
   never counted again, which makes the total "downloads, once per device". */
const DOWNLOAD_TOTAL_KEY = "downloads:total";
const DOWNLOAD_DEVICE_PREFIX = "downloads:device:";

function downloadStore(env) {
    // A separate namespace is tidier, but falling back to ENTITLEMENTS means the
    // counter works without any extra setup. Keys are prefixed, so they cannot clash.
    return env.DOWNLOADS || env.ENTITLEMENTS || null;
}

async function downloadTotal(env) {
    const store = downloadStore(env);
    if (!store) return json({count: 0, error: "DOWNLOAD STORAGE NOT CONFIGURED"}, 503, env);
    return json({count: await readDownloadTotal(store)}, 200, env);
}

async function recordDownload(request, env) {
    const store = downloadStore(env);
    if (!store) return json({count: 0, error: "DOWNLOAD STORAGE NOT CONFIGURED"}, 503, env);

    let body;
    try {
        body = await request.json();
    } catch (ignored) {
        return json({count: await readDownloadTotal(store), error: "BAD PAYLOAD"}, 400, env);
    }

    const device = String((body && body.device) || "").trim();
    const build = String((body && body.build) || "").slice(0, 64);

    if (!isDeviceId(device)) {
        return json({count: await readDownloadTotal(store), error: "INVALID DEVICE"}, 400, env);
    }

    const deviceKey = DOWNLOAD_DEVICE_PREFIX + await sha256Hex("download-device:" + device);
    const seen = await store.get(deviceKey);
    if (seen) {
        return json({count: await readDownloadTotal(store), counted: false}, 200, env);
    }

    await store.put(deviceKey, JSON.stringify({
        firstSeen: new Date().toISOString(),
        build: build || null
    }));

    const count = await readDownloadTotal(store) + 1;
    await store.put(DOWNLOAD_TOTAL_KEY, String(count));
    return json({count, counted: true}, 200, env);
}

async function readDownloadTotal(store) {
    const raw = await store.get(DOWNLOAD_TOTAL_KEY);
    const total = Number(raw);
    return Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
}

function isDeviceId(value) {
    return typeof value === "string" && /^[A-Za-z0-9-]{16,64}$/.test(value);
}

async function razorpay(env, path, body, method) {
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw new Error("Razorpay not configured");
    const options = {method: method || "POST", headers: {
        Authorization: "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET)
    }};
    if (body) { options.headers["Content-Type"] = "application/json"; options.body = JSON.stringify(body); }
    const response = await fetch("https://api.razorpay.com/v1/" + path, options);
    if (!response.ok) throw new Error("Razorpay API error " + response.status);
    return response.json();
}

async function sha256Hex(value) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return hex(new Uint8Array(digest));
}

async function hmacHex(secret, value) {
    const key = await crypto.subtle.importKey(
        "raw", new TextEncoder().encode(secret),
        {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
    return hex(new Uint8Array(signature));
}

function hex(bytes) {
    let out = "";
    for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
    return out;
}

function safeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

function isPlayer(value) {
    return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value);
}

function isClaimKey(value) {
    return typeof value === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(value);
}

function isSessionId(value) {
    return typeof value === "string" && /^[A-Za-z0-9_-]{10,200}$/.test(value);
}

function clampPort(value) {
    const port = Number(value);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
}

function siteUrl(env) {
    const configured = env.SITE_URL || "https://programmer7-dev.github.io/CraftedResistance";
    return configured.replace(/\/+$/, "");
}

function corsHeaders(env) {
    let allowed = siteUrl(env);
    try {
        allowed = new URL(allowed).origin;
    } catch (ignored) {
        // keep the raw value if SITE_URL is somehow not a full URL
    }
    return {
        "Access-Control-Allow-Origin": allowed,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        "Vary": "Origin"
    };
}

function text(body, status, env, extra) {
    return new Response(body, {
        status,
        headers: Object.assign({
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
        }, corsHeaders(env), extra || {})
    });
}

function json(body, status, env) {
    return new Response(JSON.stringify(body), {
        status,
        headers: Object.assign({
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
        }, corsHeaders(env))
    });
}
