// 红岸观测网 · 界面控制器。
// 路由：#/（网络首页）、#/process（0号出片，单屏单路径：idle → ready → running → done / error）、
//       #/campaigns、#/data、#/stations（平台页面，见 ui/network.js）。
// 出片在本机完成；只有用户在结果页点「贡献到红岸网络」才上传。
// 内核在 worker.js / core.js（另一个 agent 维护）；这里只依赖 docs/PROTOCOL.md 里的消息约定，并对缺字段宽容。
import { T } from "./ui/strings.js";
import { REPO_URL, ISSUES_URL, VERSION, SAMPLE } from "./ui/config.js";
import { filesFromDrop, scan } from "./ui/files.js";
import { Viewer } from "./ui/viewer.js";
import { toCanvas } from "./ui/preview.js";
import { renderNetwork, openContribute } from "./ui/network.js";

const $ = (s, r = document) => r.querySelector(s);
const main = $("#main");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const corners = `<i class="c tl"></i><i class="c tr"></i><i class="c bl"></i><i class="c br"></i>`;

// 高级选项：与内核 opts 对应。默认值就是推荐值。新增开关只需在这里加一行 + strings.options 里加文案。
// 只把用户改过的项发给内核，其余用内核自己的默认值（以 docs/PROTOCOL.md 为准）。
const OPTIONS = [
  { key: "gradient", def: true },
  { key: "color", def: true },
  { key: "denoise", def: 1, choices: [0, 0.5, 1, 1.6] },
  { key: "saturation", def: 1.15, choices: [1, 1.15, 1.35] },
  { key: "reject", def: true },
  { key: "crop", def: true },
];

const S = {
  phase: "idle",
  files: null,        // 原始 File[]
  scan: null,         // { groups, meta, total, ignored }
  synthetic: false,
  opts: Object.fromEntries(OPTIONS.map((o) => [o.key, o.def])),
  worker: null,
  run: null,
  result: null,
  viewer: null,
};

// ---------- 通用 ----------

function setPhase(p, statusText) {
  S.phase = p;
  document.body.dataset.state = p;
  $("#status").textContent = statusText ?? (typeof T.status[p] === "string" ? T.status[p] : "");
}
let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.classList.add("on");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("on"), 3200);
}
function show(html) {
  main.innerHTML = `<section class="view">${html}</section>`;
  if (window.scrollY > 0) window.scrollTo({ top: 0 });
}
const fmtInt = (n) => Number(n || 0).toLocaleString("zh-CN");

// ---------- 主题 ----------

function effectiveTheme() {
  const set = document.documentElement.dataset.theme;
  if (set) return set;
  return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}
function syncThemeButtons() {
  const t = effectiveTheme();
  document.querySelectorAll("[data-theme-set]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeSet === t)));
}
document.querySelectorAll("[data-theme-set]").forEach((b) => b.addEventListener("click", () => {
  document.documentElement.dataset.theme = b.dataset.themeSet;
  try { localStorage.setItem("theme", b.dataset.themeSet); } catch {}
  syncThemeButtons();
}));
matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", syncThemeButtons);
syncThemeButtons();

// ---------- 静态文案 / 弹层 ----------

document.querySelectorAll("[data-t]").forEach((el) => { const v = T[el.dataset.t]; if (typeof v === "string") el.textContent = v; });
$("#repoLink").href = REPO_URL;
$("#ver").textContent = `v${VERSION} · MIT`;
$("#howBtn").textContent = T.how_link;
$("#howTitle").textContent = T.how_title;
$("#howClose").textContent = T.how_close;
$("#howList").innerHTML = T.how_steps.map(([a, b]) => `<li><div><b>${esc(a)}</b><span>${esc(b)}</span></div></li>`).join("");
$("#howBtn").addEventListener("click", () => $("#howDlg").showModal?.());
$("#howClose").addEventListener("click", () => $("#howDlg").close());

// ---------- 文件输入（全页拖放 + 拖入区 + 两种选择器） ----------

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
document.addEventListener("dragenter", (e) => {
  if (!hasFiles(e) || S.phase === "running" || document.querySelector("dialog[open]")) return;
  dragDepth++; document.body.classList.add("dragging");
  const t = $(".drop-title"); if (t) t.textContent = T.drop_title_hover;
});
document.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) endDrag();
});
document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener("drop", (e) => {
  e.preventDefault();
  if (e._handled) return;
  handleDrop(e);
});
function endDrag() {
  dragDepth = 0; document.body.classList.remove("dragging");
  const t = $(".drop-title"); if (t) t.textContent = T.drop_title;
}
async function handleDrop(e) {
  e._handled = true;
  endDrag();
  if (S.phase === "running") { toast(T.run_kicker + "…"); return; }
  const dt = e.dataTransfer;
  if (!dt) return;
  const files = await filesFromDrop(dt);
  if (currentRoute() !== "process") history.replaceState(null, "", "#/process");
  ingest(files, false);
}
$("#pickDir").addEventListener("change", (e) => { ingest([...e.target.files], false); e.target.value = ""; });
$("#pickFiles").addEventListener("change", (e) => { ingest([...e.target.files], false); e.target.value = ""; });
// Safari 旧版/部分移动端不支持选文件夹：退回到选多个文件
const supportsDir = "webkitdirectory" in document.createElement("input") && !/iPhone|iPad|Android/i.test(navigator.userAgent);
function pickFolder() { (supportsDir ? $("#pickDir") : $("#pickFiles")).click(); }

