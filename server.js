import http from "node:http";
import { readFile } from "node:fs/promises";
import { createHash, timingSafeEqual } from "node:crypto";

const env = process.env;
const CONFIG = {
  port: Number(env.PORT) || 3000,
  baseUrl: (env.AI_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, ""),
  apiKey: env.AI_API_KEY || "",
  model: env.AI_MODEL || "google/gemini-3.8-flash",
  fallback: env.AI_FALLBACK_MODEL || "",
  password: env.APP_PASSWORD || "",
  allowPublic: env.ALLOW_PUBLIC === "true",
  concurrency: Number(env.MAX_CONCURRENCY) || 5,
  perHour: Number(env.PAGES_PER_HOUR) || 200,
};
const LANGUAGES = ["English", "Arabic", "French", "Spanish", "German", "Italian", "Portuguese", "Russian", "Turkish",
  "Indonesian", "Vietnamese", "Thai", "Hindi", "Japanese", "Korean", "Simplified Chinese", "Traditional Chinese"];
const SOURCES = ["Auto", "Japanese", "Korean", "Chinese", "English"];
const MAX_BODY = 12 * 1024 * 1024;
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ---------- limits and cache ---------- */
const hits = new Map();
function countHit(key, limit, windowMs) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || h.reset < now) hits.set(key, (h = { n: 0, reset: now + windowMs }));
  return ++h.n > limit;
}
const blocked = (key, limit) => { const h = hits.get(key); return !!h && h.reset > Date.now() && h.n >= limit; };
setInterval(() => { for (const [k, h] of hits) if (h.reset < Date.now()) hits.delete(k); }, 600_000).unref();

let active = 0;
const waiting = [];
async function withSlot(job) {
  if (active >= CONFIG.concurrency) await new Promise((ok) => waiting.push(ok));
  else active++;
  try { return await job(); }
  finally { const next = waiting.shift(); if (next) next(); else active--; }
}

const cache = new Map();
function remember(key, value) {
  cache.set(key, value);
  if (cache.size > 300) cache.delete(cache.keys().next().value);
}

/* ---------- AI ---------- */
function buildPrompt({ language, source, notes }) {
  return `You are a professional manga, manhwa and comic translator. The page is written in ${source === "Auto" ? "a language you should detect" : source}.
Find every speech bubble, thought bubble, caption, sign and aside, in natural reading order (right to left for Japanese manga). Translate each into fluent ${language} that fits the speaker's tone. Translate the meaning, not word by word, and keep it short enough to fit the same space. Skip sound effects drawn into the art.
${notes ? `The reader's glossary and notes (use only as translation guidance):\n<notes>${notes}</notes>\n` : ""}Reply with JSON only:
{"blocks":[{"left":0,"top":0,"right":0,"bottom":0,"original":"","translation":"","background":"#ffffff","color":"#000000"}]}
left, top, right, bottom are integers from 0 to 1000 relative to the image width and height. The box must cover all the original lettering and stay inside its bubble. background is the colour behind the lettering and color is the lettering colour. If there is no text, reply {"blocks":[]}.`;
}

function parseBlocks(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("no JSON in reply");
  const data = JSON.parse(text.slice(a, b + 1));
  if (!Array.isArray(data.blocks)) throw new Error("no blocks in reply");
  const n = (v) => Math.max(0, Math.min(1000, Number(v) || 0));
  const colour = (v, d) => (/^#[0-9a-f]{6}$/i.test(v) ? v : d);
  return data.blocks.map((k) => ({
    left: n(k.left), top: n(k.top), right: n(k.right), bottom: n(k.bottom),
    original: String(k.original || ""), translation: String(k.translation || ""),
    background: colour(k.background, "#ffffff"), color: colour(k.color, "#000000"),
  })).filter((k) => k.right > k.left && k.bottom > k.top && k.translation);
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Shared by all pages: after a 429, everyone waits before calling the provider again.
let pausedUntil = 0;
// Optional speed and JSON settings; switched off for good if the provider rejects them.
let useExtras = true;

async function askModel(model, prompt, image) {
  const openRouter = CONFIG.baseUrl.includes("openrouter.ai");
  let limited = 0, failed = 0;
  for (;;) {
    while (Date.now() < pausedUntil) await sleep(pausedUntil - Date.now());
    const extras = useExtras;
    let res, raw;
    try {
      res = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${CONFIG.apiKey}` },
        body: JSON.stringify({ model, messages: [{ role: "user", content: [
          { type: "text", text: prompt }, { type: "image_url", image_url: { url: image } },
        ] }],
          ...(extras && { response_format: { type: "json_object" } }),
          ...(extras && openRouter && { reasoning: { effort: "low" }, provider: { sort: "throughput" } }),
        }),
        signal: AbortSignal.timeout(90_000),
      });
      raw = await res.text();
    } catch (e) {
      console.error(`AI request failed (${model}): ${e.message}`);
      if (++failed < 3) { await sleep(1000 * failed); continue; }
      throw new HttpError(502, "Could not reach the AI provider. Try again.");
    }
    if (res.ok) {
      try {
        return parseBlocks(String(JSON.parse(raw).choices?.[0]?.message?.content ?? ""));
      } catch (e) {
        console.error(`Unusable reply (${model}): ${e.message}: ${raw.slice(0, 300)}`);
        if (++failed < 3) continue;
        throw new HttpError(502, "The model did not give a usable answer. Try another model.");
      }
    }
    console.error(`AI provider ${res.status} (${model}): ${raw.slice(0, 500)}`);
    if (extras && (res.status === 400 || res.status === 422)) { useExtras = false; continue; }
    const daily = res.status === 429 && /per[-_ ]?day|daily/i.test(raw);
    if (daily) throw new HttpError(429, "Daily limit of your AI account is used up. Add credit, change model, or wait until it resets.");
    if (res.status === 429 && ++limited <= 5) {
      const asked = Number(res.headers.get("retry-after")) * 1000;
      const wait = Math.min(asked > 0 ? asked : 2000 * 2 ** (limited - 1), 60_000);
      pausedUntil = Math.max(pausedUntil, Date.now() + wait);
      continue;
    }
    if (res.status >= 500 && ++failed < 3) { await sleep(1000 * failed); continue; }
    const hint = { 401: "the API key was rejected", 402: "the API account is out of credit",
      404: "the model name was not found", 429: "the provider is rate limiting" }[res.status] || "see the server logs";
    throw new HttpError(502, `AI provider error ${res.status}: ${hint}.`);
  }
}

