# Contrato POS ↔ billing (para implementar en el repo del POS)

La referencia ejecutable es `src/modules/billing/contracts/pos-permit-verifier.ts`. La prueba `test/integration/pos-consumer.test.ts` la usa con el escenario de las tiendas A y B.

## 1. Enrolamiento (una vez por instalación)
1. El POS genera un par Ed25519 y un `installationId` (UUID) y guarda la llave privada en el almacén seguro del sistema operativo.
2. El dueño inicia sesión en el broker; el broker emite una aserción con `aud = installationId`.
3. El POS firma una prueba EdDSA con `iss=installationId`, `aud=billing-enroll`, `sub` igual al de la aserción, `jti`, y `exp - iat ≤ 300`.
4. `POST /api/v1/billing/installations/enroll { assertion, installationId, devicePublicKey, deviceProof, store }`
   - `store` es `{ storeId }` para una tienda existente, o `{ localStoreId, name }` para crear o reutilizar la tienda del dueño con ese id local. Reinstalar no crea una tienda nueva ni otra prueba gratis.
   - Respuestas: 401 para aserción o prueba inválida o reutilizada; 404 si la tienda es de otro dueño; 409 si el plan alcanzó el límite `maxRegisters` o si la instalación ya está ligada a otra tienda.

## 2. Autenticación del dispositivo
Cada llamada lleva `Authorization: Bearer <JWS EdDSA>` firmado con la llave del dispositivo: `iss=installationId`, `aud=billing`, `jti`, y una vida de 300 s como máximo. En las mutaciones el `jti` se consume una sola vez. Un dispositivo revocado recibe 403.

## 3. Permiso firmado
`GET /api/v1/billing/device/entitlement` y `POST /device/trial` devuelven `{ permit, access }`. `permit` es un JWS EdDSA (`typ: pos-entitlement+jwt`, `kid`) con estos claims:

`iss, aud='pos', sub=storeId, ins=installationId, seq, iat, nbf, exp, mode (ENFORCE|OBSERVE), allowed, status, reason, entitledUntil, trialEndsAt, coverageEndsAt, refreshAfter, offlineUntil, openOrdersGraceSeconds, plan {code, limits, features}`

- `exp = offlineUntil = min(entitledUntil, iat + offlineMaxSeconds)`. Con la configuración por defecto, `offlineMaxSeconds` es de 7 días. La tolerancia sin conexión nunca alarga una suscripción vencida.
- Verificación: JWKS en `GET /api/v1/billing/jwks` (en caché; acepta llaves anteriores durante la rotación). Se comprueban la firma, `typ`, `aud`, `iss`, `sub` y `ins`.
  - **`kid` desconocido:** volver a descargar el JWKS una sola vez y reintentar. Si sigue sin aparecer, conservar el permiso anterior válido y no aceptar el nuevo.
  - Distribuir con el instalador del POS las llaves públicas de confianza y validar TLS. Un JWKS descargado sin anclaje permite falsificar permisos a quien controle la red (ver OFFLINE.md).
- **Respuestas 401/403:**
  - 403 `INSTALLATION_REVOKED`: borrar el permiso guardado y pedir un nuevo enrolamiento.
  - 401: reintentar con un token nuevo.
  - Error de red: no es deuda. Se sigue con el permiso guardado hasta `offlineUntil`.
- Anti-rollback: el POS descarta un permiso con `seq` menor que el guardado, o con el mismo `seq` y un `iat` anterior.
- Reloj: el POS guarda el máximo tiempo confiable visto (`iat` del permiso y la hora local). Si el reloj local retrocede, ese máximo sigue mandando.
- Renovación: cada `refreshAfter`; la configuración por defecto es 1 h.

## 4. Estados y acciones
- **Comerciales (falta de pago):** `BLOCKED_TRIAL_EXPIRED`, `BLOCKED_UNPAID`, `BLOCKED_PAYMENT_REVERSED`, `BLOCKED_CANCELED`, `BLOCKED_ADMIN`, `BLOCKED_NO_LICENSE`.
- **Técnico:** `LICENSE_UNVERIFIED`. El permiso venció por falta de conexión aunque la cobertura siga vigente. La UI debe decir "no se pudo verificar la licencia", no "pago pendiente".

| Acción | Permitida cuando está bloqueado |
|---|---|
| CLOSE_CASH, READ_HISTORY, EXPORT, AUTHORIZED_REFUND, RENEW_SUBSCRIPTION, SUPPORT | Siempre |
| FINISH_OPEN_ORDER, ADD_ITEMS_TO_ORDER | Solo para órdenes abiertas antes del corte y dentro de `openOrdersGraceSeconds` (2 h) |
| SELL, CREATE_ORDER, OPEN_TABLE, CREATE_PRODUCT, OPEN_CASH | No |

`mode=OBSERVE` nunca bloquea: solo informa, para el despliegue gradual. El modo se controla por tienda (`PUT /admin/stores/:id/enforcement`) o con un interruptor global en la configuración. **Nunca se borran datos.**

## 5. Prueba gratis
`POST /device/trial` (idempotente por tienda) devuelve 201 la primera vez y 200 después. Hay una sola prueba por tienda; no pide tarjeta ni genera deuda.

## 6. Abrir el portal del propietario desde la caja (sin cambios en el broker)
1. El backend del POS llama a `POST /api/v1/billing/device/portal-link`, autenticado con el token de dispositivo y con `{ scope: 'PAY' | 'MANAGE' }`. Si se omite el alcance, se usa `PAY`.
   - **Quién puede pedir `MANAGE`:** solo los usuarios con rol de administrador local. Billing no conoce los roles del POS; acota la sesión a la tienda y al alcance pedidos.
2. La respuesta trae `{ code, url, expiresAt, scope }`. El POS abre `url` (`PORTAL_URL#link=<code>`) en el navegador del sistema. El código viaja en el fragmento, que no llega a los logs del servidor.
3. El portal lee el fragmento y lo borra del historial. Luego llama a `POST /auth/portal-link/exchange { code }` y usa el `token` devuelto como `Bearer` en `/owner/*`.

**Reglas:**
- **Vida del código:** 5 min y un solo uso. Deja de servir si la caja se revoca o si la tienda cambia de dueño.
- **Sesión resultante:** 15 min y limitada a la tienda de la caja. Otras tiendas del mismo dueño responden 404.
- **Alcance `PAY`:** estado, checkout, consulta del intento y recibos.
- **Alcance `MANAGE`:** además, cambio de plan, renovación y cajas (listar y revocar). Una acción fuera del alcance responde 403.
- **Auditoría:** se registran `owner.portal_link_issued` (actor: la caja) y `owner.session_started` (con `via: portal_link`).
- **El login con el broker en el portal** (`/auth/owner/session`) sigue disponible y da una sesión `FULL`. Este flujo no lo necesita.
