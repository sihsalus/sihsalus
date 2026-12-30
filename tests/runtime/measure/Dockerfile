# syntax=docker/dockerfile:1
# Solo para medir: la imagen publicada con la clase del parche compilada.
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
    jar xf "$api" applicationContext-service.xml; \
    sed -i 's#^\t<bean class="org.openmrs.api.impl.GlobalLocaleList" id="globalLocaleList"/>#&\n\t<bean class="org.openmrs.api.context.ServiceTypeDeclarer"/>#' applicationContext-service.xml; \
    test "$(grep -c ServiceTypeDeclarer applicationContext-service.xml)" = 1; \
    jar uf "$api" applicationContext-service.xml; \
    jar u0f "$war" "$api"; \
    chown "$owner" "$war"; chmod "$mode" "$war"; \
    echo "clases=$(jar tf "$api" | grep -c ServiceTypeDeclarer)"
USER 1001