async function ingest(files, synthetic) {
  if (!files?.length) return;
  S.files = files; S.synthetic = synthetic;
  setPhase("scanning");
  renderScanning(0, files.length);
  let res;
  try {
    res = await scan(files, (i, n) => renderScanning(i, n));
  } catch (err) {
    return renderError("unreadable", err?.message);
  }
  S.scan = res;
  const L = res.groups.lights.length;
  if (!res.total) return renderError("no_files", `${files.length} files, 0 FITS`);
  if (!L) return renderError("no_lights");
  if (L < 2) return renderError("one_light");
  renderReady();
}

// ---------- 01 空状态 ----------

function renderIdle() {
  setPhase("idle");
  stopViewer();
  show(`
    <div class="hero">
      <div class="hero-text">
        <p class="kicker"><b>01</b> 拖入 → 出片 → 拿图</p>
        <h1 class="h-xl"><span>${esc(T.hero_title_1)}</span><span><em>${esc(T.hero_title_2)}</em></span></h1>
        <p class="lead">${esc(T.hero_sub)}</p>
        <div class="drop frame" data-testid="drop" id="drop" role="region" aria-label="${esc(T.drop_title)}">
          ${corners}
          <svg class="drop-icon" viewBox="0 0 56 56" aria-hidden="true"><path d="M28 6v30M16 24l12 12 12-12" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="square"/><path d="M6 38v12h44V38" fill="none" stroke="currentColor" stroke-width="4"/></svg>
          <div class="drop-body">
            <div class="drop-title">${esc(T.drop_title)}</div>
            <div class="drop-hint">${esc(T.drop_hint)}</div>
            <div class="mobile-note">${esc(T.drop_hint_mobile)}</div>
          </div>
          <div class="drop-side">
            <button class="btn primary" type="button" id="pickBtn">${esc(T.drop_pick_folder)} <span class="arrow">→</span></button>
            <button class="link" type="button" id="pickFilesBtn">${esc(T.drop_pick_files)}</button>
          </div>
        </div>
        <div class="drop-alt">
          <button class="link" type="button" id="synthBtn">${esc(T.drop_try_sample)}</button>
          <a class="link" href="${esc(SAMPLE.dataUrl)}" rel="noopener" title="${esc(T.drop_get_data_title)}">${esc(T.drop_get_data)}</a>
        </div>
      </div>
      <figure class="sample">
        <div class="frame">${corners}<div class="viewport" id="sampleView" role="img" aria-label="${esc(T.sample_try_hint)}"></div></div>
        <figcaption><span class="credit">${esc(T.sample_credit)}</span><a class="link" href="credits.html">${esc(T.sample_credit_more)} →</a></figcaption>
      </figure>
    </div>
    <div class="facts">${T.facts.map(([n, l]) => `<div><b>${esc(n)}</b><span>${esc(l)}</span></div>`).join("")}</div>
    </div>`);

  const drop = $("#drop");
  drop.addEventListener("click", (e) => {
    if (e.target.closest("#pickFilesBtn")) { $("#pickFiles").click(); return; }
    pickFolder();
  });
  // 直接挂在拖入区上：测试会对它 dispatch 合成 drop 事件（不一定冒泡）
  drop.addEventListener("dragover", (e) => e.preventDefault());
  drop.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); handleDrop(e); });
  $("#synthBtn").addEventListener("click", runSynthetic);
  mountSample();
}

function mountSample() {
  const el = $("#sampleView");
  if (!el) return;
  const after = new Image(); after.width = SAMPLE.w; after.height = SAMPLE.h; after.alt = ""; after.decoding = "async";
  const before = new Image(); before.width = SAMPLE.w; before.height = SAMPLE.h; before.alt = ""; before.decoding = "async";
  after.src = SAMPLE.after; before.src = SAMPLE.before;
  after.draggable = before.draggable = false;
  const v = new Viewer(el, { zoom: false, labels: [T.sample_before, T.sample_after] });
  v.set(after, before);
  el.dataset.follow = "1";
  S.sampleViewer = v;
  // 开场扫一下分割线，告诉用户"这能拖"
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const t0 = performance.now();
    let touched = false;
    el.addEventListener("pointermove", () => { touched = true; }, { once: true });
    el.addEventListener("pointerdown", () => { touched = true; }, { once: true });
    const step = (t) => {
      if (touched || !el.isConnected) return;
      const k = Math.min(1, (t - t0 - 600) / 2200);
      if (k >= 0) { v.splitFrac = 0.5 + 0.28 * Math.sin(k * Math.PI * 2) * (1 - k * 0.3); v.apply(); }
      if (k < 1) requestAnimationFrame(step); else { v.splitFrac = 0.5; v.apply(); }
    };
    requestAnimationFrame(step);
  }
}

function renderScanning(i, n) {
  const drop = $("#drop");
  const pct = n ? Math.round((100 * i) / n) : 0;
  const html = `<div class="drop-scan" style="grid-column:1/-1"><div><div class="drop-title">${esc(S.synthetic ? T.sample_making : T.scan_title)}</div>
    <div class="drop-hint mono">${esc(T.scan_detail(i, n))}</div></div><div class="bar"><i style="width:${pct}%"></i></div></div>`;
  if (drop) { drop.innerHTML = corners + html; return; }
  show(`<div class="drop frame" data-testid="drop" id="drop">${corners}${html}</div>`);
}

async function runSynthetic() {
  S.synthetic = true;
  setPhase("scanning");
  renderScanning(0, 1);
  const { makeSampleFiles } = await import("./ui/synth.js");
  const files = await makeSampleFiles((i, n) => renderScanning(i, n));
  ingest(files, true);
}

// ---------- 02 确认 ----------

