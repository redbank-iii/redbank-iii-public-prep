# 红岸观测网 API（v0.1）

服务：`node server/index.mjs`（零依赖，Node ≥ 20）。同一个进程提供页面（`public/`）、JSON API（`/api`）和 IVOA SIA2（`/sia2`）。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8787 | 端口 |
| `HOST` | 127.0.0.1 | 监听地址；对外服务时改成 0.0.0.0 并放在 HTTPS 反向代理后面 |
| `RB_DATA` | `./var` | 数据目录：`db.json` + `files/<数据集>/data.fits、preview.jpg` |
| `RB_PUBLIC_URL` | 请求的 Host | 对外地址，用于 `access_url` |

所有响应都是 JSON（下载和 VOTable 除外），错误为 `{ "error": "人话说明" }`。GET 允许跨域。

## 令牌

没有账号体系，用**令牌**表示身份。令牌只在创建时返回一次，服务器只存 SHA-256 哈希。

| 令牌 | 何时得到 | 用途 |
|---|---|---|
| 站点令牌 | `POST /api/stations` | 以站点名义上传、加入任务、提交测光；取本站保护期内的数据；删除本站数据 |
| 任务令牌 | `POST /api/campaigns` | 取本任务保护期内的全部数据 |
| 上传令牌 | `POST /api/datasets` | 上传该数据集的文件；取、删该数据集 |

请求头 `X-Access-Token`（取数据、删除）或 `X-Upload-Token`（上传）。下载链接也可以带 `?token=`。

## 站点

- `GET /api/stations` → 站点列表。坐标公开到 0.1°。
- `GET /api/stations/:id` → 站点详情 + 数据集数 + 参与的任务。
- `POST /api/stations` → `{ station, token }`

```json
{ "name": "崇礼 1 号", "operator": "…", "lat": 40.96, "lon": 115.28, "elevation_m": 1600, "bortle": 3, "kind": "fixed|mobile|remote",
  "instrument": { "aperture_mm": 102, "focal_mm": 500, "camera": "IMX585", "pixel_um": 2.9, "mono": true, "filters": ["R"], "mount": "AZ-GTi", "radio": "" },
  "open_for_campaigns": true }
```

## 任务

- `GET /api/campaigns` → 列表（含 `n_stations`、`n_datasets`、`n_measurements`、`exposure_hours`）。
- `GET /api/campaigns/:id` → 详情 + `coverage`（每份数据的站点和起止 MJD）+ `measurements` + `datasets`。
- `POST /api/campaigns` → `{ campaign, token }`。`kind` ∈ `variable | transit | transient | survey | wide`；`ra`/`dec` 可以是度或 `hh:mm:ss` / `±dd:mm:ss`；`protection_days` 0–365，`transient` 强制为 0。
- `POST /api/campaigns/:id/join` `{ station_id, station_token }`
- `POST /api/campaigns/:id/measurements` `{ station_id, station_token, points: [{ mjd | jd | time, mag, err?, filter?, comp?, check?, dataset_id? }] }` → `{ added }`。一次最多 20000 点。
- `GET /api/campaigns/:id/lightcurve.csv` → `mjd,jd,utc,mag,err,filter,station,comp,check`

## 数据集（两步上传）

1. `POST /api/datasets` → `{ id, upload_token, put_fits, put_preview }`

```json
{ "station_id": "st_…", "station_token": "…", "campaign_id": "cp_…",
  "contributor": "署名", "license": "CC-BY-4.0|CC0-1.0", "protection_days": 0, "note": "", "app": "0hao-app", "report": { } }
```
   给任务交数据必须以站点名义；保护期跟随任务。个人数据自选 0–365 天。

2. `PUT /api/datasets/:id/fits`（请求体 = FITS 文件，≤ 4 GB，头 `X-Upload-Token`）→ 服务器读 FITS 头，填 ObsCore 字段，算出 `release_date` = 观测结束 + 保护期。
3. 可选 `PUT /api/datasets/:id/preview`（JPEG，≤ 20 MB）。

- `GET /api/datasets?ra=&dec=&radius=&object=&station=&campaign=&since=&until=&mjd_min=&mjd_max=&limit=` → `{ total, datasets }`
- `GET /api/datasets/:id` → 元数据（始终公开）、`data_rights`（`public | proprietary`）、`access_url`、`preview_url`、FITS 头。
- `GET /api/datasets/:id/fits`、`/preview` → 文件；保护期内要令牌，否则 403。
- `DELETE /api/datasets/:id` → 上传者或站点可删，连带删除关联测光点和文件。
- `GET /api/obscore?…`（参数同上）→ ObsCore 行（JSON）。

## IVOA SIA2

- `GET /sia2/query`（或 `/sia2`）：`POS=CIRCLE ra dec r`、`TIME=mjd1 mjd2`、`BAND=m1 m2`（米）、`TARGET=`、`COLLECTION=campaign/<id>`、`MAXREC=`。返回 VOTable 1.4，列为 ObsCore 1.1 + `rb_*` 扩展列。
- `GET /sia2/capabilities`：VOSI 能力描述。
- 已用 PyVO 1.x 实测（`SIA2Service(…, check_baseurl=True/False)` 都能用）。

## 其他

- `GET /api/health`、`GET /api/stats`
