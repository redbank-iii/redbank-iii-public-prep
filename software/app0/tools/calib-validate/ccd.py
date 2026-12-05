# 用 Astropy ccdproc 对同一帧做校准，与 0号App 内核逐像素比较
import glob, sys, warnings, json
warnings.filterwarnings('ignore')
import numpy as np
from astropy.io import fits
from astropy.nddata import CCDData
import astropy.units as u
import ccdproc
from astropy.stats import mad_std
import os; D=os.environ.get('CALIB_DIR', 'test/full55/')
rd=lambda p: CCDData(fits.getdata(p).astype(np.float32), unit='adu')
bias_f=sorted(glob.glob(D+'biases__*')); dark_f=sorted(glob.glob(D+'darks__*')); flat_f=sorted(glob.glob(D+'flats__*'))
light=sorted(glob.glob(D+'NGC*'))[0]
comb=lambda L, **k: ccdproc.combine(L, method='average', sigma_clip=True, sigma_clip_low_thresh=3, sigma_clip_high_thresh=3, sigma_clip_func=np.ma.median, sigma_clip_dev_func=mad_std, mem_limit=8e9, **k)
mbias=comb([rd(p) for p in bias_f])
mdark=comb([rd(p) for p in dark_f])   # 同曝光：主暗场含偏置，直接减
flats=[ccdproc.subtract_bias(rd(p), mbias) for p in flat_f]
mflat=comb(flats, scale=lambda a: 1/np.ma.median(a))
f=np.asarray(mflat.data, dtype=np.float64)
# 按拜耳四个位置分别归一化（与内核相同的定义：中心 3/4 区域的中位数）
H,W=f.shape; my=(H>>3)&~1; mx=(W>>3)&~1
for dy in (0,1):
    for dx in (0,1):
        sub=f[dy+my:H-my:6, dx+mx:W-mx:6]
        f[dy::2,dx::2]/=np.median(sub)
mflatn=CCDData(f.astype(np.float32), unit=u.dimensionless_unscaled)
L=rd(light)
cal=ccdproc.subtract_dark(L, mdark, dark_exposure=300*u.s, data_exposure=300*u.s, scale=False)
cal=ccdproc.flat_correct(cal, mflatn, norm_value=1.0)
c=np.asarray(cal.data, dtype=np.float64)
np.save('ccd_cal.npy', c.astype(np.float32))
ours=fits.getdata(sys.argv[1]).astype(np.float64)
d=ours-c
core=(slice(16,H-16),slice(16,W-16))
dd=d[core]
# 亮场单像素噪声（同色相邻差 /√2）
n=c[core][::2,::2]; sig=1.4826*np.median(np.abs(np.diff(n,axis=1)-np.median(np.diff(n,axis=1))))/np.sqrt(2)
res={'median_diff':float(np.median(dd)),'robust_sigma_diff':float(mad_std(dd)),'p99_abs':float(np.percentile(np.abs(dd),99)),'p99.99_abs':float(np.percentile(np.abs(dd),99.99)),'max_abs':float(np.abs(dd).max()),'light_pixel_sigma':float(sig),'frac_gt_1sigma':float(np.mean(np.abs(dd)>sig)),'mean_level':float(np.median(c[core]))}
res['sigma_ratio']=res['robust_sigma_diff']/sig
print(json.dumps(res,indent=1))
