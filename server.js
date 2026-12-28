// Wally Index Bridge — standalone webhook service for the Pebble Index 01 ring.
//
// The Pebble phone app POSTs each ring recording here; the transcript goes
// to Wally (Anthropic Messages API, same model + system prompt as the Wally
// glasses bridge) and the reply comes back as JSON.
//
// Endpoints:
//   GET  /               -> { "ok": true, "service": "wally-index-bridge", ... }
//   POST /index-webhook  -> { "reply": "...", "transcript": "..." }
//
// Config (environment variables):
//   PORT                  listen port                        (default 8787)
//   INDEX_WEBHOOK_SECRET  signing secret shared with the Pebble app. When set,
//                         requests must carry a valid X-Index-Signature.
//   WALLY_LLM_API_KEY     Anthropic API key for live replies
//   WALLY_LLM_MODEL       model id                           (default claude-haiku-4-5)
//   WALLY_LLM_STUB=1      LOCAL TESTS ONLY: canned reply, no model call
//
// Run:  node server.js        (Node 18+, no dependencies)

const http = require("http");

const PORT = process.env.PORT || 8787;
const LLM_KEY = process.env.WALLY_LLM_API_KEY || "";
const LLM_MODEL = process.env.WALLY_LLM_MODEL || "claude-haiku-4-5";

const STARTED = Date.now();
const MAX_ANSWER_CHARS = 480; // keep replies short, same limit as the glasses bridge

function clamp(text) {
  text = String(text || "").replace(/\s+/g, " ").trim();
  if (text.length <= MAX_ANSWER_CHARS) return text;
  const cut = text.slice(0, MAX_ANSWER_CHARS);
  const lastStop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return (lastStop > 120 ? cut.slice(0, lastStop + 1) : cut.trim()) + "";
}


/* ---------------- LLM (Anthropic Messages API) ---------------- */

async function askLLM(userText) {
  // Test-only stub (never set in production): lets local tests exercise the
  // reply path without an Anthropic key or network call.
  if (process.env.WALLY_LLM_STUB === "1") {
    return clamp("[stub reply] You asked: " + String(userText).slice(0, 200));
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": LLM_KEY,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        max_tokens: 220,
        system:
          "You are Wally, Kyle Baker's personal assistant, answering on his Ray-Ban Display glasses. " +
          "Answer in plain text only — no markdown, no lists, no emoji. Keep it under 60 words; the lens " +
          "shows about 5 short lines per page. Be direct and concise. IMPORTANT: from this bridge you have " +
          "no access to Kyle's email, calendar, sports feeds, or product watches. If the question needs that " +
          "private live data, say plainly that you can't see it from the bridge yet — never invent scores, " +
          "emails, prices, events, or stock status.",
        messages: [{ role: "user", content: userText }]
      })
    });
    if (!r.ok) throw new Error("llm " + r.status);
    const j = await r.json();
    const text = (j.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(" ");
    if (!text.trim()) throw new Error("llm empty");
    return clamp(text);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- Pebble Index 01 ring webhook ----------------
   The Pebble phone app POSTs each ring recording to POST /index-webhook.
   Protocol (v1): https://developer.repebble.com/index-01/webhooks/
     - multipart/form-data with fields: transcription, audio (m4a), recordedAt,
       client ("ring"), test ("true" on test events), latitude/longitude.
     - optional signing: X-Index-Signature = hex HMAC-SHA256(secret,
       "v1\n" + X-Index-Timestamp + "\n" + X-Index-Delivery + "\n" +
       X-Index-Trigger + "\n" + (test ? "1" : "0") + "\n" + rawBody).
   A JSON body ({ transcript | text | input | transcription }) is also
   accepted for manual testing. The transcript runs through askLLM() above (copied
   from the Wally glasses bridge: same model + Wally system prompt).
   Config: INDEX_WEBHOOK_SECRET — when set, a valid signature is required. */

const crypto = require("crypto");

const INDEX_SECRET = (process.env.INDEX_WEBHOOK_SECRET || "").trim(); // app trims the secret too
const INDEX_MAX_BODY = 10 * 1024 * 1024; // ~10 min of 16 kHz AAC is well under this
const INDEX_MAX_SKEW_S = 300;
const INDEX_DEDUPE_MS = 10 * 60 * 1000;
const indexSeen = new Map(); // deliveryId -> { at, code, body }

const TRANSCRIPT_KEYS = ["transcription", "transcript", "text", "input"];
const AUDIO_KEYS = ["audio", "audio_base64", "audioBase64", "audio_url", "audioUrl", "recording", "file"];

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error("too large"), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function pickTranscript(obj, depth) {
  if (!obj || typeof obj !== "object") return "";
  for (const k of TRANSCRIPT_KEYS) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (v && typeof v === "object" && typeof v.text === "string" && v.text.trim()) return v.text.trim();
  }
  if (depth > 0) {
    for (const v of Object.values(obj)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const t = pickTranscript(v, depth - 1);
        if (t) return t;
      }
    }
  }
  return "";
}