function renderReady() {
  setPhase("ready");
  stopViewer();
  const { groups, meta, total, ignored } = S.scan;
  const kinds = [["light", "lights"], ["dark", "darks"], ["flat", "flats"], ["bias", "biases"]];
  const tiles = kinds.map(([k, g]) => {
    const n = groups[g].length, K = T.kinds[k];
    return `<div class="tile ${n ? "" : "zero"} ${k === "light" ? "main" : ""}" tabindex="0" data-kind="${k}">
      <span class="n">${n}</span><span class="k">${esc(K.label)}</span><span class="u">${esc(n ? K.use : T.kind_missing)}</span>
      <span class="term" role="tooltip">${esc(K.term)}</span></div>`;
  }).join("");
  const exp = meta.exposure.light;
  const opts = OPTIONS.map((o) => {
    const L = T.options[o.key];
    if (o.choices) {
      return `<div class="opt opt-sel"><div><b>${esc(L.label)}</b><span>${esc(L.hint)}</span></div>
        <div class="seg-sw" role="radiogroup" aria-label="${esc(L.label)}">${o.choices.map((c, i) =>
          `<button type="button" role="radio" aria-checked="${S.opts[o.key] === c}" data-opt="${o.key}" data-val="${c}">${esc(L.choices[i])}</button>`).join("")}</div></div>`;
    }
    return `<label class="opt"><input type="checkbox" data-opt="${o.key}" ${S.opts[o.key] ? "checked" : ""}><div><b>${esc(L.label)}</b><span>${esc(L.hint)}</span></div></label>`;
  }).join("");
  show(`
    <p class="kicker"><b>02</b> ${esc(T.ready_kicker)}</p>
    <div class="ready-head">
      <div>
        <h1 class="h-lg">${esc(meta.object || T.kinds.light.label + " " + groups.lights.length + " 张")}</h1>
        <div class="meta mono">${esc(T.ready_files(total))}${meta.camera ? " · " + esc(meta.camera) : ""} · ${(meta.bytes / 1048576).toFixed(0)} MB</div>
      </div>
      <button class="btn quiet" type="button" id="changeBtn">↺ ${esc(T.ready_change)}</button>
    </div>
    <div class="tiles">${tiles}</div>
    <div class="ready-note">
      ${exp ? `<span>${esc(T.ready_exposure("")).trim()} <b class="num">${esc(T.dur(exp))}</b></span>` : ""}
      ${ignored ? `<span>${esc(T.ready_ignored(ignored))}</span>` : ""}
      ${S.synthetic ? `<span>${esc(T.ready_sample_note)}</span>` : ""}
    </div>
    <button class="btn primary go" type="button" data-testid="start" id="startBtn">${esc(T.start)} <span class="arrow">→</span></button>
    <p class="go-hint">${esc(T.start_hint)}</p>
    <details class="fold"><summary>${esc(T.advanced)} <span class="sub">${esc(T.advanced_note)}</span></summary><div class="fold-body">${opts}</div></details>`);
  $("#changeBtn").addEventListener("click", renderIdle);
  $("#startBtn").addEventListener("click", start);
  main.querySelectorAll("input[data-opt]").forEach((c) => c.addEventListener("change", () => { S.opts[c.dataset.opt] = c.checked; }));
  main.querySelectorAll("button[data-opt]").forEach((b) => b.addEventListener("click", () => {
    S.opts[b.dataset.opt] = +b.dataset.val;
    b.parentElement.querySelectorAll("button").forEach((x) => x.setAttribute("aria-checked", String(x === b)));
  }));
  $("#startBtn").focus({ preventScroll: true });
}

// ---------- 03 处理中 ----------

// 内核进度区间（kernel/pipeline.js 1.0）：读信息 0–0.01，校准帧 –0.12，逐张检查 –0.40，对齐+叠加 –0.84，后期 –1
const STAGE_RANGES = { masters: [0, 0.12], inspect: [0.12, 0.405], stack: [0.405, 0.845], finish: [0.845, 1], reveal: [1, 1] };
const STAGE_ALIASES = { scan: "masters", calibrate: "masters", master: "masters", masters: "masters", load: "masters",
  qc: "inspect", inspect: "inspect", analyze: "inspect", detect: "inspect", measure: "inspect",
  register: "stack", align: "stack", stack: "stack", integrate: "stack", crop: "stack",
  post: "finish", finish: "finish", background: "finish", gradient: "finish", color: "finish", denoise: "finish", stretch: "finish",
  final: "reveal", done: "reveal" };
// 内核细分步骤 → 人话（显示在阶段描述里）
const SUBSTEPS = [
  [/读取文件信息/, "先看看每张照片的基本信息"],
  [/合成.*遮光|合成暗场|暗场/, "把遮光照片合成一张，用来扣掉热噪点"],
  [/合成.*白光|合成平场|平场/, "把白光照片合成一张，用来修正四角发暗和灰尘"],
  [/合成.*零秒|偏置/, "把零秒照片合成一张，用来扣掉电路底噪"],
  [/对齐/, "按星星的位置把每张照片对齐"],
  [/叠加/, "把对齐的照片叠在一起，顺手去掉飞机和卫星的划痕"],
  [/背景/, "去掉光污染造成的灰雾和明暗不均"],
  [/色彩|颜色/, "按星星的颜色校准整张图的色彩"],
  [/降噪/, "压低残留的噪点，保留星云细节"],
  [/拉伸/, "把暗弱的星云提亮，生成最终的成片"],
];
const PREVIEW_TAGS = { stack: "叠加完成", background: "去掉光污染后", color: "调色后", denoise: "降噪后", final: "成片" };

