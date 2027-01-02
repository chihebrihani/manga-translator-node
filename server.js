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
  batch: Math.max(1, Number(env.PAGES_PER_REQUEST) || 5),
};
// True when AI_BASE_URL is your own FastAPI server (directly or through a tunnel).
const LOCAL_API = (() => {
  // Set AI_PROVIDER=fastapi for a custom Colab tunnel hostname.
  if (["fastapi", "local"].includes((env.AI_PROVIDER || "").toLowerCase())) {
    return true;
  }
  try {
    const host = new URL(CONFIG.baseUrl).hostname.toLowerCase();
    return host === "localhost"
      || host === "127.0.0.1"
      || host.endsWith(".trycloudflare.com")
      || host.endsWith(".ngrok-free.app")
      || host.endsWith(".ngrok.io")
      || host.endsWith(".loca.lt");
  } catch {
    return false;
  }
})();
if (LOCAL_API) CONFIG.concurrency = 1; // FastAPI handles one page at a time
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

function readJsonReply(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("no JSON in reply");
  return JSON.parse(text.slice(a, b + 1));
}

function cleanBlocks(blocks) {
  if (!Array.isArray(blocks)) throw new Error("no blocks in reply");
  const n = (v) => Math.max(0, Math.min(1000, Number(v) || 0));
  const colour = (v, d) => (/^#[0-9a-f]{6}$/i.test(v) ? v : d);
  return blocks.map((k) => ({
    left: n(k.left), top: n(k.top), right: n(k.right), bottom: n(k.bottom),
    original: String(k.original || ""), translation: String(k.translation || ""),
    background: colour(k.background, "#ffffff"), color: colour(k.color, "#000000"),
  })).filter((k) => k.right > k.left && k.bottom > k.top && k.translation);
}

// Returns one entry per image; null where the model skipped a page.
function readPages(text, count) {
  const data = readJsonReply(text);
  if (count === 1) return [cleanBlocks(data.blocks ?? data.pages?.[0]?.blocks)];
  if (!Array.isArray(data.pages)) throw new Error("no page list in reply");
  const out = Array(count).fill(null);
  for (const p of data.pages) {
    const i = Number(p.page) - 1;
    if (i >= 0 && i < count && Array.isArray(p.blocks)) out[i] = cleanBlocks(p.blocks);
  }
  if (out.every((b) => b === null)) throw new Error("no usable pages in reply");
  return out;
}

/* ---------- local FastAPI server ---------- */
function dataUrlToBlob(dataUrl) {
  const match = /^data:(image\/(jpeg|png|webp));base64,(.+)$/s.exec(dataUrl);
  if (!match) throw new HttpError(400, "Send a JPG, PNG or WEBP image.");
  const [, mime, ext, data] = match;
  return {
    blob: new Blob([Buffer.from(data, "base64")], { type: mime }),
    filename: `page.${ext === "jpeg" ? "jpg" : ext}`,
  };
}

// FastAPI gives pixel boxes [left, top, right, bottom]; the UI needs 0-1000 values.
function fromFastApi(data) {
  // main_t4.py returns pixel-coordinate text_box values and image dimensions.
  const list = data?.blocks;
  if (!Array.isArray(list)) {
    throw new HttpError(
      502,
      `FastAPI reply has no block list. Keys: ${Object.keys(data || {}).join(", ")}`
    );
  }

  const width = Number(data.width);
  const height = Number(data.height);

  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) {
    throw new HttpError(502, "FastAPI must return valid image width and height.");
  }

  return list.map((block, index) => {
    const box = block?.text_box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) {
      throw new HttpError(502, `FastAPI returned an invalid text_box for block ${index + 1}.`);
    }

    const [left, top, right, bottom] = box;
    return {
      left: Math.round((left / width) * 1000),
      top: Math.round((top / height) * 1000),
      right: Math.round((right / width) * 1000),
      bottom: Math.round((bottom / height) * 1000),
      original: String(block.original || ""),
      translation: String(block.translation || ""),
      background: "#ffffff",
      color: "#000000",
    };
  });
}

