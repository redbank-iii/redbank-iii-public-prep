from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import yaml
from astropy.coordinates import SkyCoord
import astropy.units as u

ROOT = Path(__file__).resolve().parents[1]


def load_yaml(p) -> dict:
    with open(p) as f:
        return yaml.safe_load(f)


@dataclass
class Target:
    raw: dict

    @property
    def name(self) -> str:
        return self.raw["name"]

    @property
    def coord(self) -> SkyCoord:
        return SkyCoord(self.raw["ra"], self.raw["dec"], unit=(u.hourangle, u.deg))

    def __getattr__(self, k):
        try:
            return self.raw[k]
        except KeyError as e:
            raise AttributeError(k) from e


def load_targets(p) -> list[Target]:
    return [Target(t) for t in load_yaml(p)["targets"]]
