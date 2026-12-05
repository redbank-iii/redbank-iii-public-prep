// 红岸观测网 · 平台服务（v0.1）
// 零依赖 Node 服务：静态页面（public/）+ JSON API（/api）+ IVOA SIA2 风格的检索接口（/sia2/query，返回 VOTable）。
// 运行：node server/index.mjs   环境变量：PORT（默认 8787）、RB_DATA（数据目录，默认 ./var）、RB_PUBLIC_URL（对外地址）
import { createServer } from "node:http";
import { createReadStream, createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { join, normalize, extname, resolve, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, newId, newToken, hashToken } from "./store.mjs";
import { obscoreFromHeader, sepDeg, toVOTable, votableError, isoToMjd, mjdToIso, parseAngle } from "./obscore.mjs";
import { parseHeader } from "../public/kernel/fits.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(HERE, "../public");
const MAX_FITS = 4 * 1024 ** 3, MAX_PREVIEW = 20 * 1024 ** 2, MAX_JSON = 8 * 1024 ** 2;
const LICENSES = ["CC-BY-4.0", "CC0-1.0"];
const KINDS = ["variable", "transit", "transient", "survey", "wide"]; // 变星监测 / 凌星 / 暂现源跟进 / 巡天拼图 / 星野合作
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8" };

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => { throw new HttpError(400, msg); };
const now = () => new Date().toISOString();
const str = (v, max = 200) => (v === undefined || v === null ? "" : String(v).trim().slice(0, max));
const finite = (v) => (v === "" || v === null || v === undefined || !Number.isFinite(+v) ? null : +v);
const round1 = (v) => (v === null ? null : Math.round(v * 10) / 10);

// ---------- 公开视图（去掉令牌哈希、模糊站点坐标） ----------

// 站点坐标只公开到 0.1°（约 10 km）：很多站在私人住宅
const publicStation = (s) => ({ id: s.id, name: s.name, operator: s.operator, lat: round1(s.lat), lon: round1(s.lon), elevation_m: s.elevation_m,
  bortle: s.bortle, instrument: s.instrument, open_for_campaigns: s.open_for_campaigns, created: s.created, kind: s.kind });

function releaseState(d) {
  const rel = d.release_date ? Date.parse(d.release_date) : 0;
  return rel > Date.now() ? "proprietary" : "public";
}

export function makeApp({ dataDir, publicUrl = "" } = {}) {
  const store = new Store(dataDir);
  const base = (req) => publicUrl || `http://${req.headers.host}`;

  const publicDataset = (d, req) => ({ ...d, upload_token_hash: undefined, owner_token_hash: undefined, report: undefined,
    station_name: d.station_id ? store.station(d.station_id)?.name || null : null,
    data_rights: releaseState(d),
    access_url: d.status === "ready" ? `${base(req)}/api/datasets/${d.id}/fits` : null,
    preview_url: d.has_preview ? `${base(req)}/api/datasets/${d.id}/preview` : null });

  const toObscore = (d, req) => ({
    obs_publisher_did: `ivo://redbank.network/obs?${d.id}`, obs_id: d.id, obs_collection: d.campaign_id ? `campaign/${d.campaign_id}` : "redbank/community",
    dataproduct_type: d.obscore.dataproduct_type, calib_level: d.obscore.calib_level, target_name: d.obscore.target_name,
    s_ra: d.obscore.s_ra, s_dec: d.obscore.s_dec, s_fov: d.obscore.s_fov, s_resolution: d.obscore.s_resolution,
    t_min: d.obscore.t_min, t_max: d.obscore.t_max, t_exptime: d.obscore.t_exptime, em_min: d.obscore.em_min, em_max: d.obscore.em_max,
    o_ucd: "phot.count", access_url: `${base(req)}/api/datasets/${d.id}/fits`, access_format: "image/fits",
    access_estsize: Math.round((d.size || 0) / 1024), facility_name: d.station_id ? store.station(d.station_id)?.name || d.station_id : "personal",
    instrument_name: d.obscore.instrument_name, obs_creator_name: d.contributor || "anonymous", obs_release_date: d.release_date,
    data_rights: releaseState(d), rb_station_id: d.station_id, rb_campaign_id: d.campaign_id, rb_filter: d.obscore.filter,
    rb_n_combine: d.obscore.n_combine, rb_qc_status: d.obscore.qc_status, rb_license: d.license, rb_pos_source: d.obscore.pos_source,
  });

  // 访问令牌：上传者、所属站点、所属任务的提案人，任一即可在保护期内取数据
  function canAccess(d, token) {
    if (releaseState(d) === "public") return true;
    if (!token) return false;
    const h = hashToken(token);
    if (d.upload_token_hash === h) return true;
    if (d.station_id && store.station(d.station_id)?.token_hash === h) return true;
    if (d.campaign_id && store.campaign(d.campaign_id)?.token_hash === h) return true;
    return false;
  }
  const stationAuth = (sid, token) => {
    const s = store.station(sid);
    if (!s) bad("没有这个站点");
    if (!token || s.token_hash !== hashToken(token)) throw new HttpError(403, "站点令牌不对：只有站点登记人能以这个站点的名义提交");
    return s;
  };

  // ---------- 检索 ----------

  function queryDatasets(q) {
    let rows = store.datasets.filter((d) => d.status === "ready");
    const ra = finite(q.ra), dec = finite(q.dec), r = finite(q.radius) ?? 1;
    if (ra !== null && dec !== null) rows = rows.filter((d) => d.obscore.s_ra !== null && sepDeg(ra, dec, d.obscore.s_ra, d.obscore.s_dec) <= r + (d.obscore.s_fov || 0) / 2);
    if (q.object) { const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ""); const o = norm(q.object); rows = rows.filter((d) => norm(d.obscore.target_name).includes(o)); }
    if (q.station) rows = rows.filter((d) => d.station_id === q.station);
    if (q.campaign) rows = rows.filter((d) => d.campaign_id === q.campaign);
    const t0 = finite(q.mjd_min) ?? (q.since ? isoToMjd(q.since) : null), t1 = finite(q.mjd_max) ?? (q.until ? isoToMjd(q.until) : null);
    if (t0 !== null) rows = rows.filter((d) => d.obscore.t_max !== null && d.obscore.t_max >= t0);
    if (t1 !== null) rows = rows.filter((d) => d.obscore.t_min !== null && d.obscore.t_min <= t1);
    return rows.sort((a, b) => (b.obscore.t_min ?? 0) - (a.obscore.t_min ?? 0) || b.created.localeCompare(a.created));
  }

  // SIA2：POS=CIRCLE ra dec r；TIME=mjd1 mjd2；BAND=m1 m2；MAXREC
  function sia2(params) {
    const q = {};
    const pos = params.getAll("POS");
    if (pos.length) {
      const m = pos[0].trim().split(/\s+/);
      if (m[0].toUpperCase() !== "CIRCLE" || m.length !== 4) throw new HttpError(400, "POS 目前只支持 CIRCLE ra dec radius（度）");
      [q.ra, q.dec, q.radius] = m.slice(1).map(Number);
    }
    const time = params.get("TIME");
    if (time) { const [a, b] = time.trim().split(/\s+/).map(Number); q.mjd_min = a; q.mjd_max = Number.isFinite(b) ? b : a; }
    if (params.get("TARGET")) q.object = params.get("TARGET");
    if (params.get("COLLECTION")?.startsWith("campaign/")) q.campaign = params.get("COLLECTION").slice(9);
    let rows = queryDatasets(q);
    const band = params.get("BAND");
    if (band) { const [a, b] = band.trim().split(/\s+/).map(Number); const hi = Number.isFinite(b) ? b : a; rows = rows.filter((d) => d.obscore.em_max >= a && d.obscore.em_min <= hi); }
    const maxrec = Math.min(finite(params.get("MAXREC")) ?? 1000, 10000);
    return { rows: rows.slice(0, maxrec), overflow: rows.length > maxrec };
  }

  // ---------- 任务（campaign）的覆盖统计：多站接力的核心视图 ----------

  function campaignView(c, req, full = false) {
    const ds = store.datasets.filter((d) => d.campaign_id === c.id && d.status === "ready");
    const ms = store.measurements.filter((m) => m.campaign_id === c.id);
    const stations = new Set([...c.participants.map((p) => p.station_id), ...ds.map((d) => d.station_id).filter(Boolean)]);
    const hours = ds.reduce((s, d) => s + (d.obscore.t_exptime || 0), 0) / 3600;
    const out = { ...c, token_hash: undefined, participants: c.participants.map((p) => ({ ...p, station: store.station(p.station_id) ? publicStation(store.station(p.station_id)) : null })),
      n_datasets: ds.length, n_measurements: ms.length, n_stations: stations.size, exposure_hours: +hours.toFixed(2),
      last_data: ds.reduce((m, d) => (d.obscore.t_max && d.obscore.t_max > m ? d.obscore.t_max : m), 0) || null };
    if (full) {
      out.coverage = ds.map((d) => ({ dataset: d.id, station_id: d.station_id, station: store.station(d.station_id)?.name || "个人", t_min: d.obscore.t_min, t_max: d.obscore.t_max, filter: d.obscore.filter, qc: d.obscore.qc_status }));
      out.measurements = ms.map((m) => ({ ...m, station: store.station(m.station_id)?.name || m.station_id }));
      out.datasets = ds.map((d) => publicDataset(d, req));
    }
    return out;
  }

  // ---------- 路由 ----------

  const routes = [];
  const route = (method, pattern, fn) => routes.push({ method, re: new RegExp("^" + pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "$"), fn });

  route("GET", "/api/health", () => ({ ok: true, service: "redbank-network", version: "0.1.0", time: now() }));

  route("GET", "/api/stats", () => {
    const ready = store.datasets.filter((d) => d.status === "ready");
    const contributors = new Set(ready.map((d) => d.contributor || d.station_id || d.id));
    return {
      stations: store.stations.length, campaigns: store.campaigns.length,
      active_campaigns: store.campaigns.filter((c) => !c.end || Date.parse(c.end) >= Date.now()).length,
      datasets: ready.length, measurements: store.measurements.length, contributors: contributors.size,
      exposure_hours: +(ready.reduce((s, d) => s + (d.obscore.t_exptime || 0), 0) / 3600).toFixed(1),
      public_datasets: ready.filter((d) => releaseState(d) === "public").length,
    };
  });

  // 站点
  route("GET", "/api/stations", () => store.stations.map(publicStation));
  route("GET", "/api/stations/:id", ({ p }) => {
    const s = store.station(p.id); if (!s) throw new HttpError(404, "没有这个站点");
    return { ...publicStation(s), n_datasets: store.datasets.filter((d) => d.station_id === s.id && d.status === "ready").length,
      campaigns: store.campaigns.filter((c) => c.participants.some((x) => x.station_id === s.id)).map((c) => ({ id: c.id, title: c.title })) };
  });
  route("POST", "/api/stations", async ({ body }) => {
    const b = await body();
    const name = str(b.name, 80); if (!name) bad("站点要有个名字");
    const lat = finite(b.lat), lon = finite(b.lon);
    if (lat === null || lat < -90 || lat > 90 || lon === null || lon < -180 || lon > 180) bad("经纬度不对：纬度 -90~90，经度 -180~180");
    const ins = b.instrument || {};
    const token = newToken();
    const s = { id: newId("st"), name, operator: str(b.operator, 80), lat, lon, elevation_m: finite(b.elevation_m), bortle: finite(b.bortle),
      kind: ["fixed", "mobile", "remote"].includes(b.kind) ? b.kind : "fixed",
      instrument: { aperture_mm: finite(ins.aperture_mm), focal_mm: finite(ins.focal_mm), camera: str(ins.camera, 80), pixel_um: finite(ins.pixel_um),
        mono: !!ins.mono, filters: Array.isArray(ins.filters) ? ins.filters.map((f) => str(f, 30)).filter(Boolean).slice(0, 20) : [], mount: str(ins.mount, 80), radio: str(ins.radio, 120) },
      open_for_campaigns: b.open_for_campaigns !== false, token_hash: hashToken(token), created: now() };
    store.stations.push(s); await store.flush();
    return { station: publicStation(s), token };
  });

  // 任务
  route("GET", "/api/campaigns", ({ req }) => store.campaigns.slice().sort((a, b) => b.created.localeCompare(a.created)).map((c) => campaignView(c, req)));
  route("GET", "/api/campaigns/:id", ({ p, req }) => { const c = store.campaign(p.id); if (!c) throw new HttpError(404, "没有这个任务"); return campaignView(c, req, true); });
  route("POST", "/api/campaigns", async ({ body, req }) => {
    const b = await body();
    const title = str(b.title, 120); if (!title) bad("任务要有标题");
    const kind = KINDS.includes(b.kind) ? b.kind : bad(`任务类型只能是 ${KINDS.join(" / ")}`);
    const ra = parseAngle(b.ra, typeof b.ra === "string" && /[:\sh]/.test(b.ra)), dec = parseAngle(b.dec, false);
    if (kind !== "wide" && (ra === null || dec === null)) bad("要给目标坐标（赤经、赤纬）");
    // 数据保护期：暂现源和变星默认不设（尽快让科学界用上）；其余最长 12 个月
    const maxProt = kind === "transient" ? 0 : 365;
    const protection_days = Math.max(0, Math.min(maxProt, finite(b.protection_days) ?? 0));
    const token = newToken();
    const c = { id: newId("cp"), title, kind, target_name: str(b.target_name, 80), ra, dec,
      filter: str(b.filter, 30), exposure_s: finite(b.exposure_s), cadence_min: finite(b.cadence_min),
      start: b.start ? new Date(b.start).toISOString() : now(), end: b.end ? new Date(b.end).toISOString() : null,
      proposer: str(b.proposer, 120), science_case: str(b.science_case, 4000), protection_days,
      participants: [], token_hash: hashToken(token), created: now(), example: !!b.example };
    if (c.end && Date.parse(c.end) < Date.parse(c.start)) bad("结束时间早于开始时间");
    store.campaigns.push(c); await store.flush();
    return { campaign: campaignView(c, req), token };
  });
  route("POST", "/api/campaigns/:id/join", async ({ p, body, req }) => {
    const c = store.campaign(p.id); if (!c) throw new HttpError(404, "没有这个任务");
    const b = await body();
    const s = stationAuth(b.station_id, b.station_token);
    if (!c.participants.some((x) => x.station_id === s.id)) c.participants.push({ station_id: s.id, joined: now() });
    await store.flush();
    return campaignView(c, req, true);
  });
  // 测光结果（L3）：时间、星等、误差。格式对齐 AAVSO 扩展格式的核心列
  route("POST", "/api/campaigns/:id/measurements", async ({ p, body }) => {
    const c = store.campaign(p.id); if (!c) throw new HttpError(404, "没有这个任务");
    const b = await body();
    const s = stationAuth(b.station_id, b.station_token);
    const pts = Array.isArray(b.points) ? b.points : bad("points 要是数组");
    if (pts.length > 20000) bad("一次最多 20000 个点");
    const added = [];
    for (const x of pts) {
      const mjd = finite(x.mjd) ?? (x.jd !== undefined ? finite(x.jd) - 2400000.5 : null) ?? (x.time ? isoToMjd(x.time) : null);
      const mag = finite(x.mag);
      if (mjd === null || mag === null) bad("每个点都要有时间（mjd / jd / time）和星等（mag）");
      added.push({ id: newId("m"), campaign_id: c.id, station_id: s.id, mjd, mag, err: finite(x.err), filter: str(x.filter || c.filter, 20),
        comp: str(x.comp, 40), check: str(x.check, 40), dataset_id: str(x.dataset_id, 40) || null, created: now() });
    }
    store.measurements.push(...added); await store.flush();
    return { added: added.length };
  });
  route("GET", "/api/campaigns/:id/lightcurve.csv", ({ p, res }) => {
    const c = store.campaign(p.id); if (!c) throw new HttpError(404, "没有这个任务");
    const ms = store.measurements.filter((m) => m.campaign_id === c.id).sort((a, b) => a.mjd - b.mjd);
    const lines = ["mjd,jd,utc,mag,err,filter,station,comp,check", ...ms.map((m) => [m.mjd.toFixed(6), (m.mjd + 2400000.5).toFixed(6), mjdToIso(m.mjd), m.mag, m.err ?? "", m.filter, store.station(m.station_id)?.name || m.station_id, m.comp, m.check].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))];
    res.setHeader("content-disposition", `attachment; filename="${c.id}_lightcurve.csv"`);
    return { raw: lines.join("\n") + "\n", type: "text/csv; charset=utf-8" };
  });

  // 数据集
  route("GET", "/api/datasets", ({ q, req }) => {
    const rows = queryDatasets(q);
    const limit = Math.min(finite(q.limit) ?? 200, 2000);
    return { total: rows.length, datasets: rows.slice(0, limit).map((d) => publicDataset(d, req)) };
  });
  route("GET", "/api/obscore", ({ q, req }) => queryDatasets(q).map((d) => toObscore(d, req)));
  route("GET", "/api/datasets/:id", ({ p, req }) => { const d = store.dataset(p.id); if (!d || d.status !== "ready") throw new HttpError(404, "没有这个数据集"); return publicDataset(d, req); });
  // 第一步：登记元数据，拿上传令牌
  route("POST", "/api/datasets", async ({ body }) => {
    const b = await body();
    let station_id = null, campaign_id = null;
    if (b.station_id) station_id = stationAuth(b.station_id, b.station_token).id;
    if (b.campaign_id) {
      const c = store.campaign(b.campaign_id); if (!c) bad("没有这个任务");
      if (!station_id) bad("给任务交数据要以站点的名义（先登记站点）");
      if (!c.participants.some((x) => x.station_id === station_id)) c.participants.push({ station_id, joined: now() });
      campaign_id = c.id;
    }
    const license = LICENSES.includes(b.license) ? b.license : "CC-BY-4.0";
    const c = campaign_id ? store.campaign(campaign_id) : null;
    const protection_days = c ? c.protection_days : Math.max(0, Math.min(365, finite(b.protection_days) ?? 0));
    const token = newToken();
    const d = { id: newId("ds"), status: "pending", station_id, campaign_id, contributor: str(b.contributor, 80), license, protection_days,
      note: str(b.note, 1000), app: str(b.app, 40), report: b.report && typeof b.report === "object" ? b.report : null,
      upload_token_hash: hashToken(token), created: now(), obscore: null, size: 0, has_preview: false, header: null, release_date: null };
    store.datasets.push(d); await store.flush();
    return { id: d.id, upload_token: token, put_fits: `/api/datasets/${d.id}/fits`, put_preview: `/api/datasets/${d.id}/preview` };
  });
  // 第二步：传 FITS（L2 线性叠加图），服务器读头填 ObsCore
  route("PUT", "/api/datasets/:id/fits", async ({ p, req }) => {
    const d = store.dataset(p.id); if (!d) throw new HttpError(404, "没有这个数据集");
    if (d.upload_token_hash !== hashToken(req.headers["x-upload-token"])) throw new HttpError(403, "上传令牌不对");
    const dir = store.datasetDir(d.id); await mkdir(dir, { recursive: true });
    const tmp = join(dir, "data.fits.part");
    const size = await saveBody(req, tmp, MAX_FITS);
    let hdr;
    try {
      const fh = await open(tmp, "r");
      const head = Buffer.alloc(Math.min(size, 2880 * 40));
      await fh.read(head, 0, head.length, 0); await fh.close();
      ({ hdr } = parseHeader(head.buffer.slice(head.byteOffset, head.byteOffset + head.length)));
      if (hdr.SIMPLE !== true) throw new Error("不是标准 FITS（缺 SIMPLE = T）");
    } catch (e) { await rm(tmp, { force: true }); throw new HttpError(400, "读不了这个 FITS 文件头：" + e.message); }
    await rename(tmp, join(dir, "data.fits"));
    const keep = {}; for (const [k, v] of Object.entries(hdr)) if (typeof v !== "object") keep[k] = v;
    d.header = keep; d.size = size; d.obscore = obscoreFromHeader(hdr, d.report);
    const tRef = d.obscore.t_max ?? (d.obscore.t_min ?? isoToMjd(d.created));
    d.release_date = new Date((tRef - 40587) * 86400000 + d.protection_days * 86400000).toISOString();
    d.status = "ready"; d.ready = now();
    await store.flush();
    return { id: d.id, status: d.status, obscore: d.obscore, release_date: d.release_date, data_rights: releaseState(d) };
  });
  route("PUT", "/api/datasets/:id/preview", async ({ p, req }) => {
    const d = store.dataset(p.id); if (!d) throw new HttpError(404, "没有这个数据集");
    if (d.upload_token_hash !== hashToken(req.headers["x-upload-token"])) throw new HttpError(403, "上传令牌不对");
    const dir = store.datasetDir(d.id); await mkdir(dir, { recursive: true });
    const size = await saveBody(req, join(dir, "preview.part"), MAX_PREVIEW);
    if (size < 100) bad("预览图太小");
    await rename(join(dir, "preview.part"), join(dir, "preview.jpg"));
    d.has_preview = true; await store.flush();
    return { ok: true };
  });
  route("GET", "/api/datasets/:id/fits", ({ p, req }) => {
    const d = store.dataset(p.id); if (!d || d.status !== "ready") throw new HttpError(404, "没有这个数据集");
    if (!canAccess(d, req.headers["x-access-token"] || new URL(req.url, "http://x").searchParams.get("token"))) throw new HttpError(403, `数据在保护期内，${d.release_date.slice(0, 10)} 自动公开。元数据现在就能查。`);
    return { file: join(store.datasetDir(d.id), "data.fits"), type: "application/fits", name: `${d.obscore.target_name || "redbank"}_${d.id}.fits`.replace(/[^\w.-]+/g, "_") };
  });
  route("GET", "/api/datasets/:id/preview", ({ p, req }) => {
    const d = store.dataset(p.id); if (!d || !d.has_preview) throw new HttpError(404, "没有预览图");
    if (!canAccess(d, req.headers["x-access-token"] || new URL(req.url, "http://x").searchParams.get("token"))) throw new HttpError(403, "数据在保护期内");
    return { file: join(store.datasetDir(d.id), "preview.jpg"), type: "image/jpeg" };
  });
  route("DELETE", "/api/datasets/:id", async ({ p, req }) => {
    const d = store.dataset(p.id); if (!d) throw new HttpError(404, "没有这个数据集");
    const t = req.headers["x-upload-token"] || req.headers["x-access-token"];
    const h = t ? hashToken(t) : "";
    if (!(d.upload_token_hash === h || (d.station_id && store.station(d.station_id)?.token_hash === h))) throw new HttpError(403, "只有上传者或站点登记人能删除");
    store.db.datasets = store.datasets.filter((x) => x.id !== d.id);
    store.db.measurements = store.measurements.filter((m) => m.dataset_id !== d.id);
    await store.removeDatasetFiles(d.id); await store.flush();
    return { deleted: d.id };
  });

  // IVOA SIA2（同步查询）与能力描述
  // VOSI 能力描述：PyVO 等客户端据此找到查询地址
  route("GET", "/sia2/capabilities", ({ req }) => ({ type: "text/xml", raw: `<?xml version="1.0" encoding="UTF-8"?>
<vosi:capabilities xmlns:vosi="http://www.ivoa.net/xml/VOSICapabilities/v1.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:vs="http://www.ivoa.net/xml/VODataService/v1.1">
  <capability standardID="ivo://ivoa.net/std/SIA#query-2.0"><interface xsi:type="vs:ParamHTTP" role="std"><accessURL use="base">${base(req)}/sia2/query</accessURL></interface></capability>
  <capability standardID="ivo://ivoa.net/std/VOSI#capabilities"><interface xsi:type="vs:ParamHTTP"><accessURL use="full">${base(req)}/sia2/capabilities</accessURL></interface></capability>
</vosi:capabilities>
` }));
  route("GET", "/sia2(?:/query)?", ({ url, req }) => {
    try { const { rows, overflow } = sia2(url.searchParams); return { raw: toVOTable(rows.map((d) => toObscore(d, req)), { description: "Redbank network ObsCore", overflow }), type: "application/x-votable+xml" }; }
    catch (e) { return { raw: votableError(e.message), type: "application/x-votable+xml", status: e.status || 400 }; }
  });

  // ---------- HTTP ----------

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type, x-upload-token, x-access-token");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    const path = decodeURIComponent(url.pathname);
    if (path.startsWith("/api/") || path === "/sia2" || path.startsWith("/sia2/")) {
      for (const r of routes) {
        const m = r.method === req.method && path.match(r.re);
        if (!m) continue;
        try {
          const out = await r.fn({ req, res, url, p: m.groups || {}, q: Object.fromEntries(url.searchParams), body: () => readJSON(req) });
          if (out && out.file) return sendFile(res, out.file, out.type, out.name);
          if (out && out.raw !== undefined) { res.writeHead(out.status || 200, { "content-type": out.type }); return res.end(out.raw); }
          return json(res, 200, out);
        } catch (e) {
          if (e instanceof HttpError) return json(res, e.status, { error: e.message });
          console.error(e); return json(res, 500, { error: "服务器出错了：" + e.message });
        }
      }
      return json(res, 404, { error: "没有这个接口" });
    }
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "只读" });
    return serveStatic(res, path);
  }

  return { store, handle, async start(port = 8787, host = "127.0.0.1") {
    await store.open();
    const server = createServer((req, res) => { handle(req, res).catch((e) => { console.error(e); try { json(res, 500, { error: e.message }); } catch {} }); });
    server.requestTimeout = 0; // 大文件上传
    await new Promise((ok) => server.listen(port, host, ok));
    return server;
  } };
}