function guessStage(frac, msg = "") {
  if (/读取文件信息|合成|校准帧|master/i.test(msg)) return "masters";
  if (/检查|找星|质检/.test(msg)) return "inspect";
  if (/对齐|叠加/.test(msg)) return "stack";
  if (/背景|调色|拉伸|色彩|降噪/.test(msg)) return "finish";
  for (const [k, [a, b]] of Object.entries(STAGE_RANGES)) if (frac >= a && frac < b) return k;
  return "finish";
}

function renderRun() {
  setPhase("running", T.status.running(0));
  const segs = T.stages.map((s, i) => `<div class="seg" data-stage="${s.id}"><div class="fill"><i></i></div><div class="lbl"><span class="num">0${i + 1}</span><span>${esc(s.label)}</span></div></div>`).join("");
  show(`
    <p class="kicker"><b>03</b> ${esc(T.run_kicker)}${S.scan.meta.object ? " · " + esc(S.scan.meta.object) : ""}</p>
    <div class="track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="track">${segs}</div>
    <div class="run-main">
      <div><h1 class="h-lg run-stage" id="runStage">${esc(T.stages[0].label)}</h1><p class="run-desc" id="runDesc">${esc(T.stages[0].desc)}</p></div>
      <div class="pct" id="pct">0<small>%</small></div>
    </div>
    <div class="run-meta">
      <div><b id="runFrame">—</b><span>${esc(T.kinds.light.label)}</span></div>
      <div><b id="runElapsed">0:00</b><span>已用时间</span></div>
      <div><b id="runEta">—</b><span>预计剩余</span></div>
    </div>
    <div class="run-actions"><button class="btn quiet" type="button" data-testid="cancel" id="cancelBtn">✕ ${esc(T.cancel)}</button><span class="go-hint">${esc(T.run_keep_open)}</span></div>
    <div class="scope frame" id="scope">${corners}<canvas class="stars-anim" id="starsAnim" aria-hidden="true"></canvas><span class="scope-tag" id="scopeTag">${esc(T.preview_label)}</span></div>
    <details class="fold"><summary>${esc(T.run_log)} <span class="sub">${esc(T.run_log_sub)}</span></summary><div class="fold-body" style="padding-left:0"><div class="ticker" id="ticker" aria-live="off"></div></div></details>`);
  $("#cancelBtn").addEventListener("click", cancel);
  $("#scopeTag").hidden = true;
  startStarsAnim();
}

// 没有阶段预览时，在"观测窗"里放一个轻量的星点闪烁动画（程序生成）
let starsRaf = 0;
function startStarsAnim() {
  const cv = $("#starsAnim");
  if (!cv) return;
  const r = cv.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.width = r.width * dpr; cv.height = r.height * dpr;
  const ctx = cv.getContext("2d");
  const N = 140, stars = Array.from({ length: N }, () => ({ x: Math.random(), y: Math.random(), m: Math.random() ** 3, p: Math.random() * 6.28 }));
  const draw = (t) => {
    if (!cv.isConnected) return;
    ctx.clearRect(0, 0, cv.width, cv.height);
    const f = S.run ? Math.min(1, S.run.frac * 1.4 + 0.15) : 0.2; // 进度越高，星越清晰
    for (const s of stars) {
      const a = Math.min(1, (0.25 + 0.75 * s.m) * f + 0.08 * Math.sin(t / 600 + s.p));
      ctx.fillStyle = `rgba(242,240,235,${Math.max(0, a)})`;
      const sz = (0.6 + s.m * 2.4) * dpr;
      ctx.fillRect(s.x * cv.width, s.y * cv.height, sz, sz);
    }
    starsRaf = requestAnimationFrame(draw);
  };
  cancelAnimationFrame(starsRaf);
  starsRaf = requestAnimationFrame(draw);
}

function setPreview(p, tag) {
  const scope = $("#scope");
  if (!scope || !p) return;
  const w = p.w ?? p.width, h = p.h ?? p.height;
  if (!w || !h) return;
  const cv = toCanvas(p, w, h);
  if (!cv) return;
  scope.querySelectorAll("canvas:not(#starsAnim), img").forEach((n) => n.remove());
  $("#starsAnim")?.remove();
  scope.prepend(cv);
  $("#scopeTag").textContent = tag || T.preview_label;
  $("#scopeTag").hidden = false;
}

function tickerLine(msg) {
  const tk = $("#ticker");
  if (!tk) return;
  const d = document.createElement("div");
  d.textContent = msg;
  tk.append(d);
  while (tk.children.length > 400) tk.firstChild.remove();
  tk.scrollTop = tk.scrollHeight;
}

function updateRun() {
  const R = S.run;
  if (!R || S.phase !== "running") return;
  if (!$("#track")) { $("#status").textContent = `${T.status.running(Math.min(99, Math.floor(R.frac * 100)))} · 出片中`; return; } // 用户在看别的页面
  const st = R.stage;
  const idx = Math.max(0, T.stages.findIndex((s) => s.id === st));
  document.querySelectorAll(".seg").forEach((el, i) => {
    el.classList.toggle("done", i < idx);
    el.classList.toggle("now", i === idx);
    el.querySelector("i").style.width = i < idx ? "100%" : i === idx ? (R.stageFrac * 100).toFixed(1) + "%" : "0";
  });
  const S0 = T.stages[idx];
  const stEl = $("#runStage");
  if (stEl && stEl.textContent !== S0.label) stEl.textContent = S0.label;
  const desc = R.stageDesc || S0.desc, dEl = $("#runDesc");
  if (dEl && dEl.textContent !== desc) dEl.textContent = desc;
  const pct = Math.min(99, Math.floor(R.frac * 100));
  $("#pct").innerHTML = `${pct}<small>%</small>`;
  $("#track").setAttribute("aria-valuenow", pct);
  $("#status").textContent = `${T.status.running(pct)} · ${S0.label}`;
  $("#runFrame").textContent = R.frame && R.stage === "inspect" ? `${R.frame[0]} / ${R.frame[1]}` : String(S.scan.groups.lights.length);
  const el = (performance.now() - R.t0) / 1000;
  $("#runElapsed").textContent = T.clock(el);
  $("#runEta").textContent = R.eta != null ? T.clock(R.eta) : "…";
}

