# checkov:skip=CKV_DOCKER_2:one-shot Job that runs to completion; nothing to health-check
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc

RUN apk upgrade --no-cache \
    && apk add --no-cache postgresql18-client~18.7

COPY bootstrap.sql /bootstrap/bootstrap.sql

USER 65532:65532

ENTRYPOINT ["psql"]

CMD ["--version"]
