"""红岸观测网 Python 客户端（astroquery 风格）。

只用标准库；装了 astropy 时返回 astropy.table.Table，否则返回 dict 列表。
将来按 astroquery 的贡献规范并入 astroquery（astroquery.redbank），接口保持不变。

    from redbank import Redbank
    rb = Redbank("http://127.0.0.1:8787")
    tab = rb.query_region((97.64, 29.67), radius=0.5)   # 也可以给目标名："WASP-12"
    tab = rb.query_object("M42")
    path = rb.download(tab[0]["obs_id"])
    lc = rb.get_lightcurve("cp_xxx")                     # 任务的光变曲线
"""
from __future__ import annotations

import csv
import io
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

__all__ = ["Redbank", "RedbankError"]
__version__ = "0.1.0"

_UA = "redbank-python/" + __version__


class RedbankError(RuntimeError):
    pass


def _table(rows, columns=None):
    try:
        from astropy.table import Table
    except ImportError:
        return rows
    if not rows:
        return Table(names=columns or [])
    cols = columns or list(rows[0].keys())
    return Table(rows=[[r.get(c) for c in cols] for r in rows], names=cols)


class Redbank:
    def __init__(self, base_url: str = os.environ.get("REDBANK_URL", "http://127.0.0.1:8787"), token: str | None = None, timeout: float = 60):
        self.base = base_url.rstrip("/")
        self.token = token  # 站点 / 任务 / 上传令牌：取保护期内的数据时需要
        self.timeout = timeout

    # ---------- HTTP ----------
    def _get(self, path, params=None, raw=False):
        url = self.base + path + ("?" + urllib.parse.urlencode({k: v for k, v in (params or {}).items() if v is not None}) if params else "")
        req = urllib.request.Request(url, headers={"User-Agent": _UA, **({"X-Access-Token": self.token} if self.token else {})})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                body = r.read()
        except urllib.error.HTTPError as e:
            msg = e.read().decode("utf-8", "replace")
            try:
                msg = json.loads(msg).get("error", msg)
            except ValueError:
                pass
            raise RedbankError(f"HTTP {e.code}: {msg}") from None
        return body if raw else json.loads(body)

    # ---------- 检索 ----------
    def query_region(self, coordinates, radius=1.0, since=None, until=None, campaign=None):
        """锥形检索。coordinates: (ra, dec) 度 / astropy SkyCoord / 目标名（按名字匹配）。radius: 度或 astropy Quantity。"""
        if isinstance(coordinates, str):
            return self.query_object(coordinates, since=since, until=until, campaign=campaign)
        if hasattr(coordinates, "ra"):
            ra, dec = coordinates.icrs.ra.deg, coordinates.icrs.dec.deg
        else:
            ra, dec = coordinates
        if hasattr(radius, "to_value"):
            radius = radius.to_value("deg")
        return self._obscore(ra=ra, dec=dec, radius=radius, since=since, until=until, campaign=campaign)

    def query_object(self, name, since=None, until=None, campaign=None):
        return self._obscore(object=name, since=since, until=until, campaign=campaign)

    def query_criteria(self, **kw):
        """其他条件：station、campaign、mjd_min、mjd_max、since、until、object、ra/dec/radius。"""
        return self._obscore(**kw)

    def _obscore(self, **params):
        rows = self._get("/api/obscore", params)
        return _table(rows)

    def sia2_url(self, ra, dec, radius=0.5, time=None):
        """SIA2 查询地址（可直接给 PyVO / TOPCAT）。time: (mjd1, mjd2)。"""
        q = {"POS": f"CIRCLE {ra} {dec} {radius}"}
        if time:
            q["TIME"] = f"{time[0]} {time[1]}"
        return f"{self.base}/sia2/query?" + urllib.parse.urlencode(q)

    # ---------- 数据 ----------
    def get_dataset(self, obs_id):
        return self._get(f"/api/datasets/{urllib.parse.quote(obs_id)}")

    def download(self, obs_id, path=None, overwrite=False):
        """下载线性 FITS，返回本地路径。保护期内的数据需要构造时给 token。"""
        path = path or f"{obs_id}.fits"
        if os.path.exists(path) and not overwrite:
            return path
        data = self._get(f"/api/datasets/{urllib.parse.quote(obs_id)}/fits", raw=True)
        with open(path, "wb") as f:
            f.write(data)
        return path

    # ---------- 任务 ----------
    def list_campaigns(self):
        rows = self._get("/api/campaigns")
        return _table([{k: c.get(k) for k in ("id", "title", "kind", "target_name", "ra", "dec", "filter", "n_stations", "n_datasets", "n_measurements", "start", "end", "protection_days")} for c in rows])

    def get_campaign(self, campaign_id):
        return self._get(f"/api/campaigns/{urllib.parse.quote(campaign_id)}")

    def get_lightcurve(self, campaign_id):
        """任务的光变曲线：mjd, jd, utc, mag, err, filter, station, comp, check。"""
        text = self._get(f"/api/campaigns/{urllib.parse.quote(campaign_id)}/lightcurve.csv", raw=True).decode("utf-8")
        rows = list(csv.DictReader(io.StringIO(text)))
        for r in rows:
            for k in ("mjd", "jd", "mag", "err"):
                r[k] = float(r[k]) if r.get(k) not in (None, "") else None
        return _table(rows, ["mjd", "jd", "utc", "mag", "err", "filter", "station", "comp", "check"])

    def list_stations(self):
        return _table(self._get("/api/stations"))

    def stats(self):
        return self._get("/api/stats")