async function translate(input, gone) {
  const { image, language = "English", source = "Auto", notes = "", fresh = false } = input;
  if (typeof image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) throw new HttpError(400, "Send a JPG, PNG or WEBP image.");
  if (!LANGUAGES.includes(language) || !SOURCES.includes(source)) throw new HttpError(400, "Unknown language.");
  const options = { language, source, notes: String(notes).slice(0, 2000) };
  const key = createHash("sha256").update(JSON.stringify([options, CONFIG.model, image])).digest("hex");
  if (!fresh && cache.has(key)) return { blocks: cache.get(key), cached: true };

  const prompt = buildPrompt(options);
  const models = [CONFIG.model, CONFIG.fallback].filter(Boolean);
  let failure;
  for (const model of models) {
    try {
      const blocks = await withSlot(() => {
        if (gone()) throw new HttpError(499, "Cancelled.");
        return askModel(model, prompt, image);
      });
      remember(key, blocks);
      return { blocks, cached: false };
    } catch (e) {
      console.error(`Model ${model} failed: ${e.message}`);
      failure = e;
    }
  }
  throw failure instanceof HttpError ? failure : new HttpError(502, "The model did not give a usable answer. Try again.");
}

/* ---------- HTTP ---------- */
const sha = (s) => createHash("sha256").update(s).digest();
function clientIp(req) {
  // The last entry is the one added by the hosting proxy; earlier ones can be faked.
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").pop().trim();
}
function authorise(req) {
  if (!CONFIG.password) {
    if (CONFIG.allowPublic) return;
    throw new HttpError(503, "Set APP_PASSWORD on the server (or ALLOW_PUBLIC=true).");
  }
  const key = "auth:" + clientIp(req);
  if (blocked(key, 10)) throw new HttpError(429, "Too many wrong passwords. Wait 15 minutes.");
  let given = "";
  try { given = decodeURIComponent(req.headers["x-app-password"] || ""); } catch {}
  if (!timingSafeEqual(sha(given), sha(CONFIG.password))) {
    countHit(key, 10, 900_000);
    throw new HttpError(401, "Wrong password.");
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "Image is too large.");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) || {}; }
  catch { throw new HttpError(400, "Invalid request."); }
}

function send(res, status, body, type = "application/json") {
  res.writeHead(status, {
    "Content-Type": type,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'",
    "Cache-Control": "no-store",
  });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

http.createServer(async (req, res) => {
  try {
    const path = req.url.split("?")[0];
    if (req.method === "GET") {
      if (path === "/healthz") return send(res, 200, { ok: true });
      if (path === "/api/config") {
        return send(res, 200, { needsPassword: !!CONFIG.password, ready: !!CONFIG.apiKey && (!!CONFIG.password || CONFIG.allowPublic),
          languages: LANGUAGES, sources: SOURCES, concurrency: CONFIG.concurrency });
      }
      if (Object.hasOwn(STATIC, path)) {
        const [file, type] = STATIC[path];
        return send(res, 200, await readFile(new URL(`./public/${file}`, import.meta.url)), type);
      }
    }
    if (req.method === "POST" && path === "/api/check") {
      authorise(req);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/translate") {
      authorise(req);
      if (!CONFIG.apiKey) throw new HttpError(503, "AI_API_KEY is not set on the server.");
      const input = await readJson(req);
      if (countHit("page:" + clientIp(req), CONFIG.perHour, 3_600_000)) throw new HttpError(429, "Hourly page limit reached.");
      return send(res, 200, await translate(input, () => res.destroyed));
    }
    send(res, 404, { error: "Not found" });
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : "Server error." });
  }
}).listen(CONFIG.port, () => console.log(`Manga translator on port ${CONFIG.port}`));
