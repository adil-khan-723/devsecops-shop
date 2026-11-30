"""The real process: `python -m app` started, probed and stopped with SIGTERM,
exactly what `docker stop` and Kubernetes do."""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from conftest import REQUIRED_ENV

SERVICE_DIR = Path(__file__).resolve().parent.parent


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start(env: dict[str, str], *args: str) -> subprocess.Popen[str]:
    return subprocess.Popen(
        [sys.executable, "-m", "app", *args],
        cwd=SERVICE_DIR,
        # A minimal environment, so the test controls exactly what the service
        # sees. COVERAGE_* is passed on so coverage can follow the child process.
        env={"PATH": os.environ["PATH"], **{k: v for k, v in os.environ.items() if k.startswith("COVERAGE")}, **env},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def wait_until_listening(port: int, timeout: float = 10) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/healthz", timeout=1).close()
            return
        except OSError:
            time.sleep(0.1)
    raise AssertionError("service did not start")


def test_sigterm_drains_then_exits_0():
    port = free_port()
    # DB_PORT=1: no database. The service still starts (it doesn't wait for Postgres).
    proc = start({**REQUIRED_ENV, "PORT": str(port), "DB_PORT": "1", "SHUTDOWN_DRAIN_SECONDS": "1"})
    try:
        wait_until_listening(port)
        proc.send_signal(signal.SIGTERM)
        time.sleep(0.3)
        # During the drain it still answers, but says "not ready".
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/readyz", timeout=2)
            raise AssertionError("readyz should be 503 while draining")
        except urllib.error.HTTPError as err:
            assert err.code == 503
            err.close()
        out, _ = proc.communicate(timeout=15)
    finally:
        proc.kill()
    assert proc.returncode == 0, "exit 0, not 143 (stock uvicorn re-raises the signal)"
    msgs = [json.loads(line)["msg"] for line in out.splitlines() if line.startswith("{")]
    assert "started" in msgs
    assert msgs.index("shutdown signal received") < msgs.index("stopped cleanly")
    assert msgs[-1] == "stopped cleanly"


def test_bad_config_exits_1_with_a_clear_message():
    proc = start({**REQUIRED_ENV, "PORT": "abc"})
    _, err = proc.communicate(timeout=10)
    assert proc.returncode == 1
    assert err.strip() == 'orders: PORT must be 1-65535, got "abc"'


def test_healthcheck_subcommand():
    proc = start({"PORT": str(free_port())}, "healthcheck")
    proc.communicate(timeout=10)
    assert proc.returncode == 1, "nothing running there"
