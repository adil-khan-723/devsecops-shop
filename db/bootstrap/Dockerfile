# checkov:skip=CKV_DOCKER_2:one-shot Job that runs to completion; nothing to health-check
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

RUN apk upgrade --no-cache \
    && apk add --no-cache postgresql18-client~18.7

COPY bootstrap.sql /bootstrap/bootstrap.sql

USER 65532:65532

ENTRYPOINT ["psql"]

CMD ["--version"]
