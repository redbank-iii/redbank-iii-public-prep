"""用 rawpy（LibRaw 的 Python 绑定）为 test/out/raw-samples/ 里的相机 RAW 生成参考数据。
用法：<venv>/bin/python -I test/formats/make_raw_refs.py
输出：test/out/formats-ref/raw/<文件名>.json（尺寸、黑白电平、CFA）+ .u16（raw_image_visible，小端 uint16）
"""
import json, os, sys, glob
import numpy as np, rawpy

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(os.path.dirname(here))
src = os.path.join(root, "test", "out", "raw-samples")
dst = os.path.join(root, "test", "out", "formats-ref", "raw")
os.makedirs(dst, exist_ok=True)
for f in sorted(glob.glob(os.path.join(src, "*"))):
    if f.endswith((".txt", ".log", ".part")):
        continue
    name = os.path.basename(f)
    try:
        with rawpy.imread(f) as r:
            vis = r.raw_image_visible
            info = {
                "libraw": ".".join(map(str, rawpy.libraw_version)),
                "w": int(vis.shape[1]), "h": int(vis.shape[0]),
                "raw_w": int(r.raw_image.shape[1]), "raw_h": int(r.raw_image.shape[0]),
                "black_per_channel": [int(x) for x in r.black_level_per_channel],
                "white": int(r.white_level),
                "color_desc": r.color_desc.decode(),
                "raw_pattern": r.raw_pattern.tolist() if r.raw_pattern is not None else None,
                "raw_type": str(r.raw_type),
                "sizes": {k: int(getattr(r.sizes, k)) for k in ("top_margin", "left_margin", "width", "height", "flip")},
                "sum": int(vis.astype(np.int64).sum()),
            }
            vis.astype("<u2").tofile(os.path.join(dst, name + ".u16"))
    except Exception as e:
        info = {"error": str(e)}
    json.dump(info, open(os.path.join(dst, name + ".json"), "w"), indent=1)
    print(name, info.get("w"), info.get("h"), info.get("black_per_channel"), info.get("white"), info.get("raw_pattern"), info.get("error", ""))
