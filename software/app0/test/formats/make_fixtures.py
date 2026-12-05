"""生成格式测试样本 + 参考数据（astropy / tifffile 读出的像素；XISF、SER 按规范手写），供 test/formats/*.test.mjs 对照。
用法：astro-trial/envs/formats/bin/python -I test/formats/make_fixtures.py
输出：test/out/formats-fixtures/
  <name>.<ext>          样本
  <name>.ref.json       { w, h, nc, hdr: {...} }
  <name>.ref.f32        参考像素（小端 float32，平面顺序 c,y,x；行序与文件存储顺序一致）
"""
import json, os, struct, datetime
import numpy as np
from astropy.io import fits
import tifffile

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.dirname(os.path.dirname(here))
out = os.path.join(root, "test", "out", "formats-fixtures")
os.makedirs(out, exist_ok=True)
rng = np.random.default_rng(42)


def ref(name, arr, hdr=None):
    """arr: (h, w) 或 (c, h, w)"""
    a = np.asarray(arr, dtype=np.float32)
    if a.ndim == 2:
        a = a[None]
    a.astype("<f4").tofile(os.path.join(out, name + ".ref.f32"))
    json.dump({"nc": int(a.shape[0]), "h": int(a.shape[1]), "w": int(a.shape[2]), "hdr": hdr or {}},
              open(os.path.join(out, name + ".ref.json"), "w"), indent=1)


def starfield(h, w, nstars=60, bg=800.0, seed=0, shift=(0.0, 0.0)):
    r = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w]
    img = np.full((h, w), bg, np.float64) + 0.02 * xx
    rs = np.random.default_rng(1234)  # 星表固定，帧间只平移
    ys, xs = rs.uniform(10, h - 10, nstars), rs.uniform(10, w - 10, nstars)
    fl = rs.uniform(2000, 30000, nstars)
    for y, x, f in zip(ys + shift[0], xs + shift[1], fl):
        img += f * np.exp(-((yy - y) ** 2 + (xx - x) ** 2) / (2 * 1.6 ** 2))
    img = r.poisson(np.clip(img, 0, None)).astype(np.float64) + r.normal(0, 6, (h, w))
    return img


# ---------- TIFF ----------
mono16 = np.clip(starfield(120, 160), 0, 65535).astype(np.uint16)
tifffile.imwrite(os.path.join(out, "mono16.tif"), mono16)
ref("mono16", mono16)
tifffile.imwrite(os.path.join(out, "mono16_lzw.tif"), mono16, compression="lzw")
ref("mono16_lzw", mono16)
tifffile.imwrite(os.path.join(out, "mono16_zip_pred.tif"), mono16, compression="zlib", predictor=True)
ref("mono16_zip_pred", mono16)
tifffile.imwrite(os.path.join(out, "mono16_tiled_be.tif"), mono16, tile=(64, 64), byteorder=">")
ref("mono16_tiled_be", mono16)
tifffile.imwrite(os.path.join(out, "mono16_packbits.tif"), mono16, compression="packbits")
ref("mono16_packbits", mono16)
rgb16 = np.stack([mono16, (mono16 * 0.7).astype(np.uint16), (mono16 * 0.4).astype(np.uint16)], -1)
tifffile.imwrite(os.path.join(out, "rgb16.tif"), rgb16, photometric="rgb")
ref("rgb16", np.moveaxis(rgb16, -1, 0))
tifffile.imwrite(os.path.join(out, "rgb16_planar_zip.tif"), np.moveaxis(rgb16, -1, 0), photometric="rgb", planarconfig="separate", compression="zlib")
ref("rgb16_planar_zip", np.moveaxis(rgb16, -1, 0))
f32 = (mono16.astype(np.float32) / 65535.0)
tifffile.imwrite(os.path.join(out, "mono32f_pred3.tif"), f32, compression="zlib", predictor=3)
ref("mono32f_pred3", f32)
tifffile.imwrite(os.path.join(out, "mono8.tif"), (mono16 >> 8).astype(np.uint8))
ref("mono8", (mono16 >> 8).astype(np.uint8))

