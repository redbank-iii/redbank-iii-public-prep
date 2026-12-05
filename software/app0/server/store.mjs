// 平台存储：一个 JSON 元数据库 + 每个数据集一个文件目录。零依赖。
// 规模到上千个数据集都没问题；再往上换 Postgres/DaCHS，接口（store 的方法）不变。
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";

export const newId = (prefix) => `${prefix}_${randomBytes(6).toString("hex")}`;
export const newToken = () => randomBytes(18).toString("base64url");
export const hashToken = (t) => createHash("sha256").update(String(t)).digest("hex");

const EMPTY = { version: 1, stations: [], campaigns: [], datasets: [], measurements: [] };

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, "db.json");
    this.filesDir = join(dir, "files");
    this.db = null;
    this.chain = Promise.resolve();
  }
  async open() {
    await mkdir(this.filesDir, { recursive: true });
    if (existsSync(this.file)) this.db = { ...EMPTY, ...JSON.parse(await readFile(this.file, "utf8")) };
    else { this.db = structuredClone(EMPTY); await this.flush(); }
    return this;
  }
  // 串行写盘：先写临时文件再改名，进程中途被杀也不会留下半个 db.json
  flush() {
    this.chain = this.chain.then(async () => {
      const tmp = this.file + ".tmp";
      await writeFile(tmp, JSON.stringify(this.db, null, 1));
      await rename(tmp, this.file);
    });
    return this.chain;
  }
  datasetDir(id) { return join(this.filesDir, id); }
  async removeDatasetFiles(id) { await rm(this.datasetDir(id), { recursive: true, force: true }); }

  get stations() { return this.db.stations; }
  get campaigns() { return this.db.campaigns; }
  get datasets() { return this.db.datasets; }
  get measurements() { return this.db.measurements; }
  station(id) { return this.db.stations.find((s) => s.id === id); }
  campaign(id) { return this.db.campaigns.find((c) => c.id === id); }
  dataset(id) { return this.db.datasets.find((d) => d.id === id); }
}