function start() {
  if (S.phase === "running") return;
  S.result = null;
  renderRun();
  const t0 = performance.now();
  S.run = { t0, frac: 0, stage: "masters", stageFrac: 0, frame: null, eta: null, logs: [], timer: setInterval(updateRun, 500) };
  let worker;
  try {
    worker = new Worker("worker.js", { type: "module" });
  } catch (err) {
    return fail("worker", err?.message);
  }
  S.worker = worker;
  worker.onmessage = (e) => onWorkerMessage(e.data || {});
  worker.onerror = (e) => { e.preventDefault?.(); fail(classifyError(e.message), e.message); };
  worker.onmessageerror = () => fail("unknown", "messageerror");
  try {
    worker.postMessage({ groups: S.scan.groups, opts: changedOpts() });
  } catch (err) {
    fail("unknown", err?.message);
  }
}

function changedOpts() {
  const o = {};
  for (const { key, def } of OPTIONS) if (S.opts[key] !== def) o[key] = S.opts[key];
  return o;
}

function onWorkerMessage(m) {
  const R = S.run;
  if (!R) return;
  if (m.type !== "stage" && m.type !== "done" && m.preview) setPreview(m.preview);
  switch (m.type) {
    case "log":
      R.logs.push(m.msg);
      tickerLine(m.msg);
      break;
    case "stage": {
      const name = m.name || m.stage || m.id;
      const id = STAGE_ALIASES[name] || name;
      if (T.stages.some((s) => s.id === id) && id !== "reveal") R.stage = id;
      if (m.preview) setPreview(m.preview, PREVIEW_TAGS[name] || m.label);
      updateRun();
      break;
    }
    case "progress": {
      const frac = Math.max(0, Math.min(1, +m.frac || 0));
      const el = (performance.now() - R.t0) / 1000;
      R.frac = Math.max(R.frac, frac);
      if (m.stage) R.stage = STAGE_ALIASES[m.stage] || R.stage;
      else R.stage = guessStage(frac, m.msg);
      const rg = STAGE_RANGES[R.stage] || [0, 1];
      R.stageFrac = typeof m.stageFrac === "number" ? m.stageFrac : rg[1] > rg[0] ? Math.max(0, Math.min(1, (frac - rg[0]) / (rg[1] - rg[0]))) : 1;
      const fm = /(\d+)\s*\/\s*(\d+)/.exec(m.msg || "");
      R.frame = fm ? [+fm[1], +fm[2]] : R.frame;
      const sub = SUBSTEPS.find(([re]) => re.test(m.msg || ""));
      if (sub) R.stageDesc = sub[1];
      else if (R.lastStage !== R.stage) R.stageDesc = null;
      R.lastStage = R.stage;
      if (R.frac > 0.04 && el > 3) {
        const raw = (el * (1 - R.frac)) / R.frac;
        R.eta = R.eta == null ? raw : R.eta * 0.8 + raw * 0.2;
      }
      updateRun();
      break;
    }
    case "error":
      fail(m.code || classifyError(m.msg), m.msg);
      break;
    case "done":
      finish(m);
      break;
  }
}

function stopWorker() {
  if (S.worker) { S.worker.terminate(); S.worker = null; }
  if (S.run) { clearInterval(S.run.timer); }
  cancelAnimationFrame(starsRaf);
}

function cancel() {
  stopWorker();
  S.run = null;
  renderReady();
  setPhase("ready", T.status.cancelled);
  toast(T.cancelled);
}

function classifyError(msg = "") {
  if (/没有找到亮场|no light/i.test(msg)) return "no_lights";
  if (/没有合格|all.*reject/i.test(msg)) return "all_rejected";
  if (/读不了|读取|截断|BITPIX|FITS 头|没有图像/.test(msg)) return "unreadable";
  if (/重叠|不同天区|对不上|无法对齐/.test(msg)) return "overlap";
  if (/memory|内存|allocation|Array buffer|RangeError|out of/i.test(msg)) return "memory";
  return "unknown";
}

// 内核自己给的中文提示（不是堆栈）可以直接给用户看
const looksHuman = (s) => /[\u4e00-\u9fa5]/.test(s) && !/\bat\s|\.js:\d|Error:/.test(s) && s.length < 160;

function fail(code, tech) {
  stopWorker();
  S.run = null;
  S.lastError = [code, tech];
  if (currentRoute() !== "process") { setPhase("error"); toast("出片没成功，点「出片」看原因"); return; }
  renderError(code, tech);
}

// ---------- 错误 ----------

