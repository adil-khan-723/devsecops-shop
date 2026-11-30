"""The contract's one error format (api/openapi.yaml, Error):
    {"error": {"code": "NOT_FOUND", "message": "...", "requestId": "..."}}
"""

from __future__ import annotations

from fastapi.responses import JSONResponse

from app.log import request_id_var


class ApiError(Exception):
    """Raise anywhere while handling a request; becomes an Error response."""

    def __init__(self, status: int, code: str, message: str, headers: dict[str, str] | None = None) -> None:
        super().__init__(message)
        self.status, self.code, self.message, self.headers = status, code, message, headers or {}


def error_response(status: int, code: str, message: str, headers: dict[str, str] | None = None) -> JSONResponse:
    body = {"error": {"code": code, "message": message, "requestId": request_id_var.get() or ""}}
    return JSONResponse(body, status_code=status, headers=headers)
