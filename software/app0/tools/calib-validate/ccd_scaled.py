import glob, sys, warnings, json
warnings.filterwarnings('ignore')
import numpy as np
from astropy.io import fits
from astropy.nddata import CCDData
import astropy.units as u
import ccdproc
from astropy.stats import mad_std
import os; D=os.environ.get('CALIB_DIR', 'scratch/calcheck/scaled/')
rd=lambda p: CCDData(fits.getdata(p).astype(np.float32), unit='adu')
comb=lambda L, **k: ccdproc.combine(L, method='average', sigma_clip=True, sigma_clip_low_thresh=3, sigma_clip_high_thresh=3, sigma_clip_func=np.ma.median, sigma_clip_dev_func=mad_std, mem_limit=8e9, **k)
mbias=comb([rd(p) for p in sorted(glob.glob(D+'biases__*'))])
mdark=ccdproc.subtract_bias(comb([rd(p) for p in sorted(glob.glob(D+'darks__*'))]), mbias)  # 暗电流（已减偏置）
flats=[ccdproc.subtract_bias(rd(p), mbias) for p in sorted(glob.glob(D+'flats__*'))]
f=np.asarray(comb(flats, scale=lambda a: 1/np.ma.median(a)).data, dtype=np.float64)
H,W=f.shape; my=(H>>3)&~1; mx=(W>>3)&~1
for dy in (0,1):
    for dx in (0,1):
        f[dy::2,dx::2]/=np.median(f[dy+my:H-my:6, dx+mx:W-mx:6])
L=ccdproc.subtract_bias(rd(sorted(glob.glob(D+'NGC*'))[0]), mbias)
cal=ccdproc.subtract_dark(L, mdark, dark_exposure=600*u.s, data_exposure=300*u.s, scale=True)
cal=ccdproc.flat_correct(cal, CCDData(f.astype(np.float32), unit=u.dimensionless_unscaled), norm_value=1.0)
c=np.asarray(cal.data, dtype=np.float64)
ours=fits.getdata(sys.argv[1]).astype(np.float64)
d=(ours-c)[16:-16,16:-16]
n=c[16:-16:2,16:-16:2]; sig=1.4826*np.median(np.abs(np.diff(n,axis=1)-np.median(np.diff(n,axis=1))))/np.sqrt(2)
print(json.dumps({'median_diff':float(np.median(d)),'robust_sigma_diff':float(mad_std(d)),'p99_abs':float(np.percentile(np.abs(d),99)),'light_pixel_sigma':float(sig),'frac_gt_1sigma':float(np.mean(np.abs(d)>sig))},indent=1))
