# syntax=docker/dockerfile:1
# Solo para medir: la imagen publicada con las dos clases del parche compiladas.
ARG BASE
FROM ${BASE}
USER root
COPY *.java /tmp/m/
RUN set -eu; \
    war="$(find / -name 'openmrs.war' -not -path '/proc/*' | head -1)"; echo "war=$war"; test -f "$war"; \
    owner="$(stat -c %u:%g "$war")"; mode="$(stat -c %a "$war")"; \
    cd /tmp/m; jar xf "$war" WEB-INF/lib; \
    api="$(ls WEB-INF/lib/openmrs-api-2*.jar)"; echo "api=$api"; \
    mkdir out; javac -nowarn -proc:none --release 8 -cp 'WEB-INF/lib/*' -d out *.java; \
    (cd out && jar uf "../$api" org); \
    jar u0f "$war" "$api"; \
    chown "$owner" "$war"; chmod "$mode" "$war"; \
    echo "clases=$(jar tf "$api" | grep -c NonInitializingBeanContainer)"
USER 1001