# ---------- XISF（按 XISF 1.0 规范手写，不依赖第三方 XISF 库） ----------
import zlib, base64, lz4.block

def xisf_write(name, planes, fmt="UInt16", codec=None, shuffle=False, fits_kw=None, props=None, storage="Planar",
               inline=False, cfa=None, color="Gray"):
    """planes: (c, h, w) numpy 数组"""
    c, h, w = planes.shape
    dt = {"UInt8": "<u1", "UInt16": "<u2", "UInt32": "<u4", "Float32": "<f4", "Float64": "<f8"}[fmt]
    arr = planes.astype(dt)
    raw = (arr if storage == "Planar" else np.moveaxis(arr, 0, -1)).tobytes()
    isz = np.dtype(dt).itemsize
    comp_attr = ""
    data = raw
    if codec:
        src = raw
        if shuffle:
            src = np.frombuffer(raw, np.uint8).reshape(-1, isz).T.copy().tobytes()
        data = zlib.compress(src, 6) if codec == "zlib" else lz4.block.compress(src, mode="high_compression" if codec == "lz4hc" else "default", store_size=False)
        comp_attr = f' compression="{codec}{"+sh" if shuffle else ""}:{len(raw)}{":" + str(isz) if shuffle else ""}"'
    kws = "".join(f'<FITSKeyword name="{k}" value="{v}" comment=""/>' for k, v in (fits_kw or {}).items())
    pr = "".join(f'<Property id="{k}" type="{t}" value="{v}"/>' for k, (t, v) in (props or {}).items())
    cf = f'<ColorFilterArray pattern="{cfa}" width="2" height="2"/>' if cfa else ""
    bounds = ' bounds="0:1"' if fmt.startswith("Float") else ""
    def header(pos):
        loc = "inline:base64" if inline else f"attachment:{pos}:{len(data)}"
        body = base64.b64encode(data).decode() if inline else ""
        return (f'<?xml version="1.0" encoding="UTF-8"?>\n<xisf version="1.0" xmlns="http://www.pixinsight.com/xisf">'
                f'<Image geometry="{w}:{h}:{c}" sampleFormat="{fmt}" colorSpace="{color}" pixelStorage="{storage}" location="{loc}"{comp_attr}{bounds}>'
                f'{kws}{pr}{cf}{body}</Image><Metadata><Property id="XISF:CreatorApplication" type="String" value="0hao-app test"/></Metadata></xisf>').encode()
    hd = header(0)
    pos = ((16 + len(hd) + 64 + 4095) // 4096) * 4096
    hd = header(pos)
    assert 16 + len(hd) <= pos
    blob = b"XISF0100" + struct.pack("<II", len(hd), 0) + hd
    if not inline:
        blob = blob.ljust(pos, b"\0") + data
    open(os.path.join(out, name + ".xisf"), "wb").write(blob)

kw = {"EXPTIME": "120.", "INSTRUME": "'ZWO ASI2600MM Pro'", "FILTER": "'Ha'", "GAIN": "100"}
d = mono16[None]
xisf_write("x_mono16", d, fits_kw=kw)
ref("x_mono16", mono16, {"EXPTIME": 120.0, "INSTRUME": "ZWO ASI2600MM Pro", "FILTER": "Ha", "GAIN": 100})
xisf_write("x_mono16_zlib_sh", d, codec="zlib", shuffle=True, fits_kw=kw)
ref("x_mono16_zlib_sh", mono16)
xisf_write("x_mono16_lz4", d, codec="lz4")
ref("x_mono16_lz4", mono16)
xisf_write("x_mono16_lz4hc_sh", d, codec="lz4hc", shuffle=True)
ref("x_mono16_lz4hc_sh", mono16)
rgbf = np.moveaxis(rgb16.astype(np.float32) / 65535, -1, 0)
xisf_write("x_rgb32f_zlib", rgbf, fmt="Float32", codec="zlib", color="RGB")
ref("x_rgb32f_zlib", rgbf)
xisf_write("x_rgb16_normal", np.moveaxis(rgb16, -1, 0), storage="Normal", color="RGB")
ref("x_rgb16_normal", np.moveaxis(rgb16, -1, 0))
xisf_write("x_cfa16_props_inline", d, inline=True, cfa="GRBG",
           props={"Instrument:ExposureTime": ("Float32", 30), "Instrument:Camera:Name": ("String", "ZWO ASI2600MC Pro"),
                  "Instrument:Telescope:FocalLength": ("Float32", 0.4), "Instrument:Sensor:Temperature": ("Float32", -10)})
ref("x_cfa16_props_inline", mono16, {"EXPTIME": 30, "INSTRUME": "ZWO ASI2600MC Pro", "FOCALLEN": 400, "CCD-TEMP": -10, "BAYERPAT": "GRBG"})

# ---------- fpack（astropy CompImageHDU，与 CFITSIO 相同的实现） ----------
def fz(name, data, **kw):
    hdr = fits.Header()
    hdr["EXPTIME"] = 60.0
    hdr["INSTRUME"] = "QHY268M"
    hdr["BAYERPAT"] = "RGGB"
    hdr["DATE-OBS"] = "2026-10-01T21:00:00"
    hdu = fits.CompImageHDU(data=data, header=hdr, **kw)
    fits.HDUList([fits.PrimaryHDU(), hdu]).writeto(os.path.join(out, name + ".fits.fz"), overwrite=True)
    back = fits.open(os.path.join(out, name + ".fits.fz"))[1].data
    ref(name, back, {"EXPTIME": 60.0, "INSTRUME": "QHY268M", "BAYERPAT": "RGGB"})

i16 = (mono16.astype(np.int32) - 32768).astype(np.int16)
fz("fz_rice_u16", mono16, compression_type="RICE_1")
fz("fz_rice_i16", i16, compression_type="RICE_1")
fz("fz_rice_i32", mono16.astype(np.int32) * 3 - 70000, compression_type="RICE_1")
fz("fz_rice_u8", (mono16 >> 8).astype(np.uint8), compression_type="RICE_1")
big = np.clip(starfield(300, 410, seed=3), 0, 65535).astype(np.uint16)
fz("fz_rice_u16_tiles", big, compression_type="RICE_1", tile_shape=(64, 100))
fz("fz_gzip1_u16", mono16, compression_type="GZIP_1")
fz("fz_gzip2_u16", mono16, compression_type="GZIP_2")
flt = (starfield(120, 160, seed=5) / 1000.0).astype(np.float32)
fz("fz_rice_f32_dither1", flt, compression_type="RICE_1", quantize_level=16, quantize_method=1, dither_seed=17)
fz("fz_rice_f32_dither2", np.where(flt < 0.85, 0, flt).astype(np.float32), compression_type="RICE_1", quantize_level=16, quantize_method=2, dither_seed=5)
fz("fz_rice_f32_nodither", flt, compression_type="RICE_1", quantize_level=16, quantize_method=-1)
fz("fz_gzip2_f32_lossless", flt, compression_type="GZIP_2", quantize_level=0.0)
cube = np.stack([mono16, mono16 // 2, mono16 // 3]).astype(np.uint16)
fz("fz_rice_rgb", cube, compression_type="RICE_1")
fz("fz_hcompress", mono16.astype(np.int16), compression_type="HCOMPRESS_1")
fz("fz_hcompress_u16_tiles_odd", big[:297, :403], compression_type="HCOMPRESS_1", tile_shape=(33, 403))
fz("fz_hcompress_scale4", mono16.astype(np.int16), compression_type="HCOMPRESS_1", hcomp_scale=4)
fz("fz_hcompress_f32", flt, compression_type="HCOMPRESS_1", quantize_level=16, quantize_method=1)

# ---------- SER（按 SER v3 规范手写） ----------
def ser(name, frames, color_id, depth, le_flag=1, big_endian_data=False, stamps=True):
    n, h, w = frames.shape[:3]
    nc = 3 if color_id in (100, 101) else 1
    head = b"LUCAM-RECORDER" + struct.pack("<iiiiiii", 0, color_id, le_flag, w, h, depth, n)
    head += b"0hao test".ljust(40, b"\0") + b"ZWO ASI224MC".ljust(40, b"\0") + b"C8 SCT".ljust(40, b"\0")
    t0 = datetime.datetime(2026, 9, 1, 22, 0, 0)
    ticks = int((t0 - datetime.datetime(1, 1, 1)).total_seconds() * 1e7)
    head += struct.pack("<qq", ticks, ticks)
    assert len(head) == 178
    if depth > 8:
        body = frames.astype(">u2" if big_endian_data else "<u2").tobytes()
    else:
        body = frames.astype(np.uint8).tobytes()
    tail = b"".join(struct.pack("<q", ticks + i * 100000) for i in range(n)) if stamps else b""
    open(os.path.join(out, name + ".ser"), "wb").write(head + body + tail)
    if nc == 3:
        arr = np.moveaxis(frames, -1, 1)  # n,c,h,w
        if color_id == 101:
            arr = arr[:, ::-1]
    else:
        arr = frames[:, None]
    for i in [0, n - 1]:
        ref(f"{name}_f{i}", arr[i])

vid = np.stack([np.clip(starfield(64, 80, nstars=5, seed=s, shift=(s * 0.5, s * 0.3)), 0, 4095) for s in range(6)]).astype(np.uint16)
ser("ser_mono12", vid, 0, 12, le_flag=0)                       # 常见：标志 0、数据小端
ser("ser_bayer16_le1", vid * 16, 8, 16, le_flag=1)             # RGGB，标志 1
ser("ser_mono12_be", vid, 0, 12, le_flag=0, big_endian_data=True)
ser("ser_mono8", (vid >> 4).astype(np.uint8), 0, 8)
rgbv = np.stack([vid, vid // 2, vid // 3], -1)
ser("ser_bgr8", (rgbv >> 4).astype(np.uint8), 101, 8, stamps=False)

# ---------- 合成 DNG 星场序列（CFA、无压缩），用于端到端流水线 ----------
def dng(name, cfa16, black=256, white=16383, exptime=30.0, iso=1600):
    extratags = [
        (271, "s", 0, "0hao", True),
        (272, "s", 0, "Synthetic DSLR", True),
        (50706, "B", 4, (1, 4, 0, 0), True),        # DNGVersion
        (50708, "s", 0, "0hao Synthetic DSLR", True),  # UniqueCameraModel
        (33421, "H", 2, (2, 2), True),              # CFARepeatPatternDim
        (33422, "B", 4, (0, 1, 1, 2), True),        # CFAPattern RGGB
        (50714, "H", 1, (black,), True),             # BlackLevel
        (50717, "H", 1, (white,), True),             # WhiteLevel
        (50829, "H", 4, (0, 0, cfa16.shape[0], cfa16.shape[1]), True),  # ActiveArea
    ]
    tifffile.imwrite(os.path.join(out, name + ".dng"), cfa16, photometric=32803,
                     extratags=extratags, subfiletype=0)

H, W = 400, 600
for k in range(4):
    sh = (k * 3.3, k * -2.1)
    r = starfield(H, W, nstars=120, bg=600, seed=10 + k, shift=sh)
    g = starfield(H, W, nstars=120, bg=900, seed=20 + k, shift=sh)
    b = starfield(H, W, nstars=120, bg=700, seed=30 + k, shift=sh)
    cfa = np.empty((H, W))
    cfa[0::2, 0::2] = r[0::2, 0::2]
    cfa[0::2, 1::2] = g[0::2, 1::2]
    cfa[1::2, 0::2] = g[1::2, 0::2]
    cfa[1::2, 1::2] = b[1::2, 1::2]
    cfa16 = np.clip(cfa + 256, 0, 16383).astype(np.uint16)
    dng(f"synth_light_{k}", cfa16)
    if k == 0:
        ref("synth_light_0", cfa16, {"BAYERPAT": "RGGB"})
print("fixtures in", out)
