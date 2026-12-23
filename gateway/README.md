# Gateway SIHSALUS

Nginx sirve frontend, OpenMRS y servicios opcionales desde el mismo origen.
Las rutas y políticas son compartidas por HTTP y HTTPS.

## Fuentes de configuración

| Archivo | Responsabilidad |
| --- | --- |
| `nginx.conf` | Procesos, logs y compresión |
| `templates/http.conf.template` | Listener HTTP |
| `templates/https.conf.template` | Listener HTTPS, certificados, cookies TLS y challenge ACME |
| `templates/includes/maps.conf.template` | CSP, esquema reenviado y ACL por dirección de conexión |
| `templates/includes/routes.conf.template` | Rutas, upstreams y contingencias |
| `security-headers.conf` | Cabeceras comunes; HSTS y Permissions-Policy solo en conexiones HTTPS |
| `docker-entrypoint.sh` | Selección del listener y espera inicial de certificados |
| `watch-certs.sh` | Recarga tras la señal de Certbot |

El entrypoint copia las plantillas seleccionadas a `/etc/nginx/templates`.
El `envsubst` de la imagen oficial genera `conf.d/default.conf` y los includes
bajo `conf.d/includes/`. Las plantillas compartidas se editan una sola vez.
La instalación, confianza y renovación están en el
[runbook HTTPS](../docs/operations/https.md).

## Contratos de las rutas

- `/health` responde desde Nginx; `/startup` y `/ready` consultan OpenMRS.
  Los upstreams usan Docker DNS al solicitarse, por lo que el gateway puede
  arrancar aunque el nombre del backend todavía no exista.
- `/openmrs/spa/` elimina su prefijo hacia el frontend. OpenMRS y Grafana
  conservan sus prefijos, incluidas las conexiones WebSocket y SSE.
- `/ayuda/` resuelve `docs` de forma diferida, adapta sus redirects y devuelve
  una contingencia 503 si falta, sin bloquear la aplicación.
- `/services/fua-generator/` conserva el comportamiento desplegado: todas sus
  subrutas y consultas se envían a `/` del generador, manteniendo el método.
  Los errores HTTP del generador se transmiten; si falla la conexión o DNS,
  el gateway devuelve JSON con estado 503. La ruta se comparte por HTTP/HTTPS.
  `/services/fua-generator/health` también consulta `/`: su 200 no demuestra
  que exista una sonda de salud. Cambiar este contrato requiere otro PR.
- `/openmrs/ws/FUAFormat` y sus subrutas conservan estado y cuerpo HTTP del
  módulo OpenMRS, incluido el 422 de validación. Solo los fallos de conexión/DNS
  generan un 503 JSON; estas llamadas no muestran la página HTML de arranque.
  OpenMRS mantiene la autenticación y sus privilegios. Un diagnóstico por campo
  requiere también las correcciones del generador y del módulo FUA.
- Imaging permanece cerrado hasta cargar su override de autorización.
- Grafana exige una red privada admitida y una coincidencia en
  `GRAFANA_NETWORK_ALLOWLIST`. Esta política adicional usa la dirección de la
  conexión, nunca `X-Real-IP` ni `X-Forwarded-For`. Vacía o ausente, devuelve
  403 tanto en `/grafana` como en `/grafana/` antes de redirigir o hacer proxy.
  El listener HTTP de una instalación HTTPS sigue redirigiendo a HTTPS;
  la comprobación de acceso se aplica en el listener que sirve la aplicación.
  Su configuración y migración están en el [runbook de Grafana](../docs/operations/grafana-lan.md).
- `POST /_sihsalus/clinical-activity` devuelve 204. Su log contiene únicamente
  un timestamp para la [política de apagado](../docs/operations/safe-poweroff.md);
  no agregar IP, cookies, rutas, cuerpos ni otros identificadores.
- Solo `/openmrs/spa/` puede usar la cámara (fotos de pacientes y adjuntos), abrir
  documentos `blob:` en un marco (impresión de PDF) y mostrar imágenes `blob:`
  (vista previa DICOM). Micrófono y ubicación siguen cerrados en todas las rutas.

Las ubicaciones con un `add_header` propio vuelven a incluir
`security-headers.conf`, conforme a la
[herencia de Nginx](https://nginx.org/en/docs/http/ngx_http_headers_module.html#add_header).
La página de contingencia usa CSS local para conservar su estilo con CSP activa.

## Salud durante el arranque

`/health` solo comprueba Nginx. `/startup` acepta que OpenMRS responda aunque
siga en Initial Setup o cargando metadata. `/ready` consulta
`/openmrs/health/started` y responde 200 cuando termina la inicialización.
Por eso `/startup` puede responder 200 mientras `/ready` sigue en 503.

```sh
curl -i http://localhost/health
curl -i http://localhost/startup
curl -i http://localhost/ready
docker compose logs --tail 100 backend
```

En HTTPS, usar el dominio y la CA confiable del establecimiento. Revisar también
la finalización de Initializer y el estado de los módulos según el
[checklist](../docs/operations/deploy-checklist.md); la salud HTTP no acredita
por sí sola la aceptación del contenido.

## Cabeceras y acceso

`FRAME_ANCESTORS` configura los orígenes adicionales que pueden embeber la
aplicación, separados por espacios. Las ACL de Imaging proceden de Compose.
`X-Real-IP` se conserva por compatibilidad con proxies; si falta se usa la
conexión. HTTP acepta `X-Forwarded-Proto` únicamente como `http` o `https`;
HTTPS reenvía su propio esquema. Estas cabeceras no prueban identidad: un proxy
anterior debe limpiar las cabeceras y aplicar su ACL de entrada.

## Migración

Se retiran `FUA_CONFIG` y `FUA_LOCATIONS`: no hacen falta para publicar el
perfil FUA. Elimina esas variables del entorno; si una instalación inyectaba
rutas propias, incorpora la configuración revisada en la plantilla de rutas.
Reconstruye el gateway conservando la composición efectiva del servidor.

## Pruebas

Desde la raíz, con Docker activo, Python 3 y OpenSSL 3:

```sh
python3 tests/gateway/routing.py
bash scripts/validate-compose.sh
```

Las pruebas usan el entrypoint real, certificados efímeros y upstreams
ficticios en redes separadas; sus puertos se publican solo en `127.0.0.1`.
Cubren Grafana permitido, no configurado, vacío y fuera del rango, sin confiar
en cabeceras reenviadas, además de conservar las rutas clínicas y de Imaging.
Eliminan sus contenedores y redes al terminar. `GATEWAY_TEST_IMAGE` permite
seleccionar otra imagen compatible; por defecto se prueba la base inmutable
del `gateway/Dockerfile`. `GATEWAY_CONFIG_DIR` permite seleccionar otra
carpeta con esta estructura de configuración.
