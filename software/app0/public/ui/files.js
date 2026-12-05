// 收集文件（拖放文件夹 / 选择文件夹 / 选择多个文件）+ 读 FITS 头 + 分类。
// 不依赖内核的导出名：内核在重写，这里自带一个最小的头解析器；分类优先用内核的 classify。

export const isFits = (name) => /\.(fits?|fts)$/i.test(name);
// 内核能读的单帧格式（压缩 FITS、XISF、TIFF、相机 RAW），由内核 formats/ 转换后处理
export const isFrame = (name) => isFits(name) || /\.(fz|xisf|tiff?|cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|orf|rw2|rwl|pef|dng|srw|3fr|iiq|erf|kdc|mos|mrw)$/i.test(name);

// 拖进来的可能是文件夹：递归展开（Chrome/Safari/Firefox 都支持 webkitGetAsEntry）
async function walkEntry(entry, out, path = "") {
  if (entry.isFile) {
    await new Promise((res) => entry.file((f) => {
      try { if (!f.webkitRelativePath) Object.defineProperty(f, "relPath", { value: path + f.name }); } catch {}
      out.push(f); res();
    }, () => res()));
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
      if (!batch.length) break;
      for (const e of batch) await walkEntry(e, out, path + entry.name + "/");
    }
  }
}

export async function filesFromDrop(dt) {
  const out = [];
  const items = dt.items ? [...dt.items] : [];
  const entries = items.map((it) => (it.kind === "file" && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  if (entries.length) {
    for (const en of entries) await walkEntry(en, out);
  }
  // 后备：合成 DragEvent（测试注入）或不支持 entries 的浏览器
  if (!out.length && dt.files) out.push(...dt.files);
  return out;
}

export const relPath = (f) => f.webkitRelativePath || f.relPath || f.name;

// 最小 FITS 头解析：只取关键字值
function parseValue(s) {
  s = s.trimStart();
  if (s.startsWith("'")) {
    let out = "", i = 1;
    while (i < s.length) {
      if (s[i] === "'") { if (s[i + 1] === "'") { out += "'"; i += 2; continue; } break; }
      out += s[i++];
    }
    return out.trimEnd();
  }
  const v = s.split("/")[0].trim();
  if (v === "T") return true;
  if (v === "F") return false;
  const n = Number(v);
  return Number.isNaN(n) ? v : n;
}
export function readHeader(buf) {
  const u8 = new Uint8Array(buf);
  if (u8.length < 80 || String.fromCharCode(...u8.subarray(0, 6)) !== "SIMPLE") throw new Error("not FITS");
  const hdr = {};
  for (let off = 0; off + 80 <= u8.length; off += 80) {
    const card = String.fromCharCode.apply(null, u8.subarray(off, off + 80));
    const key = card.slice(0, 8).trim();
    if (key === "END") return hdr;
    if (card[8] === "=" && !(key in hdr)) hdr[key] = parseValue(card.slice(10));
  }
  return hdr;
}

function classifyFallback(name, hdr) {
  const t = String(hdr?.IMAGETYP ?? hdr?.FRAME ?? hdr?.FRAMETYP ?? "").toLowerCase();
  const s = t || name.toLowerCase();
  if (/bias|offset|zero/.test(s)) return "bias";
  if (/dark/.test(s)) return "dark";
  if (/flat/.test(s)) return "flat";
  return "light";
}

let kernelClassify = null;
const ready = import("../core.js").then((m) => { if (typeof m.classify === "function") kernelClassify = m.classify; }).catch(() => {});

const KEY = { light: "lights", dark: "darks", flat: "flats", bias: "biases" };

// 返回 { groups, meta, ignored, unreadable }
export async function scan(files, onProgress = () => {}) {
  await ready;
  const fits = files.filter((f) => isFrame(f.name));
  const groups = { lights: [], darks: [], flats: [], biases: [] };
  const meta = { exposure: { light: 0, dark: 0, flat: 0, bias: 0 }, object: "", bytes: 0, camera: "", exptime: {} };
  let unreadable = 0;
  const objects = {};
  for (let i = 0; i < fits.length; i++) {
    const f = fits[i];
    if (i % 8 === 0) onProgress(i, fits.length);
    let hdr = {};
    if (isFits(f.name)) try { hdr = readHeader(await f.slice(0, 2880 * 6).arrayBuffer()); } catch { unreadable++; }
    const path = relPath(f);
    let kind = "light";
    try { kind = (kernelClassify || classifyFallback)(path, hdr); } catch { kind = classifyFallback(path, hdr); }
    if (!KEY[kind]) kind = classifyFallback(path, hdr);
    groups[KEY[kind]].push({ name: f.name, file: f });
    const exp = +(hdr.EXPTIME ?? hdr.EXPOSURE ?? 0) || 0;
    meta.exposure[kind] += exp;
    meta.exptime[f.name] = exp;
    meta.bytes += f.size;
    if (kind === "light") {
      if (hdr.OBJECT) objects[hdr.OBJECT] = (objects[hdr.OBJECT] || 0) + 1;
      if (!meta.camera && hdr.INSTRUME) meta.camera = String(hdr.INSTRUME);
    }
  }
  onProgress(fits.length, fits.length);
  for (const k in groups) groups[k].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  meta.object = Object.entries(objects).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  return { groups, meta, total: fits.length, ignored: files.length - fits.length, unreadable };
}