function hasAudio(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (AUDIO_KEYS.some((k) => obj[k] != null && obj[k] !== "")) return true;
  return Object.values(obj).some((v) => v && typeof v === "object" && !Array.isArray(v) &&
    AUDIO_KEYS.some((k) => v[k] != null && v[k] !== ""));
}

// Key names only — never values (transcripts, audio, or anything secret-looking).
function describeKeys(obj) {
  return Object.keys(obj || {}).map((k) => {
    const v = obj[k];
    return v && typeof v === "object" && !Array.isArray(v) && !(typeof Blob !== "undefined" && v instanceof Blob)
      ? `${k}{${Object.keys(v).join(",")}}` : k;
  }).join(", ");
}

// Returns null when OK, else { code, error }.
function verifyIndexSignature(req, raw) {
  const sig = String(req.headers["x-index-signature"] || "").trim().toLowerCase();
  if (!INDEX_SECRET) {
    console.warn("index-webhook: INDEX_WEBHOOK_SECRET not set — accepting request UNVERIFIED (dev mode)" +
      (sig ? "; a signature was sent but cannot be checked" : ""));
    return null;
  }
  if (!sig) return { code: 401, error: "missing signature" };
  const version = String(req.headers["x-index-webhook-version"] || "");
  if (version !== "1") return { code: 401, error: "unsupported or missing webhook version" };
  const tsText = String(req.headers["x-index-timestamp"] || "");
  if (!/^\d+$/.test(tsText)) return { code: 401, error: "invalid timestamp" };
  let ts = Number(tsText);
  if (ts > 1e11) ts = Math.floor(ts / 1000); // tolerate milliseconds
  if (Math.abs(Date.now() / 1000 - ts) > INDEX_MAX_SKEW_S) return { code: 401, error: "expired timestamp" };
  const delivery = String(req.headers["x-index-delivery"] || "");
  const trigger = String(req.headers["x-index-trigger"] || "");
  const isTest = String(req.headers["x-index-test"] || "") === "true";
  const prefix = `v${version}\n${tsText}\n${delivery}\n${trigger}\n${isTest ? "1" : "0"}\n`;
  const expected = crypto.createHmac("sha256", INDEX_SECRET)
    .update(Buffer.from(prefix, "utf8")).update(raw).digest();
  const given = /^[0-9a-f]{64}$/.test(sig) ? Buffer.from(sig, "hex") : null;
  if (!given || !crypto.timingSafeEqual(given, expected)) return { code: 401, error: "invalid signature" };
  return null;
}

async function parseIndexBody(req, raw) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  if (ct.startsWith("multipart/form-data") || ct.startsWith("application/x-www-form-urlencoded")) {
    const form = await new Response(raw, { headers: { "content-type": req.headers["content-type"] } }).formData();
    const obj = {};
    for (const [k, v] of form.entries()) obj[k] = v;
    return { kind: "form", obj };
  }
  if (ct.startsWith("audio/") || ct.startsWith("application/octet-stream")) {
    return { kind: "raw-audio", obj: { audio: raw.length ? "(binary)" : "" } };
  }
  return { kind: "json", obj: JSON.parse(raw.length ? raw.toString("utf8") : "{}") };
}

