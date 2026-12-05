"""用 PyAV（FFmpeg）读出 astro-trial 月面 AVI 的首帧与末帧作参考（只读原始数据）。
用法：astro-trial/envs/formats/bin/python -I test/formats/make_avi_refs.py
输出：test/out/formats-ref/avi/<文件名>.json（帧数、尺寸、编码）+ .f0.u8 / .fN.u8（灰度帧，自上而下）
"""
import json, os, glob
import av

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(os.path.dirname(here))
src = os.path.join(os.path.dirname(root), "astro-trial", "data", "Everything_Open_2026_Siril_Tutorial", "Moon - Video")
dst = os.path.join(root, "test", "out", "formats-ref", "avi")
os.makedirs(dst, exist_ok=True)
for f in sorted(glob.glob(os.path.join(src, "*.avi"))):
    name = os.path.basename(f)
    with av.open(f) as c:
        s = c.streams.video[0]
        # pal8：取调色板索引再查表（to_ndarray(format="gray") 会做亮度换算，有 ±1 舍入误差）
        def gray(fr):
            if fr.format.name == "pal8":
                idx, pal = fr.to_ndarray()
                return ((pal[:, 1].astype(int) + pal[:, 2] + pal[:, 3]) / 3).astype("u1")[idx]
            return fr.to_ndarray(format="gray")
        frames = [gray(fr) for fr in c.decode(s)]
        info = {"count": len(frames), "w": s.codec_context.width, "h": s.codec_context.height, "codec": s.codec_context.name, "pix_fmt": s.codec_context.pix_fmt}
    frames[0].tofile(os.path.join(dst, name + ".f0.u8"))
    frames[-1].tofile(os.path.join(dst, name + ".fN.u8"))
    json.dump(info, open(os.path.join(dst, name + ".json"), "w"))
    print(name, info)