async function callLocalMangaApi(imageDataUrl, { language, source, notes }) {
  const { blob, filename } = dataUrlToBlob(imageDataUrl);
  const form = new FormData();

  // main_t4.py accepts one multipart field named "file".
  // Its glossary is a query parameter: Japanese=English,Japanese=English.
  form.append("file", blob, filename);

  const url = new URL(`${CONFIG.baseUrl}/translate-manga`);
  const glossary = String(notes || "")
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.includes("="))
    .join(",");
  if (glossary) url.searchParams.set("glossary", glossary);

  let res, raw;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "x-api-key": CONFIG.apiKey }, // fetch sets the multipart Content-Type itself
      body: form,
      signal: AbortSignal.timeout(300_000),
    });
    raw = await res.text();
  } catch (e) {
    console.error(`FastAPI request failed: ${e.message} ${e.cause?.message || ""}`);
    throw new HttpError(502, e.name === "TimeoutError"
      ? "FastAPI took longer than 300 seconds. Check the Colab runtime and model inference."
      : "Could not reach FastAPI. Check that the Colab server and tunnel are running and AI_BASE_URL is current.");
  }
  if (!res.ok) {
    console.error(`FastAPI ${res.status}: ${raw.slice(0, 500)}`);
    throw new HttpError(502, `FastAPI error ${res.status}: ${raw.slice(0, 300)}`);
  }
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new HttpError(502, `FastAPI sent non-JSON (${res.status}): ${raw.slice(0, 300)}`); }
  return fromFastApi(data);
}

/* ---------- batching: several pages share one AI request ---------- */
const groups = new Map();

function enqueue(options, image, gone) {
  return new Promise((resolve, reject) => {
    const key = JSON.stringify(options);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { options, items: [] }));
    group.items.push({ image, gone, resolve, reject });
    clearTimeout(group.timer);
    if (group.items.length >= CONFIG.batch) flush(key);
    else group.timer = setTimeout(flush, CONFIG.batch > 1 ? 4000 : 0, key);
  });
}

async function flush(key) {
  const group = groups.get(key);
  groups.delete(key);
  clearTimeout(group.timer);
  let items = group.items;
  try {
    const pages = await withSlot(async () => {
      items = items.filter((it) => {
        if (it.gone()) it.reject(new HttpError(499, "Cancelled."));
        return !it.gone();
      });
      if (!items.length) return [];
      const count = items.length;
      let prompt = buildPrompt(group.options);
      if (count > 1) {
        prompt += `\nYou are given ${count} separate pages, in order. Treat each one separately, with coordinates relative to that image. Instead of the shape above, reply with {"pages":[{"page":1,"blocks":[...]}]} with one entry for every page, numbered 1 to ${count}.`;
      }
      const images = items.map((it) => it.image);
      let failure;
      for (const model of [CONFIG.model, CONFIG.fallback].filter(Boolean)) {
        try { return await askModel(model, prompt, images, (text) => readPages(text, count)); }
        catch (e) { console.error(`Model ${model} failed: ${e.message}`); failure = e; }
      }
      throw failure;
    });
    items.forEach((it, i) => (pages[i] ? it.resolve(pages[i])
      : it.reject(new HttpError(502, "The model skipped this page. Press Translate all again."))));
  } catch (e) {
    items.forEach((it) => it.reject(e));
  }
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Shared by all pages: after a 429, everyone waits before calling the provider again.
let pausedUntil = 0;
// Optional speed and JSON settings; switched off for good if the provider rejects them.
let useExtras = true;

async function askModel(model, prompt, images, read) {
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
          { type: "text", text: prompt }, ...images.map((url) => ({ type: "image_url", image_url: { url } })),
        ] }],
          ...(extras && { response_format: { type: "json_object" } }),
          ...(extras && openRouter && { reasoning: { effort: "low" }, provider: { sort: "throughput" } }),
        }),
        signal: AbortSignal.timeout(60_000 + 30_000 * images.length),
      });
      raw = await res.text();
    } catch (e) {
      console.error(`AI request failed (${model}): ${e.message}`);
      if (++failed < 3) { await sleep(1000 * failed); continue; }
      throw new HttpError(502, "Could not reach the AI provider. Try again.");
    }
    if (res.ok) {
      try {
        return read(String(JSON.parse(raw).choices?.[0]?.message?.content ?? ""));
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
  // Your FastAPI code only does Japanese to English. Remove this line if yours does more.
  if (LOCAL_API && (language !== "English" || !["Auto", "Japanese"].includes(source))) {
    throw new HttpError(400, "The local API only translates Japanese to English.");
  }
  const options = { language, source, notes: String(notes).slice(0, 2000) };
  const key = createHash("sha256").update(JSON.stringify([options, LOCAL_API ? CONFIG.baseUrl : CONFIG.model, image])).digest("hex");
  if (!fresh && cache.has(key)) return { blocks: cache.get(key), cached: true };

  const blocks = LOCAL_API
    ? cleanBlocks(await withSlot(() => {
        if (gone()) throw new HttpError(499, "Cancelled.");
        return callLocalMangaApi(image, options);
      }))
    : await enqueue(options, image, gone);
  remember(key, blocks);
  return { blocks, cached: false };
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
          languages: LANGUAGES, sources: SOURCES, concurrency: LOCAL_API ? 1 : Math.max(CONFIG.concurrency, CONFIG.batch) });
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