function json(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}
async function readJSON(req) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > MAX_JSON) throw new HttpError(413, "请求太大"); chunks.push(c); }
  if (!n) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "请求不是合法 JSON"); }
}
async function saveBody(req, file, max) {
  const len = +req.headers["content-length"] || 0;
  if (len > max) throw new HttpError(413, `文件太大（上限 ${Math.round(max / 1024 ** 2)} MB）`);
  let n = 0;
  const counter = async function* (src) { for await (const c of src) { n += c.length; if (n > max) throw new HttpError(413, "文件太大"); yield c; } };
  try { await pipeline(req, counter, createWriteStream(file)); }
  catch (e) { await rm(file, { force: true }); throw e; }
  return n;
}
function sendFile(res, file, type, name) {
  if (!existsSync(file)) return json(res, 404, { error: "文件不见了" });
  const st = statSync(file);
  const h = { "content-type": type, "content-length": st.size, "cache-control": "no-store" };
  if (name) h["content-disposition"] = `attachment; filename="${name}"`;
  res.writeHead(200, h);
  createReadStream(file).pipe(res);
}
function serveStatic(res, path) {
  let rel = normalize(path).replace(/^([/\\])+/, "");
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  const file = join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + sep) || !existsSync(file) || statSync(file).isDirectory()) return json(res, 404, { error: "没有这个页面" });
  const st = statSync(file);
  res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream", "content-length": st.size, "cache-control": "public, max-age=60",
    "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "credentialless" });
  createReadStream(file).pipe(res);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = +process.env.PORT || 8787;
  const app = makeApp({ dataDir: resolve(process.env.RB_DATA || join(HERE, "../var")), publicUrl: process.env.RB_PUBLIC_URL || "" });
  await app.start(port, process.env.HOST || "127.0.0.1");
  console.log(`红岸观测网 v0.1  http://127.0.0.1:${port}/   数据目录 ${app.store.dir}`);
}