function renderError(code, tech) {
  setPhase("error");
  stopViewer();
  const E = T.errors[code] || T.errors.unknown;
  const canRetry = !!S.scan && S.scan.groups.lights.length >= 2;
  const line = String(tech || "").split("\n")[0].slice(0, 300);
  show(`
    <p class="kicker"><b>!</b> ${esc(T.err_kicker)}</p>
    <div class="err" role="alert" data-testid="error" data-code="${esc(code)}">
      <span class="bang" aria-hidden="true">!</span>
      <h1 class="h-lg">${esc(E.title)}</h1>
      <p>${code === "unknown" && looksHuman(line) ? esc(line) + "<br>" : ""}${esc(E.next)}</p>
      <div class="acts">
        ${canRetry && !/^(no_files|no_lights|one_light)$/.test(code) ? `<button class="btn primary" type="button" id="retryBtn">${esc(T.err_retry)}</button>` : ""}
        <button class="btn ${canRetry && !/^(no_files|no_lights|one_light)$/.test(code) ? "quiet" : "primary"}" type="button" id="repickBtn">${esc(T.err_repick)}</button>
      </div>
      ${line ? `<details class="fold"><summary>${esc(T.err_tech)}</summary><div class="fold-body"><code>${esc(line)}</code></div></details>` : ""}
    </div>`);
  $("#retryBtn")?.addEventListener("click", start);
  $("#repickBtn").addEventListener("click", renderIdle);
  ($("#retryBtn") || $("#repickBtn")).focus({ preventScroll: true });
}

// ---------- 04 结果 ----------

function categorize(f) {
  const c = f.code || f.reason;
  if (c && T.reasons[c]) return c;
  const w = f.why || "";
  if (/云|星太少|星数/.test(w)) return "cloud";
  if (/胖|糊|失焦|抖|FWHM|拖/.test(w)) return "blur";
  if (/对齐|对不上|匹配/.test(w)) return "align";
  if (/读取|读不/.test(w)) return "read";
  if (/尺寸|颜色/.test(w)) return "size";
  return "other";
}

function summarize(m) {
  const frames = m.report?.frames || [];
  const total = frames.length || S.scan.groups.lights.length;
  const used = m.report?.used ?? frames.filter((f) => f.ok).length;
  const rej = frames.filter((f) => !f.ok);
  const counts = {};
  for (const f of rej) { const k = categorize(f); counts[k] = (counts[k] || 0) + 1; }
  const ratio = total ? used / total : 0;
  const verdict = ratio >= 0.9 ? T.verdict.great : ratio >= 0.7 ? T.verdict.good : ratio >= 0.4 ? T.verdict.fair : T.verdict.poor;
  let exp = 0;
  for (const f of frames) if (f.ok) exp += S.scan.meta.exptime[f.name] || 0;
  const reasons = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => T.reasons[k](n));
  return { total, used, rejected: rej.length, verdict, exp, reasons };
}

function finish(m) {
  const elapsed = (performance.now() - S.run.t0) / 1000;
  stopWorker();
  S.run = null;
  S.result = { ...m, elapsed };
  if (currentRoute() !== "process") { S.phase = "done"; document.body.dataset.state = "done"; $("#status").textContent = T.status.done(T.clock(elapsed)); toast("出片完成，点「出片」查看"); return; }
  renderDone(true);
}

