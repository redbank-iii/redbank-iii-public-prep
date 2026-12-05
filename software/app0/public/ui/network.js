// 红岸观测网 · 平台页面（首页 / 任务 / 数据 / 站点）与"贡献到网络"弹层。
// 只依赖 server/ 的 JSON API（docs/API.md）。服务没连上时，各页给出说明，出片功能不受影响。
import { API_BASE } from "./config.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const corners = `<i class="c tl"></i><i class="c tr"></i><i class="c bl"></i><i class="c br"></i>`;
const fmtInt = (n) => Number(n || 0).toLocaleString("zh-CN");

// ---------- API ----------

export async function api(path, { method = "GET", body, headers = {} } = {}) {
  const r = await fetch(API_BASE + path, { method, headers: body !== undefined ? { "content-type": "application/json", ...headers } : headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) { const e = new Error(data?.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
  return data;
}
let online = null;
async function checkOnline() {
  if (online !== null) return online;
  try { await api("/api/health"); online = true; } catch { online = false; }
  setTimeout(() => { online = null; }, 15000);
  return online;
}
function offlineHTML() {
  return `<div class="net-off frame">${corners}
    <h2 class="h-md">平台服务没连上</h2>
    <p class="lead">这一页要连红岸观测网的服务才能显示。出片功能不受影响，照样在本机处理。</p>
    <p class="lead">自己跑一个：在项目目录执行 <code>node server/index.mjs</code>，再打开 <code>http://127.0.0.1:8787/</code>。</p>
    <a class="btn primary" href="#/process">去出片 <span class="arrow">→</span></a></div>`;
}

// ---------- 本机记住的身份（站点令牌、发起的任务令牌） ----------

const LS = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
export const myStation = () => LS.get("rb.station", null);
const myCampaignTokens = () => LS.get("rb.campaigns", {});
// 本机持有的、能打开这份数据的令牌（上传令牌 / 站点令牌 / 任务令牌）；保护期内自己的数据也能看
function tokenFor(d) {
  const st = myStation();
  return LS.get("rb.uploads", {})[d.id] || (st && st.id === d.station_id ? st.token : null) || (d.campaign_id && myCampaignTokens()[d.campaign_id]) || null;
}
const canSee = (d) => d.data_rights === "public" || !!tokenFor(d);
const withTok = (url, d) => (d.data_rights === "public" || !tokenFor(d) ? url : `${url}?token=${encodeURIComponent(tokenFor(d))}`);

// ---------- 格式化 ----------

const pad = (n, w = 2) => String(n).padStart(w, "0");
export function fmtRA(deg) {
  if (deg == null) return "—";
  const h = (((deg % 360) + 360) % 360) / 15, hh = Math.floor(h), m = (h - hh) * 60, mm = Math.floor(m), ss = (m - mm) * 60;
  return `${pad(hh)}h${pad(mm)}m${ss.toFixed(1).padStart(4, "0")}s`;
}
export function fmtDec(deg) {
  if (deg == null) return "—";
  const s = deg < 0 ? "−" : "+", a = Math.abs(deg), d = Math.floor(a), m = (a - d) * 60, mm = Math.floor(m), ss = (m - mm) * 60;
  return `${s}${pad(d)}°${pad(mm)}′${ss.toFixed(0).padStart(2, "0")}″`;
}
const mjdToMs = (mjd) => (mjd - 40587) * 86400000;
const fmtUTC = (ms) => (ms == null || !Number.isFinite(ms) ? "—" : new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC");
const fmtDate = (iso) => (iso ? String(iso).slice(0, 10) : "—");
const fmtHours = (s) => (s == null ? "—" : s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`);
const fmtBytes = (n) => (n > 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + " GB" : n > 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + " MB" : Math.round(n / 1024) + " KB");

export const KIND = {
  variable: { label: "变星监测", desc: "长期盯住一颗变星，多站轮流观测，补上光变曲线的缺口" },
  transit: { label: "凌星", desc: "在预报的凌星时段内连续测光，测深度和中心时刻" },
  transient: { label: "暂现源跟进", desc: "新星、超新星、GRB 余辉：越快越好，数据不设保护期" },
  survey: { label: "巡天拼图", desc: "把一片大天区分给多站，各拍一块，拼成全图" },
  wide: { label: "星野合作", desc: "同一片星空、不同地点和地景，一起拼出更完整的画面" },
};
const rightsBadge = (d) => d.data_rights === "public" ? `<span class="chip ok">公开</span>` : `<span class="chip warn" title="保护期内元数据公开，文件需提案人或上传者令牌">保护至 ${fmtDate(d.release_date)}</span>`;

// ---------- 图表色板（dataviz 默认分类色，已对本站两种底色校验） ----------
const SERIES = { dark: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300"], light: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300"] };
const themeNow = () => document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
const MARKERS = ["circle", "square", "diamond", "triangle", "circle", "square"]; // 形状作为颜色之外的第二编码

// ---------- 入口 ----------

export async function renderNetwork(main, section, rest, ctx) {
  const view = (html) => { main.innerHTML = `<section class="view net">${html}</section>`; if (window.scrollY > 0) window.scrollTo({ top: 0 }); };
  view(`<p class="kicker"><b>··</b> 正在连接红岸观测网…</p>`);
  const ok = await checkOnline();
  const R = { home: renderHome, campaigns: rest[0] ? renderCampaign : renderCampaigns, data: rest[0] ? renderDataset : renderData, stations: renderStations };
  const fn = R[section] || renderHome;
  if (!ok && section !== "home") return view(offlineHTML());
  try { await fn(view, rest, ctx, ok); }
  catch (e) { view(`<div class="net-off frame">${corners}<h2 class="h-md">出错了</h2><p class="lead">${esc(e.message)}</p><a class="btn quiet" href="#/">回首页</a></div>`); }
}

// ---------- 首页：愿景 + 网络现状 ----------

async function renderHome(view, _rest, _ctx, ok) {
  let stats = null, stations = [], recent = [];
  if (ok) [stats, stations, recent] = await Promise.all([api("/api/stats"), api("/api/stations"), api("/api/datasets?limit=6").then((r) => r.datasets)]);
  const tiles = stats ? [[stats.stations, "观测站"], [stats.active_campaigns, "进行中的任务"], [stats.datasets, "入网数据集"], [stats.exposure_hours, "累计曝光（小时）"]]
    : [["—", "观测站"], ["—", "进行中的任务"], ["—", "入网数据集"], ["—", "累计曝光（小时）"]];
  view(`
    <div class="net-hero">
      <p class="kicker"><b>00</b> 第三红岸 · 开源分布式望远镜</p>
      <h1 class="h-xl"><span>把散落各地的小望远镜，</span><span><em>连成一台大望远镜。</em></span></h1>
      <p class="lead">每个站在自己电脑上处理数据，按统一标准贡献到网络。天文学家用熟悉的工具直接检索；变星、凌星、暂现源由多站接力，补上专业望远镜顾不到的时间。开放、可复现、不被任何一家垄断。</p>
      <div class="cta-row">
        <a class="btn primary" href="#/process">处理一晚的数据 <span class="arrow">→</span></a>
        <a class="btn quiet" href="#/campaigns">看看观测任务</a>
        <a class="link" href="#/stations">登记我的站点</a>
      </div>
    </div>
    ${ok ? "" : `<p class="net-note">平台服务没连上，下面的数字暂时为空。出片功能照常可用。</p>`}
    <div class="facts">${tiles.map(([n, l]) => `<div><b>${esc(typeof n === "number" ? fmtInt(n) : n)}</b><span>${esc(l)}</span></div>`).join("")}</div>

    <div class="net-split">
      <div>
        <p class="kicker"><b>01</b> 网络</p>
        <div class="frame map-frame">${corners}${worldMap(stations)}</div>
        <p class="net-cap">${stations.length ? `${stations.length} 个站点 · 坐标公开到 0.1°，保护站主隐私` : "还没有站点登记。第一个就是你。"}</p>
      </div>
      <div>
        <p class="kicker"><b>02</b> 怎么运转</p>
        <ol class="flow">
          <li><b>拍</b><span>任何设备：一体机、单反、自建的红岸节点。原始帧留在你手里。</span></li>
          <li><b>本机处理</b><span>0号内核在浏览器里校准、对齐、叠加，输出带 WCS 和完整处理记录的线性 FITS。同样的输入，逐位一样的结果。</span></li>
          <li><b>贡献</b><span>一键交到网络：标准 FITS + IVOA ObsCore 元数据，默认 CC BY 4.0。任务数据有保护期，期满自动公开。</span></li>
          <li><b>用</b><span>SIA2 / astroquery 直接检索；任务页实时显示多站覆盖和光变曲线。</span></li>
        </ol>
      </div>
    </div>

    ${recent.length ? `<p class="kicker"><b>03</b> 最近入网 <a class="link" href="#/data">全部数据 →</a></p>
    <div class="ds-grid">${recent.map(dsCard).join("")}</div>` : ""}

    <p class="kicker"><b>04</b> 路线图</p>
    <div class="road">
      ${[["已上线", "本机出片", "0号内核：校准 → 对齐 → 叠加 → 质检，零安装、零上传。"],
         ["本版", "数据入网", "站点登记、两步上传、ObsCore 元数据、SIA2 检索、数据保护期。"],
         ["本版", "多站接力", "观测任务、站点加入、覆盖时间轴、测光点汇总成光变曲线。"],
         ["下一步", "内核测光", "逐帧差分测光自动出光变曲线，对齐 AAVSO 格式；TAP 服务与 astroquery 子包。"],
         ["之后", "射电与联合事件", "站里一根天线：氢线一键出谱、太阳射电爆发与光学同步。"],
         ["远景", "Agent 调度真望远镜", "Survey26 里练出来的观测 agent，按同一套计划格式指挥真实站点。"]]
        .map(([s, t, d], i) => `<div class="road-i ${i < 3 ? "on" : ""}"><span class="mono">${esc(s)}</span><b>${esc(t)}</b><p>${esc(d)}</p></div>`).join("")}
    </div>`);
}

function worldMap(stations) {
  const W = 720, H = 360, x = (lon) => ((lon + 180) / 360) * W, y = (lat) => ((90 - lat) / 180) * H;
  let g = "";
  for (let lon = -150; lon <= 150; lon += 30) g += `<line x1="${x(lon)}" y1="0" x2="${x(lon)}" y2="${H}"/>`;
  for (let lat = -60; lat <= 60; lat += 30) g += `<line x1="0" y1="${y(lat)}" x2="${W}" y2="${y(lat)}"/>`;
  const dots = stations.map((s) => `<g class="st"><circle cx="${x(s.lon).toFixed(1)}" cy="${y(s.lat).toFixed(1)}" r="12" class="hit"/><circle cx="${x(s.lon).toFixed(1)}" cy="${y(s.lat).toFixed(1)}" r="5" class="dot"/><title>${esc(s.name)}（${s.lat}°, ${s.lon}°）${s.instrument?.aperture_mm ? " · " + s.instrument.aperture_mm + " mm" : ""}</title></g>`).join("");
  return `<svg class="worldmap" viewBox="0 0 ${W} ${H}" role="img" aria-label="站点分布：经纬网格上的点"><rect width="${W}" height="${H}" class="bg"/><g class="grat">${g}</g><line class="eq" x1="0" y1="${y(0)}" x2="${W}" y2="${y(0)}"/>${dots}
    <text x="6" y="${y(0) - 6}" class="lab">赤道</text><text x="${x(0) + 4}" y="14" class="lab">0°</text></svg>`;
}

function dsCard(d) {
  const img = d.preview_url && canSee(d) ? `<img src="${esc(withTok(d.preview_url, d))}" alt="${esc(d.obscore.target_name || "预览")}" loading="lazy">` : `<div class="noimg">${d.data_rights === "public" ? "无预览" : "保护期内"}</div>`;
  return `<a class="ds-card" href="#/data/${esc(d.id)}"><div class="ds-img">${img}</div>
    <div class="ds-meta"><b>${esc(d.obscore.target_name || "未命名目标")}</b><span class="mono">${fmtUTC(d.obscore.t_min != null ? mjdToMs(d.obscore.t_min) : null)}</span>
    <span>${esc(d.obscore.filter || "—")} · ${fmtHours(d.obscore.t_exptime)} · ${rightsBadge(d)}</span></div></a>`;
}

// ---------- 任务 ----------

async function renderCampaigns(view, _rest, ctx) {
  const list = await api("/api/campaigns");
  view(`
    <div class="net-head"><div><p class="kicker"><b>任务</b> 多站接力</p><h1 class="h-lg">观测任务</h1>
      <p class="lead">研究者发起，站点自愿加入。同一目标在不同经度轮流观测，覆盖一台望远镜做不到的时间。</p></div>
      <button class="btn primary" type="button" id="newCp">发起任务 <span class="arrow">→</span></button></div>
    <div class="cp-grid">${list.length ? list.map(cpCard).join("") : `<p class="net-note">还没有任务。发起第一个吧。</p>`}</div>`);
  $("#newCp").addEventListener("click", () => campaignForm(ctx));
}
function cpCard(c) {
  const k = KIND[c.kind] || { label: c.kind };
  return `<a class="cp-card frame" href="#/campaigns/${esc(c.id)}">${corners}
    <div class="cp-top"><span class="chip">${esc(k.label)}</span>${c.example ? `<span class="chip dim" title="演示用的示例任务">示例</span>` : ""}${c.end && Date.parse(c.end) < Date.now() ? `<span class="chip dim">已结束</span>` : ""}</div>
    <h3>${esc(c.title)}</h3>
    <p class="mono cp-coord">${esc(c.target_name || "")} ${c.ra != null ? `· ${fmtRA(c.ra)} ${fmtDec(c.dec)}` : ""}</p>
    <div class="cp-stats"><span><b>${c.n_stations}</b> 站</span><span><b>${c.n_datasets}</b> 数据集</span><span><b>${c.n_measurements}</b> 测光点</span></div></a>`;
}

function campaignForm(ctx) {
  const dlg = sheet(`
    <h2 class="h-md">发起观测任务</h2>
    <p class="lead">写清楚要什么数据、为什么。站点会根据目标可见性和自己的设备决定是否加入。</p>
    <form class="form" id="cpForm">
      <label class="wide">标题<input name="title" required maxlength="120" placeholder="例：SS Cyg 爆发期多站监测"></label>
      <label>类型<select name="kind">${Object.entries(KIND).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join("")}</select></label>
      <label>目标名<input name="target_name" maxlength="80" placeholder="SS Cyg"></label>
      <label>赤经<input name="ra" placeholder="21:42:42.8 或 325.678" required></label>
      <label>赤纬<input name="dec" placeholder="+43:35:10 或 43.586" required></label>
      <label>滤镜<input name="filter" maxlength="30" placeholder="V / R / L"></label>
      <label>单帧曝光（秒）<input name="exposure_s" type="number" min="0" step="any"></label>
      <label>采样间隔（分钟）<input name="cadence_min" type="number" min="0" step="any"></label>
      <label>开始<input name="start" type="date"></label>
      <label>结束<input name="end" type="date"></label>
      <label>数据保护期（天）<input name="protection_days" type="number" min="0" max="365" value="0"><small>暂现源固定为 0；其余最长 365 天，期满自动公开</small></label>
      <label class="wide">发起人 / 单位<input name="proposer" maxlength="120"></label>
      <label class="wide">科学目的<textarea name="science_case" rows="4" maxlength="4000" placeholder="要回答什么问题？需要什么精度和时间覆盖？"></textarea></label>
      <div class="wide actions"><button class="btn primary" type="submit">发起</button><button class="btn quiet" type="button" data-close>取消</button><span class="form-err" id="cpErr"></span></div>
    </form>`);
  const f = $("#cpForm", dlg);
  f.kind.addEventListener("change", () => { if (f.kind.value === "transient") { f.protection_days.value = 0; f.protection_days.disabled = true; } else f.protection_days.disabled = false; });
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const b = Object.fromEntries(new FormData(f));
    for (const k of ["exposure_s", "cadence_min", "protection_days"]) b[k] = b[k] === "" || b[k] === undefined ? null : +b[k];
    try {
      const r = await api("/api/campaigns", { method: "POST", body: b });
      const t = myCampaignTokens(); t[r.campaign.id] = r.token; LS.set("rb.campaigns", t);
      dlg.close(); ctx.toast("任务已发起"); location.hash = `#/campaigns/${r.campaign.id}`;
    } catch (err) { $("#cpErr", dlg).textContent = err.message; }
  });
}

async function renderCampaign(view, [id], ctx) {
  const c = await api(`/api/campaigns/${encodeURIComponent(id)}`);
  const me = myStation();
  const joined = me && c.participants.some((p) => p.station_id === me.id);
  const k = KIND[c.kind] || { label: c.kind, desc: "" };
  const params = [["目标", `${c.target_name || "—"}`], ["坐标 (J2000)", c.ra != null ? `${fmtRA(c.ra)}  ${fmtDec(c.dec)}` : "—"], ["滤镜", c.filter || "不限"],
    ["单帧曝光", c.exposure_s ? `${c.exposure_s} s` : "—"], ["采样间隔", c.cadence_min ? `${c.cadence_min} min` : "—"], ["时间", `${fmtDate(c.start)} → ${c.end ? fmtDate(c.end) : "长期"}`],
    ["数据保护期", c.protection_days ? `${c.protection_days} 天，期满自动公开` : "不设，立即公开"], ["发起人", c.proposer || "—"]];
  view(`
    <p class="kicker"><b>任务</b> <a class="link" href="#/campaigns">全部任务</a> / ${esc(k.label)}</p>
    <div class="net-head"><div><h1 class="h-lg">${esc(c.title)}</h1><p class="lead">${esc(k.desc)}</p></div>
      <div class="head-act">${joined ? `<span class="chip ok">你的站点已加入</span>` : me ? `<button class="btn primary" id="joinBtn">以「${esc(me.name)}」加入 <span class="arrow">→</span></button>` : `<a class="btn primary" href="#/stations">先登记站点再加入 <span class="arrow">→</span></a>`}</div></div>
    <div class="facts"><div><b>${c.n_stations}</b><span>参与站点</span></div><div><b>${c.n_datasets}</b><span>数据集</span></div><div><b>${fmtInt(c.n_measurements)}</b><span>测光点</span></div><div><b>${c.exposure_hours}</b><span>累计曝光（小时）</span></div></div>
    <div class="net-split">
      <div><p class="kicker"><b>01</b> 参数</p><dl class="kv">${params.map(([a, b]) => `<dt>${esc(a)}</dt><dd class="mono">${esc(b)}</dd>`).join("")}</dl>
        ${c.science_case ? `<p class="kicker"><b>02</b> 科学目的</p><p class="prose">${esc(c.science_case)}</p>` : ""}</div>
      <div><p class="kicker"><b>03</b> 时间覆盖 <span class="sub">每行一个站，每段一份数据</span></p><div class="chart frame">${corners}${coverageChart(c)}</div></div>
    </div>
    <p class="kicker"><b>04</b> 光变曲线 ${c.n_measurements ? `<a class="link" href="${esc(API_BASE)}/api/campaigns/${esc(c.id)}/lightcurve.csv">下载 CSV</a>` : ""}</p>
    <div class="chart frame lc-wrap">${corners}${c.measurements.length ? lightCurve(c.measurements) : `<p class="net-note pad">还没有测光点。站点可以在下面粘贴测光结果（内核自动测光在下一版）。</p>`}</div>
    ${c.measurements.length ? `<details class="fold"><summary>表格视图 <span class="sub">${c.measurements.length} 个点</span></summary><div class="fold-body" style="padding-left:0"><div class="tbl-wrap"><table class="frames"><thead><tr><th>UTC</th><th>MJD</th><th>星等</th><th>误差</th><th>滤镜</th><th>站点</th><th>比较星</th></tr></thead><tbody>${c.measurements.slice().sort((a, b) => a.mjd - b.mjd).map((m) => `<tr><td class="n">${fmtUTC(mjdToMs(m.mjd))}</td><td class="n">${m.mjd.toFixed(5)}</td><td class="n">${m.mag.toFixed(3)}</td><td class="n">${m.err != null ? m.err.toFixed(3) : "—"}</td><td>${esc(m.filter)}</td><td>${esc(m.station)}</td><td>${esc(m.comp)}</td></tr>`).join("")}</tbody></table></div></div></details>` : ""}
    ${joined ? `<details class="fold"><summary>提交测光结果 <span class="sub">粘贴 CSV：mjd 或 jd, mag, err, 比较星</span></summary><div class="fold-body">
      <textarea class="paste mono" id="pts" rows="6" placeholder="61343.600,11.602,0.003,000-BBB-111&#10;61343.610,11.598,0.003,000-BBB-111"></textarea>
      <div class="actions"><button class="btn quiet" id="ptsBtn">提交</button><span class="form-err" id="ptsErr"></span></div></div></details>` : ""}
    <p class="kicker"><b>05</b> 数据集</p>
    ${c.datasets.length ? `<div class="ds-grid">${c.datasets.map(dsCard).join("")}</div>` : `<p class="net-note">还没有数据。出片后点「贡献到红岸网络」，选这个任务即可。</p>`}`);
  $("#joinBtn")?.addEventListener("click", async () => {
    try { await api(`/api/campaigns/${c.id}/join`, { method: "POST", body: { station_id: me.id, station_token: me.token } }); ctx.toast("已加入"); renderCampaign(view, [id], ctx); }
    catch (e) { ctx.toast(e.message); }
  });
  $("#ptsBtn")?.addEventListener("click", async () => {
    const rows = $("#pts").value.split(/\n/).map((l) => l.trim()).filter((l) => l && !/^[a-z]/i.test(l));
    const points = rows.map((l) => { const [t, mag, err, comp] = l.split(/[,\s]+/); const tv = +t; return { ...(tv > 2400000 ? { jd: tv } : { mjd: tv }), mag: +mag, err: err === undefined ? null : +err, comp }; });
    try { const r = await api(`/api/campaigns/${c.id}/measurements`, { method: "POST", body: { station_id: me.id, station_token: me.token, points } }); ctx.toast(`已提交 ${r.added} 个点`); renderCampaign(view, [id], ctx); }
    catch (e) { $("#ptsErr").textContent = e.message; }
  });
  mountLcHover();
}

// 时间覆盖：x = 时间，每行一个站；条 = 数据集的起止，刻度 = 测光点
function coverageChart(c) {
  const rows = new Map();
  for (const p of c.participants) rows.set(p.station_id, p.station?.name || p.station_id);
  for (const d of c.coverage) if (!rows.has(d.station_id)) rows.set(d.station_id, d.station);
  for (const m of c.measurements) if (!rows.has(m.station_id)) rows.set(m.station_id, m.station);
  if (!rows.size) return `<p class="net-note pad">还没有站点加入。</p>`;
  const ts = [...c.coverage.flatMap((d) => [d.t_min, d.t_max]), ...c.measurements.map((m) => m.mjd)].filter((v) => v != null).map(mjdToMs);
  let t0 = Math.min(Date.parse(c.start), ...ts), t1 = Math.max(c.end ? Date.parse(c.end) : Date.now(), ...ts);
  if (!(t1 > t0)) t1 = t0 + 86400000;
  const L = 120, Rr = 16, W = 640, rowH = 30, H = rows.size * rowH + 34;
  const x = (ms) => L + ((ms - t0) / (t1 - t0)) * (W - L - Rr);
  const ids = [...rows.keys()];
  let out = "";
  ids.forEach((sid, i) => {
    const y = i * rowH + 8;
    out += `<text x="${L - 10}" y="${y + 15}" class="lab" text-anchor="end">${esc(String(rows.get(sid) || "个人").slice(0, 12))}</text><line x1="${L}" x2="${W - Rr}" y1="${y + rowH / 2 - 4}" y2="${y + rowH / 2 - 4}" class="rowline"/>`;
    for (const d of c.coverage.filter((d) => d.station_id === sid && d.t_min != null)) {
      const a = x(mjdToMs(d.t_min)), b = Math.max(a + 4, x(mjdToMs(d.t_max ?? d.t_min)));
      out += `<rect x="${a.toFixed(1)}" y="${y + 4}" width="${(b - a).toFixed(1)}" height="14" rx="2" class="bar"><title>${esc(rows.get(sid))}：${fmtUTC(mjdToMs(d.t_min))} → ${fmtUTC(mjdToMs(d.t_max ?? d.t_min))}${d.filter ? " · " + esc(d.filter) : ""}</title></rect>`;
    }
    for (const m of c.measurements.filter((m) => m.station_id === sid)) out += `<line x1="${x(mjdToMs(m.mjd)).toFixed(1)}" x2="${x(mjdToMs(m.mjd)).toFixed(1)}" y1="${y + 20}" y2="${y + 25}" class="tick"/>`;
  });
  const yAx = rows.size * rowH + 12;
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) { const ms = t0 + ((t1 - t0) * i) / ticks; out += `<text x="${x(ms)}" y="${yAx + 14}" class="lab" text-anchor="${i === 0 ? "start" : i === ticks ? "end" : "middle"}">${new Date(ms).toISOString().slice(5, 16).replace("T", " ")}</text>`; }
  if (Date.now() > t0 && Date.now() < t1) out += `<line x1="${x(Date.now())}" x2="${x(Date.now())}" y1="0" y2="${yAx}" class="now"/><text x="${x(Date.now()) + 4}" y="10" class="lab">现在</text>`;
  return `<svg class="cov" viewBox="0 0 ${W} ${H + 8}" role="img" aria-label="各站点的观测时间覆盖">${out}</svg>`;
}

