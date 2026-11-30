"""IAM database authentication (DB_AUTH_MODE=iam, on AWS RDS).

No database password exists. For each new connection, a token is made: a URL
signed with the pod's own AWS credentials (EKS Pod Identity gives each service
account its own IAM role). Signing is local, with no network call; RDS checks
the signature with IAM. A token expires after 15 minutes and only works for this
user on this host. The role may only `rds-db:connect` as orders_app (Terraform).
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

from app.config import DbConfig


def rds_token_source(db: DbConfig) -> Callable[[], Awaitable[str]]:
    """A function that makes a fresh token on every call."""
    import botocore.session  # only in iam mode: the AWS SDK isn't needed (or wanted) locally

    # No credentials given: botocore finds them itself (Pod Identity's endpoint,
    # environment, ...), refreshes them before they expire, and caches them.
    client = botocore.session.get_session().create_client("rds", region_name=db.region)

    async def token() -> str:
        # botocore is synchronous (and may fetch fresh credentials over the
        # network), so it runs in a thread instead of blocking the event loop.
        return await asyncio.to_thread(client.generate_db_auth_token, DBHostname=db.host, Port=db.port, DBUsername=db.user)

    return token
