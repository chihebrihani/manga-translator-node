const MAX = 30, MAX_BYTES = 8 * 1024 * 1024;
const $ = (id) => document.getElementById(id);
let pages = [], abort = null, current = null, needsPassword = false, parallel = 5;

const session = {
  get() { try { return sessionStorage.getItem("pw") || ""; } catch { return this.value || ""; } },
  set(v) { this.value = v; try { sessionStorage.setItem("pw", v); } catch {} },
};
const headers = () => ({ "Content-Type": "application/json", "X-App-Password": encodeURIComponent(session.get()) });

/* ---------- setup and login ---------- */
async function start() {
  const config = await (await fetch("/api/config")).json();
  config.languages.forEach((l) => $("language").add(new Option(l)));
  config.sources.forEach((l) => $("source").add(new Option(l === "Auto" ? "Auto detect" : l, l)));
  needsPassword = config.needsPassword;
  parallel = config.concurrency;
  if (!config.ready) { $("warning").hidden = false; $("warning").textContent = "Server not set up: add AI_API_KEY and APP_PASSWORD in your host's environment settings."; }
  $("lock").hidden = !needsPassword;
  if (needsPassword && !session.get()) $("login").showModal();
}
$("loginForm").onsubmit = async (e) => {
  e.preventDefault();
  session.set($("password").value);
  const res = await fetch("/api/check", { method: "POST", headers: headers() });
  if (res.ok) { $("password").value = ""; $("loginError").textContent = ""; $("login").close(); }
  else { $("loginError").textContent = (await res.json()).error; session.set(""); }
};
$("login").oncancel = (e) => e.preventDefault();
$("lock").onclick = () => { session.set(""); $("login").showModal(); };

/* ---------- adding pages ---------- */
$("drop").onclick = () => $("file").click();
$("drop").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("file").click(); } };
$("file").onclick = (e) => e.stopPropagation();
$("file").onchange = () => { addFiles($("file").files); $("file").value = ""; };
for (const type of ["dragover", "dragleave", "drop"]) {
  $("drop").addEventListener(type, (e) => {
    e.preventDefault();
    $("drop").classList.toggle("over", type === "dragover");
    if (type === "drop") addFiles(e.dataTransfer.files);
  });
}
document.addEventListener("paste", (e) => addFiles(e.clipboardData.files));

let adding = Promise.resolve();
function addFiles(files) {
  const list = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!list.length) return;
  adding = adding.then(async () => {
    const skipped = [];
    for (const f of list) {
      if (pages.length >= MAX) { skipped.push(`${f.name} (30 page limit)`); continue; }
      if (!/^image\/(jpeg|png|webp)$/.test(f.type) || f.size > MAX_BYTES) { skipped.push(`${f.name} (type or size)`); continue; }
      try { addPage(f.name, await createImageBitmap(f)); }
      catch { skipped.push(`${f.name} (unreadable)`); }
    }
    $("message").textContent = skipped.length ? "Skipped: " + skipped.join(", ") : "";
    refresh();
  });
}

function addPage(name, img) {
  const el = document.createElement("button");
  el.className = "card";
  el.innerHTML = "<canvas></canvas><span></span><span></span>";
  const p = { name, img, el, blocks: null, status: "Ready", busy: false, language: "" };
  el.children[1].textContent = name;
  el.onclick = () => open(p);
  pages.push(p);
  $("pages").append(el);
  update(p);
}

function update(p, status) {
  if (status !== undefined) p.status = status;
  paint(p.el.querySelector("canvas"), p);
  p.el.classList.toggle("done", !!p.blocks);
  p.el.children[2].textContent = p.status;
  if (p === current) showPage();
}

function refresh() {
  $("count").textContent = `${pages.length} / ${MAX} pages`;
  $("go").disabled = !!abort || !pages.some((p) => !p.blocks);
  $("stop").disabled = !abort;
  $("clear").disabled = !!abort || !pages.length;
  $("zip").disabled = !!abort || !pages.some((p) => p.blocks);
  $("redo").disabled = $("remove").disabled = !!abort;
}

