# Configuración y secretos

La validación está en `src/config/env.ts` (zod). El proceso no arranca si falta o sobra algo inseguro, y el error solo nombra variables, nunca valores. La plantilla es `.env.example`.

## Reglas al arrancar
- `NODE_ENV=production` exige `DATABASE_SSL=verify-full` (cadena y host validados; `DATABASE_CA_CERT_PATH` opcional para un bundle del proveedor) y `CORS_ALLOWED_ORIGINS`. Además prohíbe el proveedor `fake`.
- Llaves Wompi: el prefijo (`pub_test_`/`prv_test_`/`test_integrity_`/`test_events_` frente a `*_prod_*`) y el host (`sandbox.wompi.co` frente a `production.wompi.co`) deben coincidir con `WOMPI_ENV`. Las llaves de producción solo se aceptan con `NODE_ENV=production`.
- `dotenv` solo se carga fuera de producción.

## Secretos
| Secreto | Dónde vive | Nota |
|---|---|---|
| Llave Ed25519 de permisos | archivo montado (`ENTITLEMENT_SIGNING_KEY_PATH`) | Rotación: publicar la anterior en `ENTITLEMENT_PREVIOUS_JWKS_PATH` y cambiar `ENTITLEMENT_KEY_ID` |
| Llave pública del broker | archivo (`IDENTITY_BROKER_PUBLIC_KEY_PATH`) | Solo la pública |
| `OWNER_SESSION_SECRET` | gestor de secretos | ≥ 32 caracteres |
| Token de administración | se guarda solo su SHA-256 (`ADMIN_API_TOKEN_SHA256`) | |
| Llaves Wompi | gestor de secretos | La privada, la de integridad y la de eventos nunca salen del servidor |

Para desarrollo local, `npm run keys:dev` genera llaves en `.secrets/` (ignorado por git y Docker). La imagen Docker no contiene secretos: `.dockerignore` excluye `.env*`, `.secrets`, `*.pem` y `*.key`, y el `Dockerfile` copia solo `dist`, `node_modules` de producción y `package.json`. El contenedor corre como usuario no root.

## Credenciales expuestas (pendiente del responsable)
Los archivos `.env`, `.env.development` y `tokenizedCardId.json` estaban versionados. Se retiraron del índice sin reescribir el historial, así que siguen en commits anteriores. Todas las credenciales se consideran comprometidas. Rotar antes de cualquier despliegue:
- llaves Wompi (pública, privada, integridad, eventos);
- usuario y contraseña de la base de datos;
- cualquier token de tarjeta del archivo tokenizado.

El código no usa ninguna credencial existente.

## Registro (logs)
JSON por línea. `src/shared/logger.ts` redacta de forma recursiva las claves sensibles (authorization, token, secret, key, password, email, signature, card…). El log de acceso no registra query strings. Sequelize tiene `logging: false`.

## Rutas legacy (rides) — cambio incompatible de configuración
- **Activación.** Se montan solo con `LEGACY_RIDES_ENABLED=true`. El valor por defecto es `false`; en `main` estaban siempre activas.
- **Conexión.** `LEGACY_DATABASE_URL` sustituye a `NAME_DB`, `USER_DB`, `PASS_DB`, `HOST_DB`, `PORT_DB` y `DIALECT_DB`.
  - TLS: `LEGACY_DATABASE_SSL` y `LEGACY_DATABASE_CA_CERT_PATH`. Ahora se verifica el certificado; en `main` se usaba `rejectUnauthorized: false`.
  - El registro de SQL queda desactivado.
  - Si la variable falta, la conexión apunta a un destino inválido: nunca a la base de billing.
- **Dialecto.** Solo PostgreSQL. Se eliminó `mysql2`. Si el despliegue legacy usaba `DIALECT_DB=mysql`, hay que volver a añadir el driver y ajustar `repositories_sequelize.ts` antes de activar las rutas.
- **Cuerpo de las peticiones.** Se aceptan JSON y urlencoded, como en `main`. El límite baja de 50 MB a 1 MB.
- **Contratos.** Se mantienen los mismos códigos y mensajes, verificados en `test/legacy/legacy-routes.test.ts` con persistencia y Wompi simulados.
- **Firma de integridad.** Si falla, la operación se aborta. Antes se devolvía el mensaje de error como si fuera la firma.

## Portal del propietario
- `PORTAL_URL` (opcional): URL base del portal. Si está definida, `POST /device/portal-link` devuelve `url = PORTAL_URL#link=<code>`; si no, solo el `code`. En producción debe ser `https://`.
