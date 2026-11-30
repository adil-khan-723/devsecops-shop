"""JSON logs, one object per line on stdout, with the same field names as the
other services: ts, level, service, msg, request_id, user_id, ...

request_id and user_id are kept in context variables: set once per request by
the middleware / the auth check, and added to every line logged while handling
that request, from any function, without passing them around.
"""

from __future__ import annotations

import json
import logging
import sys
import traceback
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

from app.tracing import current_ids

request_id_var: ContextVar[str | None] = ContextVar("request_id", default=None)
user_id_var: ContextVar[str | None] = ContextVar("user_id", default=None)

_LEVELS = {"debug": logging.DEBUG, "info": logging.INFO, "warn": logging.WARNING, "error": logging.ERROR}
_NAMES = {logging.DEBUG: "debug", logging.INFO: "info", logging.WARNING: "warn", logging.ERROR: "error", logging.CRITICAL: "error"}


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        line: dict[str, Any] = {
            "level": _NAMES.get(record.levelno, "info"),
            "ts": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "service": "orders",
        }
        if (rid := request_id_var.get()) is not None:
            line["request_id"] = rid
        if (uid := user_id_var.get()) is not None:
            line["user_id"] = uid
        if (ids := current_ids()) is not None:  # a log line leads straight to its trace
            line["trace_id"], line["span_id"] = ids
        if record.name not in ("orders", "root"):
            line["logger"] = record.name  # e.g. "uvicorn.error", "psycopg.pool"
        line.update(getattr(record, "fields", {}))
        if record.exc_info and record.exc_info[1] is not None:
            err = record.exc_info[1]
            line["err"] = {
                "type": type(err).__name__,
                "message": str(err),
                "stack": "".join(traceback.format_exception(err)),
            }
        line["msg"] = record.getMessage()
        return json.dumps(line, default=str)


class Log:
    """log.info("request", route=..., status=...): message + fields, like pino."""

    def __init__(self, logger: logging.Logger) -> None:
        self._logger = logger

    def _log(self, level: int, msg: str, exc: BaseException | None, fields: dict[str, Any]) -> None:
        if self._logger.isEnabledFor(level):
            self._logger.log(level, msg, extra={"fields": fields}, exc_info=exc)

    def debug(self, msg: str, **fields: Any) -> None:
        self._log(logging.DEBUG, msg, None, fields)

    def info(self, msg: str, **fields: Any) -> None:
        self._log(logging.INFO, msg, None, fields)

    def warn(self, msg: str, **fields: Any) -> None:
        self._log(logging.WARNING, msg, None, fields)

    def error(self, msg: str, exc: BaseException | None = None, **fields: Any) -> None:
        self._log(logging.ERROR, msg, exc, fields)


def setup_logging(level: str, stream: Any = None) -> Log:
    """Sends ALL logging (ours, uvicorn's, psycopg's) through the JSON formatter."""
    handler = logging.StreamHandler(stream or sys.stdout)
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(_LEVELS[level])
    # uvicorn's own access log is off (we write one line per request ourselves);
    # its error logger is kept, as JSON.
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        logging.getLogger(name).handlers[:] = []
        logging.getLogger(name).propagate = True
    # The HTTP client logs every outbound request at INFO; our spans and
    # warnings already cover those calls, so only its warnings get through.
    for name in ("httpx2", "httpcore2"):
        logging.getLogger(name).setLevel(logging.WARNING)
    return Log(logging.getLogger("orders"))