/* ---------- translating ---------- */
function toDataURL(img) {
  // Long edge 1600px, but keep tall webtoon strips at least 900px wide so text stays readable.
  const s = Math.min(1, Math.max(1600 / Math.max(img.width, img.height), 900 / img.width));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
  const x = c.getContext("2d");
  x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

// Retries while the server is restarting or waking up (network error, or a non-JSON 502/503/504).
async function post(body, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch("/api/translate", { method: "POST", headers: headers(), signal, body });
      const data = await res.json().catch(() => null);
      if (data) return { res, data };
      if (attempt >= 4 || ![502, 503, 504].includes(res.status)) return { res, data: { error: `Server error ${res.status}` } };
    } catch (e) {
      if (signal.aborted || attempt >= 4) throw e;
    }
    await new Promise((ok) => setTimeout(ok, 5000 * attempt));
  }
}

async function run(list, fresh = false) {
  if (abort || !list.length) return;
  abort = new AbortController();
  const { signal } = abort;
  const options = { language: $("language").value, source: $("source").value, notes: $("notes").value, fresh };
  const queue = [...list];
  let done = 0;
  $("message").textContent = "";
  $("progress").hidden = false; $("progress").value = 0; $("progress").max = list.length;
  queue.forEach((p) => update(p, "Waiting…"));
  refresh();

  async function worker() {
    while (queue.length && !signal.aborted) {
      const p = queue.shift();
      update(p, "Translating…");
      try {
        const { res, data } = await post(JSON.stringify({ ...options, image: toDataURL(p.img) }), signal);
        if (res.status === 401) { session.set(""); abort.abort(); $("login").showModal(); }
        if (!res.ok) throw new Error(data.error);
        p.blocks = data.blocks; p.language = options.language;
        update(p, p.blocks.length ? `Done · ${p.blocks.length} text${p.blocks.length === 1 ? "" : "s"}` : "No text found");
      } catch (e) {
        update(p, e.name === "AbortError" ? "Stopped" : e.message);
        if (e.name !== "AbortError") $("message").textContent = e.message;
      }
      $("progress").value = ++done;
    }
  }
  await Promise.all(Array.from({ length: parallel }, worker));
  queue.forEach((p) => update(p, "Stopped"));
  abort = null;
  $("progress").hidden = true;
  refresh();
}
$("go").onclick = () => run(pages.filter((p) => !p.blocks));
$("stop").onclick = () => abort?.abort();
$("clear").onclick = () => { pages = []; $("pages").textContent = ""; $("message").textContent = ""; refresh(); };

/* ---------- lettering ---------- */
function wrap(ctx, text, width) {
  const lines = [];
  for (const para of text.split("\n")) {
    const noSpaces = /[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/.test(para);
    let line = "";
    for (const word of noSpaces ? [...para] : para.split(/\s+/)) {
      const next = line ? line + (noSpaces ? "" : " ") + word : word;
      if (line && ctx.measureText(next).width > width) { lines.push(line); line = word; }
      else line = next;
    }
    lines.push(line);
  }
  return lines;
}

function paint(canvas, p, original = false) {
  const { img } = p;
  canvas.width = img.width; canvas.height = img.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  if (original || !p.blocks) return;
  for (const b of p.blocks) {
    const x = (b.left / 1000) * img.width, y = (b.top / 1000) * img.height;
    const w = ((b.right - b.left) / 1000) * img.width, h = ((b.bottom - b.top) / 1000) * img.height;
    ctx.fillStyle = b.background;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, w, h, Math.min(w, h) * 0.25); else ctx.rect(x, y, w, h);
    ctx.fill();
    ctx.fillStyle = b.color;
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.direction = p.language === "Arabic" ? "rtl" : "ltr";
    let size = Math.max(8, Math.floor(Math.min(h, img.width / 25))), lines;
    for (;; size--) {
      ctx.font = `600 ${size}px "Comic Neue","Comic Sans MS",system-ui,sans-serif`;
      lines = wrap(ctx, b.translation, w * 0.92);
      if (size <= 8 || (lines.length * size * 1.15 <= h * 0.95 && lines.every((l) => ctx.measureText(l).width <= w * 0.95))) break;
    }
    lines.forEach((l, i) => ctx.fillText(l, x + w / 2, y + h / 2 + (i - (lines.length - 1) / 2) * size * 1.15));
  }
}

