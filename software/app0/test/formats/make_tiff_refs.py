"""用 tifffile 读 astro-trial 里的真实 TIFF 主校准帧（只读）作参考。
用法：astro-trial/envs/formats/bin/python -I test/formats/make_tiff_refs.py
输出：test/out/formats-ref/tiff/<文件名>.json + .f32（平面顺序 c,y,x）
"""
import json, os, glob
import numpy as np, tifffile

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(os.path.dirname(here))
src = os.path.join(os.path.dirname(root), "astro-trial", "data", "Everything_Open_2026_Siril_Tutorial", "Narrowband")
dst = os.path.join(root, "test", "out", "formats-ref", "tiff")
os.makedirs(dst, exist_ok=True)
for f in sorted(glob.glob(os.path.join(src, "*", "*.tif"))):
    name = os.path.basename(f)
    with tifffile.TiffFile(f) as t:
        p = t.pages[0]
        a = p.asarray()
        info = {"path": f, "dtype": str(a.dtype), "shape": list(a.shape), "compression": int(p.compression), "predictor": int(p.predictor),
                "photometric": int(p.photometric), "planar": int(p.planarconfig), "description": (p.description or "")[:400]}
    a = a.astype(np.float32)
    if a.ndim == 3 and a.shape[-1] in (3, 4):
        a = np.moveaxis(a[..., :3], -1, 0)
    a.astype("<f4").tofile(os.path.join(dst, name + ".f32"))
    json.dump(info, open(os.path.join(dst, name + ".json"), "w"), indent=1)
    print(name, {k: v for k, v in info.items() if k != "description"})
