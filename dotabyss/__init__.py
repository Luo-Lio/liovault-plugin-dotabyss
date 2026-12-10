"""DOTABYSS 模块的开发期私有包。"""

from .catalog import BundleRecord, Catalog, Location, parse_catalog
from .module import (
    OFFICIAL_CDN,
    SOURCE_MODE,
    SOURCE_MODE_OFFICIAL,
    SOURCE_MODES,
    DotabyssModule,
    load_local_snapshot,
)

__all__ = [
    "BundleRecord",
    "Catalog",
    "DotabyssModule",
    "Location",
    "OFFICIAL_CDN",
    "SOURCE_MODE",
    "SOURCE_MODE_OFFICIAL",
    "SOURCE_MODES",
    "load_local_snapshot",
    "parse_catalog",
]
