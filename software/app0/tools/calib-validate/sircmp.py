import sys, json, warnings; warnings.filterwarnings('ignore')
import numpy as np
from astropy.io import fits
from astropy.stats import mad_std
ours=fits.getdata(sys.argv[1]).astype(np.float64)
s=fits.getdata(sys.argv[2]).astype(np.float64)
hs=fits.getheader(sys.argv[2])
H,W=ours.shape
best=None
for flip in (False, True):
    t=s[::-1] if flip else s
    c=np.corrcoef(ours[16:-16:7,16:-16:7].ravel(), t[16:-16:7,16:-16:7].ravel())[0,1]
    if best is None or c>best[0]: best=(c,flip)
t=s[::-1] if best[1] else s
res={'flip':best[1],'corr':best[0],'channels':[]}
for dy in (0,1):
  for dx in (0,1):
    a=ours[16+dy:H-16:2, 16+dx:W-16:2]; b=t[16+dy:H-16:2, 16+dx:W-16:2]
    k=np.median(a[np.abs(b)>0]/b[np.abs(b)>0]) if False else np.sum(a*b)/np.sum(b*b)
    m=np.isfinite(a)&np.isfinite(b)
    k=np.median(a[m&(b>np.percentile(b,60))]/b[m&(b>np.percentile(b,60))])
    d=a-k*b
    n=a[:, ::1]; sig=1.4826*np.median(np.abs(np.diff(n,axis=1)-np.median(np.diff(n,axis=1))))/np.sqrt(2)
    res['channels'].append({'pos':[dy,dx],'scale':float(k),'median_diff':float(np.median(d)),'robust_sigma_diff':float(mad_std(d)),'p99_abs':float(np.percentile(np.abs(d),99)),'pixel_sigma':float(sig),'frac_gt_1sigma':float(np.mean(np.abs(d)>sig))})
print(json.dumps(res,indent=1))