function renderDone(reveal) {
  const m = S.result;
  setPhase("done", T.status.done(T.clock(m.elapsed)));
  const sm = summarize(m);
  const story = [
    `<span>${esc(T.done_used("\u0001", sm.total)).replace("\u0001", `<b class="num">${sm.used}</b>`)}</span>`,
    sm.exp ? `<span>${esc(T.done_exposure(T.dur(sm.exp)))}</span>` : "",
    sm.rejected ? `<br>${esc(T.done_rejected_lead(sm.rejected))}${esc(sm.reasons.join("，"))}。` : `<br>${esc(T.done_all_used)}`,
  ].join("");
  show(`
    <p class="kicker"><b>04</b> ${esc(T.done_kicker)}${m.object ? " · " + esc(m.object) : ""}</p>
    <div class="result-wrap frame" id="resultWrap">
      ${corners}
      <div class="viewport big ${reveal ? "reveal" : ""}" id="resultView" tabindex="0" aria-label="成片，可缩放查看。${esc(T.view_hint)}"></div>
      <div class="vtools" role="toolbar" aria-label="查看工具">
        <button type="button" id="vCompare" aria-pressed="false" title="${esc(T.view_compare_title)}" disabled>${esc(T.view_compare)}</button>
        <button type="button" id="vFit" title="${esc(T.view_fit_title)}">${esc(T.view_fit)}</button>
        <button type="button" id="v11" title="${esc(T.view_1to1_title)}">${esc(T.view_1to1)}</button>
        <button type="button" id="vFull" title="${esc(T.view_full_title)}">${esc(T.view_full)}</button>
      </div>
      <div class="vinfo"><span class="zoom" id="vZoom">100%</span><span class="hint" id="vHint">${esc(T.view_hint)}</span></div>
    </div>
    <div class="result-grid">
      <div class="sum ${reveal ? "reveal-in" : ""}">
        <h2 class="verdict">${esc(sm.verdict)}</h2>
        <p class="story">${story}</p>
      </div>
      <div class="more">
        <div class="statline">
          <div><b>${sm.used}<span style="color:var(--faint)">/${sm.total}</span></b><span>用上的照片</span></div>
          <div><b>${sm.exp ? `${Math.floor(sm.exp / 3600)}h${String(Math.round((sm.exp % 3600) / 60)).padStart(2, "0")}m` : "—"}</b><span>有效曝光</span></div>
          <div><b>${m.w}×${m.h}</b><span>成片像素</span></div>
          <div><b>${esc(T.clock(m.elapsed))}</b><span>处理用时</span></div>
        </div>
        <details class="fold" id="framesFold"><summary>${esc(T.details_frames)} <span class="sub">${sm.total} 张</span></summary><div class="fold-body" style="padding-left:0" id="framesBody"></div></details>
        <details class="fold"><summary>${esc(T.details_params)}</summary><div class="fold-body"><pre class="params" id="params"></pre></div></details>
      </div>
      <aside class="dl ${reveal ? "reveal-in" : ""}">
        <button class="btn primary" type="button" data-testid="download-png" id="dlPng"><span>↓ ${esc(T.download_png)}</span><small>${esc(T.download_png_sub)}</small></button>
        <div class="dl-list">
          <button class="dl-item" type="button" data-testid="download-jpg" id="dlJpg"><span>${esc(T.download_jpg)}<small>${esc(T.download_jpg_sub)}</small></span><span class="ic">↓</span></button>
          <button class="dl-item" type="button" data-testid="download-fits" id="dlFits"><span>${esc(T.download_fits)}<small>${esc(T.download_fits_sub)}</small></span><span class="ic">↓</span></button>
          <button class="dl-item" type="button" data-testid="download-report" id="dlReport"><span>${esc(T.download_report)}<small>${esc(T.download_report_sub)}</small></span><span class="ic">↓</span></button>
        </div>
        <button class="btn quiet contribute" type="button" data-testid="contribute" id="contribBtn"><span>⇪ 贡献到红岸网络</span><small>线性 FITS + 预览，原始帧不上传</small></button>
        <button class="btn quiet restart" type="button" data-testid="restart" id="restartBtn">↺ ${esc(T.restart)}</button>
      </aside>
    </div>`);

  // 结果画布：全分辨率
  const cv = document.createElement("canvas");
  cv.width = m.w; cv.height = m.h;
  cv.dataset.testid = "result";
  cv.setAttribute("data-testid", "result");
  cv.setAttribute("aria-hidden", "true");
  const rgba = m.rgba instanceof Uint8ClampedArray ? m.rgba : new Uint8ClampedArray(m.rgba.buffer ?? m.rgba, m.rgba.byteOffset ?? 0, m.w * m.h * 4);
  cv.getContext("2d").putImageData(new ImageData(rgba, m.w, m.h), 0, 0);
  S.resultCanvas = cv;

  const view = $("#resultView");
  view.style.setProperty("--ar", `${m.w} / ${m.h}`);
  const shutter = document.createElement("div");
  shutter.className = "shutter";
  view.after(shutter);
  if (reveal) { $("#resultWrap").classList.add("reveal"); setTimeout(() => { $("#resultWrap")?.classList.remove("reveal"); view.classList.remove("reveal"); }, 2600); }
  const zoomEl = $("#vZoom");
  const v = new Viewer(view, { zoom: true, labels: [T.view_before, T.view_after], onZoom: (z) => { zoomEl.textContent = T.view_zoom(z); } });
  v.set(cv);
  S.viewer = v;
  setTimeout(() => $("#vHint")?.classList.add("gone"), 5000);

  // 处理前对比图
  const cmpBtn = $("#vCompare");
  const enableCompare = (bcv) => {
    if (!bcv || !S.viewer || S.viewer !== v) return;
    v.setBefore(bcv); v.setCompare(false);
    cmpBtn.disabled = false;
  };
  if (m.previewRaw) enableCompare(toCanvas(m.previewRaw, m.w, m.h));
  cmpBtn.addEventListener("click", () => {
    const on = !v.compare; v.setCompare(on); cmpBtn.setAttribute("aria-pressed", String(on));
  });
  $("#vFit").addEventListener("click", () => v.fit());
  $("#v11").addEventListener("click", () => v.oneToOne());
  $("#vFull").addEventListener("click", toggleFull);

  $("#dlPng").addEventListener("click", () => saveCanvas("image/png", "png"));
  $("#dlJpg").addEventListener("click", () => saveCanvas("image/jpeg", "jpg", 0.95));
  $("#dlFits").addEventListener("click", () => {
    if (!m.fits) return toast("这次没有生成 FITS");
    download(new Blob([m.fits], { type: "application/fits" }), fileBase() + "_linear.fits");
  });
  $("#dlReport").addEventListener("click", () => download(new Blob([JSON.stringify(reportJSON(), null, 2)], { type: "application/json" }), fileBase() + "_report.json"));
  $("#contribBtn").addEventListener("click", () => openContribute({ fits: m.fits, canvas: S.resultCanvas, report: reportJSON(), object: m.object || S.scan?.meta.object, toast }));
  $("#restartBtn").addEventListener("click", () => { S.result = null; renderIdle(); });

  $("#framesFold").addEventListener("toggle", (e) => { if (e.target.open && !$("#framesBody").childElementCount) $("#framesBody").innerHTML = framesTable(m); }, { once: false });
  $("#params").textContent = paramsText(m);
}

