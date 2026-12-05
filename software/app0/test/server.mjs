// 平台服务测试：node --test test/server.mjs
// 覆盖：站点登记（坐标模糊）、任务创建与加入、两步上传 FITS → ObsCore 字段、锥形检索、SIA2 VOTable、
// 数据保护期的访问控制、测光点与光变曲线导出、令牌校验、删除。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeApp } from "../server/index.mjs";
import { writeFITS } from "../public/kernel/fits.js";
import { obscoreFromHeader, parseAngle, filterBand } from "../server/obscore.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-srv-"));
let server, base;

test.before(async () => {
  const app = makeApp({ dataDir: dir });
  server = await app.start(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const api = async (method, p, body, headers = {}) => {
  const r = await fetch(base + p, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body) });
  const t = r.headers.get("content-type") || "";
  return { status: r.status, body: t.includes("json") ? await r.json() : await r.text() };
};

// WASP-12 附近、带 WCS 和时间的小 FITS（模拟 0号App 的 L2 输出）
function fakeL2({ ra = 97.6366, dec = 29.6723, date = "2026-10-30T14:00:00Z", end = "2026-10-30T16:00:00Z", object = "WASP-12" } = {}) {
  const w = 64, h = 48, img = new Float32Array(w * h).fill(100);
  return writeFITS([img], w, h, {
    OBJECT: object, CREATOR: "0hao-app 1.1", NCOMBINE: 40, EXPTIME: 180, TOTEXP: 7200, FILTER: "R",
    "DATE-OBS": date, "DATE-END": end, CTYPE1: "RA---TAN", CTYPE2: "DEC--TAN", CRVAL1: ra, CRVAL2: dec, CRPIX1: 32, CRPIX2: 24,
    CD1_1: -0.0005, CD1_2: 0, CD2_1: 0, CD2_2: 0.0005, QCSTATUS: "OK", FWHMMED: 2.5,
  });
}

let station, stationToken, campaign, campaignToken, ds;

test("站点登记：返回令牌，公开坐标模糊到 0.1°", async () => {
  const r = await api("POST", "/api/stations", { name: "测试站", operator: "t", lat: 40.12345, lon: 116.98765, instrument: { aperture_mm: 102, focal_mm: 500, mono: true, filters: ["R"] } });
  assert.equal(r.status, 200);
  station = r.body.station; stationToken = r.body.token;
  assert.ok(stationToken.length > 20);
  assert.equal(station.lat, 40.1); assert.equal(station.lon, 117);
  assert.equal(station.token_hash, undefined);
  const bad = await api("POST", "/api/stations", { name: "x", lat: 99, lon: 0 });
  assert.equal(bad.status, 400);
});

test("任务：创建、坐标解析、暂现源不设保护期、加入", async () => {
  const r = await api("POST", "/api/campaigns", { title: "WASP-12b 凌星接力", kind: "transit", target_name: "WASP-12", ra: "06:30:32.79", dec: "+29:40:20.3", filter: "R", protection_days: 30 });
  assert.equal(r.status, 200);
  campaign = r.body.campaign; campaignToken = r.body.token;
  assert.ok(Math.abs(campaign.ra - 97.6366) < 1e-3);
  assert.ok(Math.abs(campaign.dec - 29.6723) < 1e-3);
  assert.equal(campaign.protection_days, 30);
  const t = await api("POST", "/api/campaigns", { title: "新星跟进", kind: "transient", ra: 10, dec: 10, protection_days: 300 });
  assert.equal(t.body.campaign.protection_days, 0);
  const noauth = await api("POST", `/api/campaigns/${campaign.id}/join`, { station_id: station.id, station_token: "wrong" });
  assert.equal(noauth.status, 403);
  const j = await api("POST", `/api/campaigns/${campaign.id}/join`, { station_id: station.id, station_token: stationToken });
  assert.equal(j.body.participants.length, 1);
});

test("两步上传：登记 → PUT FITS → ObsCore 字段齐全", async () => {
  const r = await api("POST", "/api/datasets", { station_id: station.id, station_token: stationToken, campaign_id: campaign.id, contributor: "测试者", license: "CC-BY-4.0" });
  assert.equal(r.status, 200);
  const up = await api("PUT", r.body.put_fits, fakeL2(), { "content-type": "application/fits", "x-upload-token": r.body.upload_token });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  ds = { id: r.body.id, token: r.body.upload_token };
  const o = up.body.obscore;
  assert.equal(o.target_name, "WASP-12");
  assert.ok(Math.abs(o.s_ra - 97.6366) < 1e-6);
  assert.equal(o.t_exptime, 7200);
  assert.ok(Math.abs(o.t_min - 61343.583333) < 1e-4, String(o.t_min));
  assert.equal(o.calib_level, 2);
  assert.equal(o.em_min, 570e-9);
  // 任务保护期 30 天，从观测结束算起
  assert.equal(up.body.release_date.slice(0, 10), "2026-11-29");
  const wrong = await api("PUT", r.body.put_fits, fakeL2(), { "x-upload-token": "nope" });
  assert.equal(wrong.status, 403);
  const notfits = await api("POST", "/api/datasets", {});
  const nf = await api("PUT", notfits.body.put_fits, "hello", { "x-upload-token": notfits.body.upload_token });
  assert.equal(nf.status, 400);
});

test("检索：锥形 / 目标名 / 时间，SIA2 返回 VOTable", async () => {
  assert.equal((await api("GET", "/api/datasets?ra=97.6&dec=29.7&radius=0.2")).body.total, 1);
  assert.equal((await api("GET", "/api/datasets?ra=10&dec=-20&radius=1")).body.total, 0);
  assert.equal((await api("GET", "/api/datasets?object=wasp 12")).body.total, 1);
  assert.equal((await api("GET", "/api/datasets?since=2026-11-01")).body.total, 0);
  const v = await api("GET", "/sia2/query?POS=CIRCLE%2097.6%2029.7%200.5&MAXREC=10");
  assert.equal(v.status, 200);
  assert.match(v.body, /QUERY_STATUS" value="OK"/);
  assert.match(v.body, /<FIELD name="s_ra" datatype="double" unit="deg"/);
  assert.equal((v.body.match(/<TR>/g) || []).length, 1);
  // PyVO 直接把查询发到服务根（/sia2），也会先读 VOSI 能力描述
  const alias = await api("GET", "/sia2?POS=CIRCLE%2097.6%2029.7%200.5&TIME=61343%2061344");
  assert.equal((alias.body.match(/<TR>/g) || []).length, 1);
  const cap = await api("GET", "/sia2/capabilities");
  assert.match(cap.body, /ivo:\/\/ivoa.net\/std\/SIA#query-2.0/);
  const e = await api("GET", "/sia2/query?POS=POLYGON%201%202%203");
  assert.equal(e.status, 400); assert.match(e.body, /ERROR/);
  const band = await api("GET", "/sia2/query?BAND=6.5e-7%206.6e-7");
  assert.equal((band.body.match(/<TR>/g) || []).length, 1);
  const out = await api("GET", "/sia2/query?BAND=4e-7%204.5e-7");
  assert.equal((out.body.match(/<TR>/g) || []).length, 0);
});

test("保护期：元数据公开，文件要令牌", async () => {
  const meta = await api("GET", `/api/datasets/${ds.id}`);
  assert.equal(meta.body.data_rights, "proprietary");
  assert.equal(meta.body.upload_token_hash, undefined);
  assert.equal((await fetch(`${base}/api/datasets/${ds.id}/fits`)).status, 403);
  for (const tok of [ds.token, stationToken, campaignToken]) {
    const r = await fetch(`${base}/api/datasets/${ds.id}/fits`, { headers: { "x-access-token": tok } });
    assert.equal(r.status, 200);
    const buf = new Uint8Array(await r.arrayBuffer());
    assert.equal(String.fromCharCode(...buf.slice(0, 6)), "SIMPLE");
  }
  // 不设保护期的个人数据立即公开
  const r = await api("POST", "/api/datasets", { contributor: "路人", protection_days: 0 });
  await api("PUT", r.body.put_fits, fakeL2({ ra: 83.82, dec: -5.39, object: "M42" }), { "x-upload-token": r.body.upload_token });
  assert.equal((await fetch(`${base}/api/datasets/${r.body.id}/fits`)).status, 200);
});

test("测光点 → 任务视图 → 光变曲线 CSV", async () => {
  const pts = Array.from({ length: 5 }, (_, i) => ({ mjd: 61343.6 + i * 0.01, mag: 11.6 + (i === 2 ? 0.014 : 0), err: 0.003, comp: "000-BBB-111" }));
  const r = await api("POST", `/api/campaigns/${campaign.id}/measurements`, { station_id: station.id, station_token: stationToken, points: pts });
  assert.equal(r.body.added, 5);
  const c = await api("GET", `/api/campaigns/${campaign.id}`);
  assert.equal(c.body.n_measurements, 5);
  assert.equal(c.body.n_datasets, 1);
  assert.equal(c.body.coverage.length, 1);
  assert.equal(c.body.token_hash, undefined);
  const csv = await api("GET", `/api/campaigns/${campaign.id}/lightcurve.csv`);
  assert.equal(csv.body.trim().split("\n").length, 6);
  const stats = await api("GET", "/api/stats");
  assert.equal(stats.body.datasets, 2); assert.equal(stats.body.stations, 1); assert.equal(stats.body.measurements, 5);
});

test("删除：只有上传者或站点能删", async () => {
  assert.equal((await api("DELETE", `/api/datasets/${ds.id}`, undefined, { "x-upload-token": "nope" })).status, 403);
  assert.equal((await api("DELETE", `/api/datasets/${ds.id}`, undefined, { "x-access-token": stationToken })).status, 200);
  assert.equal((await api("GET", `/api/datasets/${ds.id}`)).status, 404);
  assert.equal(fs.existsSync(path.join(dir, "files", ds.id)), false);
});

test("静态页面带跨源隔离头，不能越出 public/", async () => {
  const r = await fetch(base + "/index.html");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal((await fetch(base + "/..%2fserver%2findex.mjs")).status, 404);
});

test("obscore 工具函数", () => {
  assert.ok(Math.abs(parseAngle("06 30 32.79", true) - 97.6366) < 1e-3);
  assert.ok(Math.abs(parseAngle("-05:23:28", false) + 5.391) < 1e-3);
  assert.equal(filterBand("Ha").em_min, 653e-9);
  assert.equal(filterBand("HaO3").em_max, 660e-9);
  assert.equal(filterBand("weird").guessed, true);
  // 没有 WCS 时退到指向坐标
  const o = obscoreFromHeader({ NAXIS1: 100, NAXIS2: 100, OBJCTRA: "05 35 17", OBJCTDEC: "-05 23 28", XPIXSZ: 3.76, FOCALLEN: 500 });
  assert.equal(o.pos_source, "pointing");
  assert.ok(Math.abs(o.s_ra - 83.82) < 0.01);
  assert.ok(o.s_fov > 0.055 && o.s_fov < 0.065, String(o.s_fov)); // 1.55″/px × 141 px 对角线
});
