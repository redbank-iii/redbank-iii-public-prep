from __future__ import annotations

import warnings

import astropy.units as u
from astropy.coordinates import AltAz, SkyCoord, TETE
from astropy.time import Time

warnings.filterwarnings("ignore", module="astropy.coordinates")
warnings.filterwarnings("ignore", message=".*ERFA.*")


def j2000_to_jnow(ra_deg: float, dec_deg: float, t: Time) -> tuple[float, float]:
    c = SkyCoord(ra_deg * u.deg, dec_deg * u.deg).transform_to(TETE(obstime=t))
    return float(c.ra.hour), float(c.dec.deg)


def jnow_to_j2000(ra_h: float, dec_deg: float, t: Time) -> tuple[float, float]:
    c = SkyCoord(ra_h * u.hourangle, dec_deg * u.deg, frame=TETE(obstime=t)).icrs
    return float(c.ra.deg), float(c.dec.deg)


def sep_arcmin(ra1, dec1, ra2, dec2) -> float:
    return float(SkyCoord(ra1 * u.deg, dec1 * u.deg).separation(SkyCoord(ra2 * u.deg, dec2 * u.deg)).arcmin)


def altaz(ra_deg, dec_deg, t: Time, loc):
    c = SkyCoord(ra_deg * u.deg, dec_deg * u.deg).transform_to(AltAz(obstime=t, location=loc))
    return float(c.alt.deg), float(c.az.deg)


def airmass(alt_deg: float) -> float:
    import math
    z = math.radians(90 - alt_deg)
    if alt_deg <= 0:
        return 99.0
    return 1 / (math.cos(z) + 0.50572 * (6.07995 + 90 - z * 180 / math.pi) ** -1.6364)  # Kasten & Young