async function handleIndexWebhook(req, res) {
  let raw;
  try {
    raw = await readRawBody(req, INDEX_MAX_BODY);
  } catch (e) {
    return sendJson(res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? "payload too large" : "bad request" });
  }

  const bad = verifyIndexSignature(req, raw);
  if (bad) {
    console.warn("index-webhook: rejected —", bad.error);
    return sendJson(res, bad.code, { error: bad.error });
  }

  // The app retries failed deliveries; answer a repeat with the cached result.
  const delivery = String(req.headers["x-index-delivery"] || "");
  const now = Date.now();
  for (const [id, v] of indexSeen) if (now - v.at > INDEX_DEDUPE_MS) indexSeen.delete(id);
  if (delivery && indexSeen.has(delivery)) {
    const hit = indexSeen.get(delivery);
    return sendJson(res, hit.code, Object.assign({}, hit.body, { duplicate: true }));
  }
  const reply = (code, body) => {
    if (delivery) indexSeen.set(delivery, { at: Date.now(), code, body });
    return sendJson(res, code, body);
  };

  let parsed;
  try {
    parsed = await parseIndexBody(req, raw);
  } catch (e) {
    return sendJson(res, 400, { error: "could not parse body (expected multipart/form-data or JSON)" });
  }
  const obj = parsed.obj && typeof parsed.obj === "object" ? parsed.obj : {};
  const trigger = String(req.headers["x-index-trigger"] || "");
  const isTest = String(req.headers["x-index-test"] || "") === "true" || obj.test === "true" || obj.test === true;
  const transcript = pickTranscript(obj, 2).slice(0, 2000);
  console.log(`index-webhook: ${parsed.kind} body, keys [${describeKeys(obj)}], trigger=${trigger || "-"}, ` +
    `test=${isTest}, transcriptChars=${transcript.length}, audio=${hasAudio(obj)}`);

  if (!transcript) {
    if (hasAudio(obj) || parsed.kind === "raw-audio") {
      return reply(200, { reply: "Got audio but no transcript.", received: "audio-only" });
    }
    return reply(400, { error: "no transcript or audio in payload" });
  }

  if (isTest) {
    return reply(200, { reply: "Wally bridge received the Index test event.", transcript, test: true });
  }
  if (!LLM_KEY) {
    return reply(200, { reply: "Wally's language model isn't configured on the bridge yet, so no answer this time.", transcript });
  }
  try {
    return reply(200, { reply: await askLLM(transcript), transcript });
  } catch (e) {
    console.error("index-webhook: LLM call failed:", e && e.message);
    // 200 on purpose: a 5xx makes the app retry the same recording up to 10 times.
    return sendJson(res, 200, { reply: "Wally couldn't reach the language model just now. Try again in a moment.", transcript, error: "llm_unavailable" });
  }
}

/* ---------------- HTTP server ---------------- */

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/") {
    return sendJson(res, 200, {
      ok: true,
      service: "wally-index-bridge",
      endpoint: "POST /index-webhook",
      llm: Boolean(LLM_KEY) || process.env.WALLY_LLM_STUB === "1",
      signing: Boolean(INDEX_SECRET),
      uptimeSec: Math.round((Date.now() - STARTED) / 1000)
    });
  }

  if (req.method === "POST" && url.pathname === "/index-webhook") {
    return handleIndexWebhook(req, res).catch((e) => {
      console.error("index-webhook: unexpected error:", e && e.message);
      if (!res.headersSent) sendJson(res, 500, { error: "bridge error" });
    });
  }

  return sendJson(res, 404, { error: "not found" });
});

server.listen(PORT, () => console.log(`Wally index bridge listening on :${PORT} — LLM ${LLM_KEY ? "configured" : "not configured"}, ` +
  `signing ${INDEX_SECRET ? "required" : "OFF (dev mode)"}${process.env.WALLY_LLM_STUB === "1" ? ", STUB replies (test only)" : ""}`));
