# syntax=docker/dockerfile:1.3
FROM certbot/certbot:v5.12.1@sha256:413b8d8eecba42541b89c2e0fa9bcc858ac110447371a7f4fd79b789283344dc

RUN apk upgrade --no-cache && \
    apk --no-cache add \
    curl \
    tzdata && \
    cp /usr/share/zoneinfo/America/Lima /etc/localtime && \
    echo "America/Lima" > /etc/timezone

# Update the Python dependencies independently of Alpine packages. Keep the
# dependency check and remove the installer and its vendored runtime packages.
RUN python -m pip install --no-cache-dir --upgrade \
    urllib3==2.8.0 certifi==2026.10.19 uv==0.13.4 && \
    python -m pip check && python -m pip uninstall --yes pip

RUN mkdir -p /var/www/certbot/conf /etc/letsencrypt/live

COPY --chmod=0555 entrypoint.sh /certbot/entrypoint.sh

ENV CERT_ROOT_PATH=/etc/letsencrypt \
    CERTBOT_DATA_PATH=/var/www/certbot \
    CERT_RSA_KEY_SIZE=2048 \
    CERT_TEMP_CERT_DAYS=365 \
    CERT_NGINX_STARTUP_WAIT=10 \
    CERT_RENEWAL_INTERVAL=12h \
    CERT_PROFILE= \
    CERT_CONTACT_EMAIL= \
    SSL_STAGING=false \
    SSL_MODE=dev \
    CERT_WEB_DOMAINS=localhost,127.0.0.1 \
    CERT_ORG="Centro de Salud Santa Clotilde" \
    CERT_OU="sihsalus" \
    CERT_COUNTRY="PE" \
    CERT_STATE="Loreto" \
    CERT_LOCALITY="Maynas"

ENTRYPOINT [ "/certbot/entrypoint.sh" ]
