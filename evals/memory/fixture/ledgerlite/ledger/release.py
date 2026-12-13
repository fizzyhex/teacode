"""`ledger release --check`: are the version files and the changelog consistent?"""
import os
import re

from . import config


class ReleaseError(Exception):
    pass


def _read(*parts):
    with open(os.path.join(config.ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def versions():
    pyproject = re.search(r'^version\s*=\s*"([^"]+)"', _read("pyproject.toml"), re.M)
    init = re.search(r'^__version__\s*=\s*"([^"]+)"', _read("ledger", "__init__.py"), re.M)
    return (pyproject.group(1) if pyproject else None, init.group(1) if init else None)


def check():
    in_pyproject, in_init = versions()
    if in_pyproject != in_init:
        raise ReleaseError("version mismatch: pyproject.toml has %s, ledger/__init__.py has %s" % (in_pyproject, in_init))
    changelog = _read("CHANGELOG.md")
    if not re.search(r"^## %s\b" % re.escape(in_pyproject), changelog, re.M):
        raise ReleaseError("CHANGELOG.md has no entry for %s" % in_pyproject)
    return in_pyproject
