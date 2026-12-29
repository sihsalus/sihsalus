# Autenticación periódica del runtime OpenMRS

El workflow independiente `OpenMRS runtime smoke` levanta una instalación nueva
con datos sintéticos y comprueba login/logout en Chromium. Se ejecuta cada día
a las 08:23 UTC (03:23 Perú) y manualmente desde Actions. No se activa en PR
ni forma parte de `PR Gate`.

## Qué comprueba

La matriz ejecuta dos casos separados: autenticación local y Keycloak. Ambos
usan el mismo digest del backend publicado, resuelto una sola vez por ejecución.
Frontend, gateway y Keycloak se construyen con la configuración del checkout;
el contexto de Keycloak está en `oauth/`.

1. Completar el arranque fresco con `fail_on_error` de Initializer.
2. Obtener HTTP 200 en `/startup` y `/ready` y comprobar que no hay pacientes.
3. Renderizar la SPA y verificar que la sesión REST anónima no está autenticada.
4. Iniciar sesión desde la UI, completar el cambio obligatorio de contraseña
   cuando corresponda y seleccionar la sede.
5. Llegar al inicio y comprobar la identidad autenticada en REST.
6. Cerrar sesión, verificar su invalidación y exigir login al volver al inicio.
7. Confirmar que la tabla de pacientes sigue vacía y retirar los recursos.

## Ejecución manual

Desde Actions, seleccionar `OpenMRS runtime smoke` y la rama a comprobar, o:

```bash
gh workflow run runtime-smoke.yml --repo sihsalus/sihsalus --ref main
```

Para comprobar un backend candidato ya publicado, añadir
`-f backend_digest=sha256:DIGEST_COMPLETO`. Sin ese parámetro se resuelve `latest`.
El digest es compartido por ambas variantes y se registra en la evidencia.
El checkout y el backend pueden corresponder a commits distintos; registrar el
resultado del digest candidato antes de promoverlo.

## Aislamiento y evidencia

La prueba completa exige un runner Linux efímero de GitHub y Docker local.
Valida el Compose efectivo antes del arranque, usa nombres y volúmenes propios,
expone solo `127.0.0.1:80` y genera credenciales nuevas por ejecución.
Tiene plazos por operación y un máximo de dos horas por variante.

Conserva siete días de identidades de imágenes, salud, resultado y logs depurados.
No publica contraseñas, cookies, tokens, configuración Docker completa ni estado
del navegador. La limpieza elimina sus contenedores, volúmenes y archivos privados.

Si falla el arranque, consulta el artefacto de la modalidad afectada. En
`health.log`, `ready=503` indica que OpenMRS todavía no estaba listo cuando
se hizo la comprobación. Si falla la conexión, `ready_curl_exit` identifica
el error de transporte. Cuando Initializer rechaza una fila CSV, consulta
`initializer-error.log` para encontrar la excepción y sus causas, incluso si
la tabla de esa fila desplazó el primer error de `services.log`.

Si la prueba falla, `gateway-problems.log` conserva las últimas 500 líneas en las
que el gateway respondió 502, 503 o 504, o avisó de un error, aunque ya no estén
en `services.log`. Sirve para saber qué petición quedó sin atender y cuándo.

`module-startup.log` conserva hasta 128 eventos de los callbacks de Core previos
al primer CSV rechazado, con la hora y el identificador del módulo. Incluye
también el primer aviso o error de arranque emitido por `ModuleFactory`,
`ModuleUtil` o `WebModuleUtil`, con su ubicación y hasta seis tipos de excepción.
Según el mensaje de Core, `moduleId` identifica el módulo, `moduleName` recoge
su nombre visible y `requires` enumera las dependencias ausentes.
Si `Context.checkCoreDataset` informa de un fallo al guardar privilegios antes
del primer error CSV, el extracto conserva el primer mensaje fijo
`Error while setting core privileges` con su hora y hasta seis tipos de
excepción. Los nombres de privilegios y los detalles de la excepción se omiten.
Si el smoke termina bien, conserva sólo los callbacks de finalización observados
para EMRAPI e Initializer. El Compose de prueba activa DEBUG en `ModuleUtil`.

Para validar aislamiento, rutas y redacción de logs sin iniciar contenedores:

```bash
python3 -B -m unittest discover -s tests/runtime -p 'test_*.py' -v
```

Requiere Python 3 y el plugin Compose. El smoke no acredita autorización de
Imaging/Grafana, cobertura de auditoría clínica ni restauración de una instalación
existente. Registrar la evidencia en el [checklist de despliegue](deploy-checklist.md).