function framesTable(m) {
  const frames = m.report?.frames || [];
  const short = (n) => {
    const base = n.replace(/\.(fits?|fts)$/i, "");
    return base.length > 28 ? `${base.slice(0, 10)}…${base.slice(-14)}` : base;
  };
  const rows = frames.map((f) => {
    const note = f.ok ? (f.name === m.refName ? T.tbl_ref : f.dx != null ? T.tbl_shift(f.dx, f.dy, f.rms) : "") : (f.why || "");
    return `<tr class="${f.ok ? "" : "bad"}"><td><span class="st ${f.ok ? "" : "bad"}">${f.ok ? T.tbl_used : T.tbl_rejected}</span></td>
      <td class="f" title="${esc(f.name)}">${esc(short(f.name))}</td><td class="n">${f.stars ?? "—"}</td><td class="n">${f.fwhm ?? "—"}</td><td class="note">${esc(note)}</td></tr>`;
  }).join("");
  return `<div class="tbl-wrap"><table class="frames"><thead><tr><th>${esc(T.tbl_status)}</th><th>${esc(T.tbl_file)}</th>
    <th><abbr title="${esc(T.tbl_stars_term)}">${esc(T.tbl_stars)}</abbr></th><th><abbr title="${esc(T.tbl_fwhm_term)}">${esc(T.tbl_fwhm)}</abbr></th><th>${esc(T.tbl_note)}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function paramsText(m) {
  const g = S.scan.groups;
  const lines = [
    `输入  亮场 ${g.lights.length} · 暗场 ${g.darks.length} · 平场 ${g.flats.length} · 偏置场 ${g.biases.length}`,
    `选项  ${Object.entries(S.opts).map(([k, v]) => `${k}=${v}`).join("  ")}`,
    m.refName ? `基准帧  ${m.refName}` : "",
    `输出  ${m.w}×${m.h}`,
  ];
  if (Array.isArray(m.history) && m.history.length) lines.push("", "处理记录", ...m.history.map((h) => "  " + (typeof h === "string" ? h : JSON.stringify(h))));
  if (m.timings && typeof m.timings === "object") lines.push("", "各步耗时", ...Object.entries(m.timings).map(([k, v]) => `  ${k}  ${typeof v === "number" ? (v > 100 ? (v / 1000).toFixed(1) + "s" : v.toFixed(1) + "s") : v}`));
  return lines.filter((l) => l !== "").join("\n").replace(/\n处理记录/, "\n\n处理记录").replace(/\n各步耗时/, "\n\n各步耗时");
}

function reportJSON() {
  const m = S.result, g = S.scan.groups;
  return {
    app: "0hao-app", version: VERSION, generated: new Date().toISOString(),
    input: { lights: g.lights.length, darks: g.darks.length, flats: g.flats.length, biases: g.biases.length, synthetic: S.synthetic || undefined },
    options: S.opts, object: m.object || S.scan.meta.object || "", refName: m.refName, size: { w: m.w, h: m.h },
    elapsedSec: +m.elapsed.toFixed(1), summary: summarize(m), report: m.report, history: m.history, timings: m.timings,
  };
}

const fileBase = () => {
  const o = (S.result?.object || S.scan?.meta.object || "stack").replace(/[^\w一-龥-]+/g, "_").replace(/^_|_$/g, "") || "stack";
  const d = new Date();
  return `${o}_${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
};
function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast(`已开始下载：${name}`);
}
function saveCanvas(type, ext, q) {
  const cv = S.resultCanvas;
  if (type === "image/jpeg") {
    // JPG 不支持透明：先铺黑底
    const t = document.createElement("canvas"); t.width = cv.width; t.height = cv.height;
    const c = t.getContext("2d"); c.fillStyle = "#000"; c.fillRect(0, 0, t.width, t.height); c.drawImage(cv, 0, 0);
    t.toBlob((b) => b && download(b, `${fileBase()}.${ext}`), type, q);
  } else cv.toBlob((b) => b && download(b, `${fileBase()}.${ext}`), type, q);
}
function toggleFull() {
  const el = $("#resultWrap");
  const fs = document.fullscreenElement || document.webkitFullscreenElement;
  if (fs) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  else (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el);
}
document.addEventListener("fullscreenchange", () => setTimeout(() => S.viewer?.fit(), 50));
document.addEventListener("webkitfullscreenchange", () => setTimeout(() => S.viewer?.fit(), 50));

function stopViewer() { S.viewer = null; S.sampleViewer = null; }

// 结果页全局快捷键（不在输入框里时）
document.addEventListener("keydown", (e) => {
  if (S.phase !== "done" || !S.viewer || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest("input, textarea, select, [contenteditable]")) return;
  const k = e.key.toLowerCase();
  if (k === "c" && !$("#vCompare").disabled) { $("#vCompare").click(); e.preventDefault(); }
  else if (k === "f") { toggleFull(); e.preventDefault(); }
  else if (!e.target.closest("#resultView") && ["+", "=", "-", "0", "1"].includes(e.key)) {
    ({ "+": () => S.viewer.zoomBy(1.25), "=": () => S.viewer.zoomBy(1.25), "-": () => S.viewer.zoomBy(0.8), "0": () => S.viewer.fit(), "1": () => S.viewer.oneToOne() })[e.key]();
    e.preventDefault();
  }
});

// 离开页面前提醒（正在处理时）
window.addEventListener("beforeunload", (e) => { if (S.phase === "running") { e.preventDefault(); e.returnValue = ""; } });

// ---------- 路由 ----------

function currentRoute() { return location.hash.replace(/^#\/?/, "").split("?")[0].split("/")[0] || "home"; }
function renderProcess() {
  switch (S.phase) {
    case "scanning": if (S.files) renderScanning(0, S.files.length); break;
    case "ready": renderReady(); break;
    case "running": renderRun(); updateRun(); break;
    case "error": if (S.lastError) { renderError(...S.lastError); break; } renderIdle(); break;
    case "done": if (S.result) { renderDone(false); break; } // fallthrough
    default: renderIdle();
  }
}
function router() {
  const [path] = location.hash.replace(/^#\/?/, "").split("?");
  const [sec, ...rest] = path.split("/");
  const route = sec || "home";
  document.body.dataset.route = route;
  document.querySelectorAll(".nav a").forEach((a) => a.toggleAttribute("aria-current", a.dataset.route === route));
  if (route === "process") return renderProcess();
  stopViewer(); cancelAnimationFrame(starsRaf);
  if (S.phase !== "running") $("#status").textContent = "红岸观测网";
  renderNetwork(main, route, rest, { toast });
}
window.addEventListener("hashchange", router);
router();

// 给测试/调试用的钩子（不影响用户）
window.__app0 = { state: S, renderError, renderIdle };