// 光变曲线：星等轴向下为亮（天文惯例），按站点着色 + 形状
function lightCurve(ms) {
  const stations = [...new Set(ms.map((m) => m.station))];
  const shown = stations.slice(0, 6), pal = SERIES[themeNow()];
  const sIdx = (s) => { const i = shown.indexOf(s); return i < 0 ? 5 : i; };
  const W = 760, H = 300, L = 62, R = 16, T = 28, B = 40;
  const xs = ms.map((m) => m.mjd), ys = ms.flatMap((m) => [m.mag - (m.err || 0), m.mag + (m.err || 0)]);
  let x0 = Math.min(...xs), x1 = Math.max(...xs); if (x1 === x0) { x0 -= 0.01; x1 += 0.01; }
  let y0 = Math.min(...ys), y1 = Math.max(...ys); const pad = (y1 - y0) * 0.12 || 0.05; y0 -= pad; y1 += pad;
  const dp = y1 - y0 < 0.08 ? 3 : 2; // 刻度小数位：跨度小时多一位，避免重复标签
  const X = (v) => L + ((v - x0) / (x1 - x0)) * (W - L - R), Y = (v) => T + ((v - y0) / (y1 - y0)) * (H - T - B);
  let g = "";
  for (let i = 0; i <= 4; i++) { const v = y0 + ((y1 - y0) * i) / 4; g += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end" class="lab">${v.toFixed(dp)}</text>`; }
  for (let i = 0; i <= 4; i++) { const v = x0 + ((x1 - x0) * i) / 4; g += `<text x="${X(v)}" y="${H - B + 18}" text-anchor="${i === 0 ? "start" : i === 4 ? "end" : "middle"}" class="lab">${v.toFixed(3)}</text>`; }
  g += `<text x="${(L + W - R) / 2}" y="${H - 6}" text-anchor="middle" class="lab">MJD</text><text x="${L - 8}" y="12" text-anchor="end" class="lab">星等 ↓亮</text>`;
  const mark = (shape, cx, cy, col) => {
    const s = 4.5;
    if (shape === "square") return `<rect x="${cx - s}" y="${cy - s}" width="${2 * s}" height="${2 * s}" fill="${col}" class="pt"/>`;
    if (shape === "diamond") return `<path d="M${cx} ${cy - s - 1}L${cx + s + 1} ${cy}L${cx} ${cy + s + 1}L${cx - s - 1} ${cy}Z" fill="${col}" class="pt"/>`;
    if (shape === "triangle") return `<path d="M${cx} ${cy - s - 1}L${cx + s + 1} ${cy + s}L${cx - s - 1} ${cy + s}Z" fill="${col}" class="pt"/>`;
    return `<circle cx="${cx}" cy="${cy}" r="${s}" fill="${col}" class="pt"/>`;
  };
  const pts = ms.map((m, i) => {
    const k = sIdx(m.station), col = pal[k], cx = X(m.mjd).toFixed(1), cy = Y(m.mag).toFixed(1);
    const eb = m.err ? `<line x1="${cx}" x2="${cx}" y1="${Y(m.mag - m.err).toFixed(1)}" y2="${Y(m.mag + m.err).toFixed(1)}" stroke="${col}" class="eb"/>` : "";
    return `<g data-i="${i}" data-tip="${esc(`${m.station} · ${fmtUTC(mjdToMs(m.mjd))} · ${m.mag.toFixed(3)}${m.err ? " ± " + m.err.toFixed(3) : ""} mag`)}">${eb}${mark(MARKERS[k], +cx, +cy, col)}</g>`;
  }).join("");
  const legend = shown.map((s, k) => `<span class="lg"><svg width="14" height="14" viewBox="0 0 14 14">${mark(MARKERS[k], 7, 7, pal[k])}</svg>${esc(s)}</span>`).join("") + (stations.length > 6 ? `<span class="lg">其余 ${stations.length - 5} 站合并为最后一色</span>` : "");
  return `${stations.length > 1 ? `<div class="legend">${legend}</div>` : ""}<svg class="lc" viewBox="0 0 ${W} ${H}" role="img" aria-label="光变曲线，${ms.length} 个测光点">${g}<g class="pts">${pts}</g></svg><div class="tip" id="lcTip" hidden></div>`;
}
function mountLcHover() {
  const svg = $(".lc"), tip = $("#lcTip");
  if (!svg || !tip) return;
  const gs = [...svg.querySelectorAll("[data-tip]")];
  svg.addEventListener("pointermove", (e) => {
    let best = null, bd = 400; // 20px 半径内最近的点
    for (const g of gs) { const r = g.lastElementChild.getBoundingClientRect(); const d = (r.x + r.width / 2 - e.clientX) ** 2 + (r.y + r.height / 2 - e.clientY) ** 2; if (d < bd) { bd = d; best = g; } }
    gs.forEach((g) => g.classList.toggle("hot", g === best));
    if (!best) { tip.hidden = true; return; }
    const box = svg.parentElement.getBoundingClientRect();
    tip.textContent = best.dataset.tip; tip.hidden = false;
    tip.style.left = Math.min(e.clientX - box.left + 12, box.width - tip.offsetWidth - 8) + "px"; tip.style.top = e.clientY - box.top + 12 + "px";
  });
  svg.addEventListener("pointerleave", () => { tip.hidden = true; gs.forEach((g) => g.classList.remove("hot")); });
}

// ---------- 数据 ----------

async function renderData(view, _rest, ctx) {
  const q = new URLSearchParams(location.hash.split("?")[1] || "");
  const r = await api("/api/datasets?" + q.toString());
  const base = API_BASE || location.origin;
  view(`
    <div class="net-head"><div><p class="kicker"><b>数据</b> 开放存档</p><h1 class="h-lg">数据</h1>
      <p class="lead">每份数据都是带 WCS 和处理记录的线性 FITS，元数据按 IVOA ObsCore。保护期内也能查到观测了什么、何时、在哪。</p></div></div>
    <form class="form search" id="qForm">
      <label>目标名<input name="object" value="${esc(q.get("object") || "")}" placeholder="M42 / WASP-12"></label>
      <label>赤经（度）<input name="ra" value="${esc(q.get("ra") || "")}" inputmode="decimal"></label>
      <label>赤纬（度）<input name="dec" value="${esc(q.get("dec") || "")}" inputmode="decimal"></label>
      <label>半径（度）<input name="radius" value="${esc(q.get("radius") || "")}" placeholder="1" inputmode="decimal"></label>
      <label>此后<input name="since" type="date" value="${esc(q.get("since") || "")}"></label>
      <div class="actions"><button class="btn primary" type="submit">检索</button><a class="link" href="#/data">清空</a></div>
    </form>
    <p class="net-cap">${r.total} 份数据</p>
    ${r.total ? `<div class="tbl-wrap"><table class="frames ds-tbl"><thead><tr><th></th><th>目标</th><th>观测时间</th><th>站点</th><th>滤镜</th><th>曝光</th><th>坐标</th><th>权限</th><th></th></tr></thead><tbody>
      ${r.datasets.map((d) => `<tr><td>${d.preview_url && canSee(d) ? `<img class="thumb" src="${esc(withTok(d.preview_url, d))}" alt="" loading="lazy">` : ""}</td>
        <td><a class="link" href="#/data/${esc(d.id)}">${esc(d.obscore.target_name || "未命名")}</a></td><td class="n">${fmtUTC(d.obscore.t_min != null ? mjdToMs(d.obscore.t_min) : null)}</td>
        <td>${esc(d.station_id ? d.station_name || d.station_id : "个人")}</td><td>${esc(d.obscore.filter || "—")}</td><td class="n">${fmtHours(d.obscore.t_exptime)}</td>
        <td class="n">${d.obscore.s_ra != null ? `${d.obscore.s_ra.toFixed(3)}, ${d.obscore.s_dec.toFixed(3)}` : "—"}</td><td>${rightsBadge(d)}</td>
        <td>${canSee(d) ? `<a class="link" href="${esc(withTok(d.access_url, d))}">FITS ↓</a>` : ""}</td></tr>`).join("")}</tbody></table></div>` : `<p class="net-note">没找到。换个条件试试，或者<a class="link" href="#/process">贡献第一份</a>。</p>`}
    <details class="fold"><summary>给研究者：用你熟悉的工具检索 <span class="sub">SIA2 · PyVO · TOPCAT · Python 客户端</span></summary><div class="fold-body">
      <p class="prose">SIA2 同步查询（返回 VOTable，ObsCore 列）：</p>
      <pre class="params">${esc(`${base}/sia2/query?POS=CIRCLE 97.64 29.67 0.5&TIME=61340 61350`)}</pre>
      <p class="prose">PyVO：</p>
      <pre class="params">${esc(`import pyvo\nsia = pyvo.dal.SIA2Service("${base}/sia2", check_baseurl=False)\nfor row in sia.search(pos=(97.64, 29.67, 0.5)):\n    print(row["target_name"], row["t_min"], row["access_url"])`)}</pre>
      <p class="prose">本项目的 Python 客户端（<code>clients/python</code>，astroquery 风格）：</p>
      <pre class="params">${esc(`from redbank import Redbank\nrb = Redbank("${base}")\ntab = rb.query_region("WASP-12", radius=0.5)   # 或 (ra, dec)\nrb.download(tab[0]["obs_id"])`)}</pre>
    </div></details>`);
  $("#qForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const p = new URLSearchParams([...new FormData(e.target)].filter(([, v]) => v !== ""));
    location.hash = "#/data" + (p.toString() ? "?" + p : "");
  });
}

async function renderDataset(view, [id]) {
  const d = await api(`/api/datasets/${encodeURIComponent(id.split("?")[0])}`);
  let st = null; if (d.station_id) try { st = await api(`/api/stations/${d.station_id}`); } catch {}
  const o = d.obscore;
  const rows = [["目标", o.target_name || "—"], ["中心坐标", o.s_ra != null ? `${fmtRA(o.s_ra)}  ${fmtDec(o.s_dec)}（${o.pos_source === "wcs" ? "WCS" : "望远镜指向，精度低"}）` : "—"],
    ["视场", o.s_fov ? `${(o.s_fov * 60).toFixed(1)}′（对角线）` : "—"], ["观测", `${fmtUTC(o.t_min != null ? mjdToMs(o.t_min) : null)} → ${fmtUTC(o.t_max != null ? mjdToMs(o.t_max) : null)}`],
    ["总曝光", fmtHours(o.t_exptime)], ["叠加帧数", o.n_combine ?? "—"], ["滤镜", `${o.filter || "—"}（${(o.em_min * 1e9).toFixed(0)}–${(o.em_max * 1e9).toFixed(0)} nm${o.em_guessed ? "，按可见光宽带估计" : ""}）`],
    ["设备", o.instrument_name || "—"], ["质检", o.qc_status || "—"], ["星点 FWHM", o.fwhm_px ? `${o.fwhm_px.toFixed(2)} px${o.s_resolution ? ` ≈ ${o.s_resolution.toFixed(1)}″` : ""}` : "—"],
    ["站点", st ? st.name : "个人"], ["贡献者", d.contributor || "匿名"], ["协议", d.license], ["数据级别", `L${o.calib_level}`], ["文件", fmtBytes(d.size)], ["发布", d.data_rights === "public" ? "已公开" : `保护期至 ${fmtDate(d.release_date)}`]];
  const cite = `${d.contributor || "Anonymous"}${st ? ` (${st.name})` : ""}, ${o.target_name || "field"}, ${fmtDate(o.t_min != null ? new Date(mjdToMs(o.t_min)).toISOString() : d.created)}. Redbank Network, ivo://redbank.network/obs?${d.id}. ${d.license}.`;
  view(`
    <p class="kicker"><b>数据</b> <a class="link" href="#/data">全部数据</a> / ${esc(d.id)}</p>
    <div class="net-head"><div><h1 class="h-lg">${esc(o.target_name || "未命名目标")}</h1><p class="lead">${rightsBadge(d)} ${d.campaign_id ? `属于任务 <a class="link" href="#/campaigns/${esc(d.campaign_id)}">${esc(d.campaign_id)}</a>` : ""}</p></div>
      <div class="head-act">${canSee(d) ? `<a class="btn primary" href="${esc(withTok(d.access_url, d))}">下载 FITS <span class="arrow">↓</span></a>${d.data_rights !== "public" ? `<span class="net-cap">保护期内，你持有令牌</span>` : ""}` : `<span class="net-cap">保护期内需要令牌才能下载</span>`}</div></div>
    <div class="net-split">
      <div class="frame ds-hero">${corners}${d.preview_url && canSee(d) ? `<img src="${esc(withTok(d.preview_url, d))}" alt="${esc(o.target_name)} 预览">` : `<div class="noimg">${d.data_rights === "public" ? "没有预览图" : "保护期内"}</div>`}</div>
      <div><dl class="kv">${rows.map(([a, b]) => `<dt>${esc(a)}</dt><dd>${esc(String(b))}</dd>`).join("")}</dl></div>
    </div>
    <p class="kicker"><b>引用</b></p><pre class="params">${esc(cite)}</pre>
    ${d.header ? `<details class="fold"><summary>FITS 头 <span class="sub">${Object.keys(d.header).length} 个关键字</span></summary><div class="fold-body"><pre class="params">${esc(Object.entries(d.header).map(([k, v]) => `${k.padEnd(8)} = ${v}`).join("\n"))}</pre></div></details>` : ""}`);
}

// ---------- 站点 ----------

async function renderStations(view, _rest, ctx) {
  const list = await api("/api/stations");
  const me = myStation();
  view(`
    <div class="net-head"><div><p class="kicker"><b>站点</b> 节点</p><h1 class="h-lg">观测站</h1>
      <p class="lead">任何设备都能成为一个站：一体机、单反、自建的红岸节点，固定的或移动的。登记一次，器材参数在所有数据里复用。</p></div></div>
    ${me ? `<div class="mine frame">${corners}<div><span class="chip ok">本机已登记</span><h3>${esc(me.name)}</h3><p class="mono net-cap">${esc(me.id)}</p></div>
      <div class="actions"><button class="btn quiet" id="showTok">显示令牌</button><button class="link" id="forget">在本机忘掉它</button></div></div>` : ""}
    <div class="net-split">
      <div><p class="kicker"><b>01</b> 分布</p><div class="frame map-frame">${corners}${worldMap(list)}</div>
        <div class="tbl-wrap st-tbl"><table class="frames"><thead><tr><th>站点</th><th>运营者</th><th>位置</th><th>口径</th><th>相机</th><th>波伯</th></tr></thead><tbody>
        ${list.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.operator || "—")}</td><td class="n">${s.lat}°, ${s.lon}°</td><td class="n">${s.instrument?.aperture_mm ?? "—"}</td><td>${esc(s.instrument?.camera || "—")}${s.instrument?.mono ? "（黑白）" : ""}</td><td class="n">${s.bortle ?? "—"}</td></tr>`).join("") || `<tr><td colspan="6">还没有站点</td></tr>`}</tbody></table></div></div>
      <div><p class="kicker"><b>02</b> ${me ? "再登记一个站" : "登记我的站"}</p>
        <form class="form" id="stForm">
          <label class="wide">站名<input name="name" required maxlength="80" placeholder="例：崇礼民宿 1 号机"></label>
          <label>运营者<input name="operator" maxlength="80"></label>
          <label>类型<select name="kind"><option value="fixed">固定站</option><option value="mobile">移动（自带设备出去拍）</option><option value="remote">远程托管</option></select></label>
          <label>纬度<input name="lat" required inputmode="decimal" placeholder="40.96"></label>
          <label>经度<input name="lon" required inputmode="decimal" placeholder="115.28"></label>
          <div class="wide"><button class="link" type="button" id="geo">用当前位置</button><small>只公开到 0.1°（约 10 km）</small></div>
          <label>海拔（米）<input name="elevation_m" type="number"></label>
          <label>波特尔等级<input name="bortle" type="number" min="1" max="9" placeholder="1–9"></label>
          <label>有效口径（mm）<input name="aperture_mm" type="number" step="any"></label>
          <label>焦距（mm）<input name="focal_mm" type="number" step="any"></label>
          <label>相机<input name="camera" maxlength="80" placeholder="ASI585MC / Seestar S50 / EOS R6"></label>
          <label>像元（µm）<input name="pixel_um" type="number" step="any"></label>
          <label>赤道仪 / 支架<input name="mount" maxlength="80"></label>
          <label>滤镜（逗号分隔）<input name="filters" placeholder="L, R, Ha"></label>
          <label class="check wide"><input type="checkbox" name="mono"> 黑白相机</label>
          <label class="wide">射电（可选）<input name="radio" maxlength="120" placeholder="例：RTL-SDR + 1420 MHz 喇叭天线"></label>
          <label class="check wide"><input type="checkbox" name="open" checked> 接受网络里的观测任务邀请</label>
          <div class="wide actions"><button class="btn primary" type="submit">登记</button><span class="form-err" id="stErr"></span></div>
        </form></div>
    </div>`);
  $("#geo").addEventListener("click", () => navigator.geolocation?.getCurrentPosition((p) => { const f = $("#stForm"); f.lat.value = p.coords.latitude.toFixed(4); f.lon.value = p.coords.longitude.toFixed(4); if (p.coords.altitude) f.elevation_m.value = Math.round(p.coords.altitude); }, () => ctx.toast("拿不到位置，手动填一下")));
  $("#showTok")?.addEventListener("click", () => tokenSheet(me, false));
  $("#forget")?.addEventListener("click", () => { if (confirm("忘掉后，本机就不能再以这个站点的名义提交了（除非你备份了令牌）。确定？")) { localStorage.removeItem("rb.station"); renderStations(view, [], ctx); } });
  $("#stForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target, v = (n) => f[n].value.trim();
    const num = (n) => (v(n) === "" ? null : +v(n));
    const body = { name: v("name"), operator: v("operator"), kind: f.kind.value, lat: num("lat"), lon: num("lon"), elevation_m: num("elevation_m"), bortle: num("bortle"), open_for_campaigns: f.open.checked,
      instrument: { aperture_mm: num("aperture_mm"), focal_mm: num("focal_mm"), camera: v("camera"), pixel_um: num("pixel_um"), mount: v("mount"), mono: f.mono.checked, radio: v("radio"), filters: v("filters").split(/[,，\s]+/).filter(Boolean) } };
    try {
      const r = await api("/api/stations", { method: "POST", body });
      const mine = { id: r.station.id, name: r.station.name, token: r.token };
      LS.set("rb.station", mine);
      tokenSheet(mine, true, () => renderStations(view, [], ctx));
    } catch (err) { $("#stErr").textContent = err.message; }
  });
}
function tokenSheet(me, fresh, onClose) {
  const dlg = sheet(`<h2 class="h-md">${fresh ? "登记好了。把令牌存起来" : "站点令牌"}</h2>
    <p class="lead">令牌相当于这个站点的钥匙：以站点名义交数据、加入任务、取保护期内的数据都要它。平台只存它的哈希，丢了找不回来。</p>
    <pre class="params token mono">站点 ${esc(me.id)}\n令牌 ${esc(me.token)}</pre>
    <div class="actions"><button class="btn primary" type="button" id="copyTok">复制</button><button class="btn quiet" type="button" data-close>好了</button></div>`, onClose);
  $("#copyTok", dlg).addEventListener("click", () => navigator.clipboard?.writeText(`${me.id} ${me.token}`).then(() => { $("#copyTok", dlg).textContent = "已复制"; }));
}

// ---------- 通用弹层 ----------

function sheet(html, onClose) {
  const dlg = document.createElement("dialog");
  dlg.className = "sheet net-sheet";
  dlg.innerHTML = `<div class="sheet-in">${html}</div>`;
  document.body.append(dlg);
  dlg.addEventListener("click", (e) => { if (e.target.closest("[data-close]") || e.target === dlg) dlg.close(); });
  dlg.addEventListener("close", () => { dlg.remove(); onClose?.(); });
  dlg.showModal();
  return dlg;
}

// ---------- 贡献到网络（出片结果页调用） ----------

export async function openContribute({ fits, canvas, report, object, toast }) {
  if (!fits) return toast("这次没有生成线性 FITS，没法贡献");
  if (!(await checkOnline())) return toast("平台服务没连上，先下载 FITS，之后再交");
  const me = myStation();
  let campaigns = [];
  try { campaigns = (await api("/api/campaigns")).filter((c) => !c.end || Date.parse(c.end) >= Date.now()); } catch {}
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9一-龥]+/g, "");
  const guess = campaigns.find((c) => object && norm(c.target_name) && norm(c.target_name) === norm(object));
  const name = LS.get("rb.contributor", "");
  const dlg = sheet(`
    <h2 class="h-md">贡献到红岸网络</h2>
    <p class="lead">上传的是叠加后的<b>线性 FITS</b>（${fmtBytes(fits.byteLength)}）、一张预览图和质检报告。原始帧不上传。</p>
    <form class="form" id="ctForm">
      <fieldset class="wide"><legend>以谁的名义</legend>
        ${me ? `<label class="check"><input type="radio" name="as" value="station" checked> 站点「${esc(me.name)}」</label>` : ""}
        <label class="check"><input type="radio" name="as" value="personal" ${me ? "" : "checked"}> 个人${me ? "" : `（<a class="link" href="#/stations" data-close>登记站点</a>后才能交给观测任务）`}</label>
      </fieldset>
      <label class="wide" id="cpRow" ${me ? "" : "hidden"}>观测任务（可选）<select name="campaign_id"><option value="">不属于任务</option>${campaigns.map((c) => `<option value="${esc(c.id)}" ${guess?.id === c.id ? "selected" : ""}>${esc(c.title)}${c.target_name ? " · " + esc(c.target_name) : ""}</option>`).join("")}</select>${guess ? `<small>按目标名自动选了「${esc(guess.title)}」</small>` : ""}</label>
      <label>署名<input name="contributor" maxlength="80" value="${esc(name)}" placeholder="会写进引用"></label>
      <label id="protRow">保护期<select name="protection_days"><option value="0">不设，立即公开</option><option value="90">90 天</option><option value="365">365 天</option></select></label>
      <fieldset class="wide"><legend>协议</legend>
        <label class="check"><input type="radio" name="license" value="CC-BY-4.0" checked> CC BY 4.0（别人使用要署名，推荐）</label>
        <label class="check"><input type="radio" name="license" value="CC0-1.0"> CC0（放弃一切权利）</label></fieldset>
      <label class="wide">备注<textarea name="note" rows="2" maxlength="1000" placeholder="天气、器材变化、想让用数据的人知道的事"></textarea></label>
      <label class="check wide"><input type="checkbox" name="mine" required> 这些数据是我拍的，或者我有权按上面的协议公开</label>
      <div class="wide"><div class="bar up-bar" hidden><i id="upFill"></i></div></div>
      <div class="wide actions"><button class="btn primary" type="submit" id="ctGo">上传</button><button class="btn quiet" type="button" data-close>取消</button><span class="form-err" id="ctErr"></span></div>
    </form>`);
  const f = $("#ctForm", dlg);
  const asVal = () => [...f.querySelectorAll('[name="as"]')].find((x) => x.checked)?.value;
  // 交给任务时保护期由任务决定，个人数据自己选
  const sync = () => { const st = asVal() === "station"; $("#cpRow", dlg).hidden = !st; $("#protRow", dlg).hidden = st && !!f.campaign_id.value; };
  f.addEventListener("change", sync); sync();
  f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const asStation = me && asVal() === "station";
    const body = { contributor: f.contributor.value.trim(), license: [...f.querySelectorAll('[name="license"]')].find((x) => x.checked).value, note: f.note.value.trim(),
      protection_days: +f.protection_days.value, app: "0hao-app", report };
    if (asStation) { body.station_id = me.id; body.station_token = me.token; if (f.campaign_id.value) body.campaign_id = f.campaign_id.value; }
    LS.set("rb.contributor", body.contributor);
    const go = $("#ctGo", dlg); go.disabled = true; $("#ctErr", dlg).textContent = "";
    const bar = $(".up-bar", dlg), fill = $("#upFill", dlg); bar.hidden = false;
    try {
      const reg = await api("/api/datasets", { method: "POST", body });
      await putWithProgress(API_BASE + reg.put_fits, fits, "application/fits", reg.upload_token, (p) => { fill.style.width = (p * 90).toFixed(1) + "%"; });
      const jpg = await previewJPEG(canvas);
      if (jpg) await putWithProgress(API_BASE + reg.put_preview, jpg, "image/jpeg", reg.upload_token, () => {});
      fill.style.width = "100%";
      const mine = LS.get("rb.uploads", {}); mine[reg.id] = reg.upload_token; LS.set("rb.uploads", mine);
      dlg.querySelector(".sheet-in").innerHTML = `<h2 class="h-md">已入网</h2><p class="lead">谢谢。这份数据现在可以被检索到了${body.campaign_id ? "，也出现在任务的时间覆盖里" : ""}。</p>
        <div class="actions"><a class="btn primary" href="#/data/${esc(reg.id)}" data-close>看看它 <span class="arrow">→</span></a>${body.campaign_id ? `<a class="btn quiet" href="#/campaigns/${esc(body.campaign_id)}" data-close>去任务页</a>` : ""}<button class="btn quiet" type="button" data-close>留在这里</button></div>`;
    } catch (err) { $("#ctErr", dlg).textContent = err.message; go.disabled = false; bar.hidden = true; }
  });
}
function putWithProgress(url, data, type, token, onp) {
  return new Promise((ok, fail) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url); x.setRequestHeader("content-type", type); x.setRequestHeader("x-upload-token", token);
    x.upload.onprogress = (e) => e.lengthComputable && onp(e.loaded / e.total);
    x.onload = () => { if (x.status < 300) ok(JSON.parse(x.responseText || "{}")); else { let m = `上传失败（HTTP ${x.status}）`; try { m = JSON.parse(x.responseText).error || m; } catch {} fail(new Error(m)); } };
    x.onerror = () => fail(new Error("网络断了，上传没完成"));
    x.send(data);
  });
}
// 预览图：长边缩到 1600 像素的 JPG
function previewJPEG(src) {
  if (!src) return Promise.resolve(null);
  const k = Math.min(1, 1600 / Math.max(src.width, src.height));
  const c = document.createElement("canvas"); c.width = Math.round(src.width * k); c.height = Math.round(src.height * k);
  const g = c.getContext("2d"); g.fillStyle = "#000"; g.fillRect(0, 0, c.width, c.height); g.drawImage(src, 0, 0, c.width, c.height);
  return new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.86));
}
