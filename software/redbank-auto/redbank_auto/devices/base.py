"""Device interfaces. Coordinates handed to mounts are JNow (apparent, equinox of date):
RA in hours, Dec in degrees. Everything above this layer works in J2000/ICRS."""
from __future__ import annotations

from abc import ABC, abstractmethod


class DeviceError(RuntimeError):
    """Recoverable device problem (timeout, disconnect, bad state)."""


class Mount(ABC):
    name = "mount"

    @abstractmethod
    def connect(self): ...

    @abstractmethod
    def disconnect(self): ...

    @abstractmethod
    def position(self) -> tuple[float, float]:
        """Current (ra_h, dec_deg) JNow as reported by the mount."""

    @abstractmethod
    def goto(self, ra_h: float, dec_deg: float, timeout: float): ...

    @abstractmethod
    def sync(self, ra_h: float, dec_deg: float) -> bool:
        """Tell the mount it points at (ra, dec). Returns False if the mount ignored it."""

    @abstractmethod
    def set_tracking(self, on: bool): ...

    @abstractmethod
    def tracking(self) -> bool: ...

    @abstractmethod
    def park(self, timeout: float): ...

    @abstractmethod
    def unpark(self): ...

    @abstractmethod
    def is_parked(self) -> bool: ...

    @abstractmethod
    def abort(self): ...


class Camera(ABC):
    name = "camera"

    @abstractmethod
    def connect(self): ...

    @abstractmethod
    def disconnect(self): ...

    @abstractmethod
    def expose(self, seconds: float, timeout: float) -> bytes:
        """Take a light frame and return it as FITS bytes."""

    @abstractmethod
    def abort(self): ...
