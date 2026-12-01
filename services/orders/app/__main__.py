"""Entry point.
    python -m app               run the service
    python -m app healthcheck   check a running one: exit 0 = ready, 1 = not
                                (for Docker HEALTHCHECK: the image has no curl)
"""

from __future__ import annotations

import os
import sys
import urllib.request
from collections.abc import Mapping

from app.config import ConfigError, parse_port


def healthcheck(env: Mapping[str, str] = os.environ) -> int:
    """Calls /readyz on the local port. Only needs PORT: no secrets, and it
    doesn't load FastAPI, which it would otherwise do every 10 seconds."""
    try:
        port = parse_port(env)
        # Fixed scheme and host; port is an int from parse_port, so no file:// or other hosts.
        url = f"http://127.0.0.1:{port}/readyz"
        with urllib.request.urlopen(url, timeout=2) as resp:  # noqa: S310  # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected
            return 0 if resp.status == 200 else 1
    except (ConfigError, OSError):
        return 1


def main() -> int:
    if sys.argv[1:2] == ["healthcheck"]:
        return healthcheck()
    from app.server import run  # loaded only when actually running the service

    return run()


if __name__ == "__main__":
    sys.exit(main())
