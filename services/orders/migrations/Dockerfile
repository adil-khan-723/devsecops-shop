# checkov:skip=CKV_DOCKER_2:one-shot Job that runs to completion; nothing to health-check
FROM flyway/flyway:13.13.0-alpine@sha256:ebea270d71794bf0fd2bd4d0282dd12be324d0efc0a55a81c0f654180591c124 AS flyway

FROM eclipse-temurin:25-jre-alpine-3.24@sha256:69c2a26e9894016e274c880fa542956d005b3755f84db765145185e87405bd89

RUN apk upgrade --no-cache \
 && apk add --no-cache bash~5.3

COPY --from=flyway /flyway/flyway /flyway/flyway
COPY --from=flyway /flyway/lib/*.jar /flyway/lib/
COPY --from=flyway /flyway/lib/flyway/flyway-core-*.jar \
                   /flyway/lib/flyway/flyway-command*.jar \
                   /flyway/lib/flyway/flyway-verb-*.jar \
                   /flyway/lib/flyway/flyway-database-postgresql-*.jar \
                   /flyway/lib/flyway/
COPY --from=flyway /flyway/drivers/postgresql-*.jar /flyway/drivers/
COPY *.sql /flyway/sql/

ENV PATH="/flyway:${PATH}" \
    FLYWAY_LOCATIONS=filesystem:/flyway/sql \
    REDGATE_DISABLE_TELEMETRY=true

USER 65532:65532
ENTRYPOINT ["flyway"]
CMD ["migrate"]