/* ---------- viewer ---------- */
function open(p) {
  current = p;
  $("slider").value = 0;
  showPage();
  if (!$("viewer").open) $("viewer").showModal();
}
function clip() { $("before").style.clipPath = `inset(0 ${100 - $("slider").value}% 0 0)`; }
function showPage() {
  const p = current;
  $("title").textContent = `${pages.indexOf(p) + 1} / ${pages.length} · ${p.name}`;
  paint($("after"), p);
  paint($("before"), p, true);
  clip();
  $("info").textContent = p.status;
  $("save").disabled = !p.blocks;
  $("edits").textContent = "";
  for (const b of p.blocks || []) {
    const t = document.createElement("textarea");
    t.value = b.translation; t.title = b.original; t.rows = 2; t.dir = "auto";
    t.oninput = () => { b.translation = t.value; paint($("after"), p); paint(p.el.querySelector("canvas"), p); };
    $("edits").append(t);
  }
}
const step = (d) => open(pages[(pages.indexOf(current) + d + pages.length) % pages.length]);
$("slider").oninput = clip;
$("prev").onclick = () => step(-1);
$("next").onclick = () => step(1);
$("close").onclick = () => $("viewer").close();
$("viewer").onclose = () => (current = null);
$("redo").onclick = () => run([current], true);
$("remove").onclick = () => {
  pages = pages.filter((p) => p !== current);
  current.el.remove();
  $("viewer").close();
  refresh();
};

/* ---------- downloads ---------- */
const render = (p) => new Promise((ok) => { const c = document.createElement("canvas"); paint(c, p); c.toBlob(ok, "image/png"); });
const outName = (p) => `${String(pages.indexOf(p) + 1).padStart(2, "0")}-${p.name.replace(/\.\w+$/, "")}.png`;
function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const crcTable = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function crc32(d) { let c = 0xffffffff; for (const v of d) c = crcTable[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  const rec = (fields) => { const out = []; for (const [v, n] of fields) for (let i = 0; i < n; i++) out.push((v >>> (8 * i)) & 255); return new Uint8Array(out); };
  for (const f of files) {
    const name = new TextEncoder().encode(f.name), crc = crc32(f.data), len = f.data.length;
    const common = [[20, 2], [0x800, 2], [0, 2], [0, 2], [0x21, 2], [crc, 4], [len, 4], [len, 4], [name.length, 2], [0, 2]];
    parts.push(rec([[0x04034b50, 4], ...common]), name, f.data);
    central.push(rec([[0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]]), name);
    offset += 30 + name.length + len;
  }
  const size = central.reduce((s, a) => s + a.length, 0);
  return new Blob([...parts, ...central, rec([[0x06054b50, 4], [0, 4], [files.length, 2], [files.length, 2], [size, 4], [offset, 4], [0, 2]])], { type: "application/zip" });
}
$("save").onclick = async () => download(await render(current), outName(current));
$("zip").onclick = async () => {
  const files = [];
  for (const p of pages.filter((p) => p.blocks)) files.push({ name: outName(p), data: new Uint8Array(await (await render(p)).arrayBuffer()) });
  download(zip(files), "translated-pages.zip");
};

start().catch(() => ($("message").textContent = "Cannot reach the server."));
