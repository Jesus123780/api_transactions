# Plan de integración: auth-broker-service y POS

**Estado:** plan, sin cambios en los otros repositorios. Se basa en la lectura de:
- `auth-broker-service/lib/stateless.ts`;
- `front-back-server/src/modules/auth/infrastructure/services/identity-broker.service.ts`.

## Decisión 2026-12-16: el broker queda sin cambios
- El enrolamiento usa la aserción actual del broker.
- El portal se abre desde la caja con un enlace de un solo uso (POS-CONTRACT §6), ya implementado en la API.
- La tabla siguiente queda como **mejora opcional** y no bloquea nada.

## Fase 1 (opcional) — auth-broker-service

**Qué ya es compatible.** El broker firma en RS256 con:
- `iss` = URL del servicio y `aud = installationId`;
- `sub` = sub de Google y `email_verified=true`;
- `jti` único y `exp ≤ 60 s`.

Ese formato es el que la API acepta para `/device/enroll`.

| # | Cambio | Motivo | Prueba de aceptación |
|---|---|---|---|
| B1 | `kid` en la cabecera y JWKS público (`/.well-known/jwks.json`) con la llave actual y la anterior | Hoy la API fija un PEM: rotar exige un redespliegue coordinado | Rotar la llave sin cortar enrolamientos ni sesiones |
| B2 | Modo de transacción `billing-portal`: `aud = IDENTITY_PORTAL_AUDIENCE`, retorno solo a orígenes del portal en lista blanca | Hoy solo existe `aud = installationId`; el portal del propietario no puede iniciar sesión | Aserción del portal aceptada por `POST /auth/owner/session`; una aserción del portal rechazada al enrolar |
| B3 | Aserción dedicada para enrolar en billing, con `purpose: 'billing-enroll'` y su propio `jti` | No reutilizar la aserción que el backend local ya consumió para la sesión local | La API exige `purpose` (cambio menor en `broker-identity.ts`) |
| B4 | `sub` estable documentado (Google `sub`, nunca el email) | La API identifica al propietario por `(iss, sub)` | Un cambio de email no crea otro propietario |
| B5 | Lista de audiencias permitidas en la configuración del broker | Evitar que un cliente pida `aud` arbitrarios | Un `aud` no permitido devuelve 400 |

**Cambios en api_transactions para esta fase:** verificar contra JWKS con `kid` y caché en `BrokerAssertionVerifier`, y exigir `purpose`. Son cambios pequeños, limitados a la infraestructura.

**Despliegue.** Desplegar primero el broker con JWKS y la llave actual, después la API leyendo el JWKS, y por último retirar el PEM fijo.

## Fase 2 — POS (front-back-server y front-admin-storev2), detrás de `POS_LICENSING_MODE=OFF|OBSERVE|ENFORCE`

**P1 — Identidad de la caja.** Generar un par Ed25519 por instalación en el primer arranque y guardarlo en `app_data`, con permisos 0600. El `installationId` ya existe (`POS_INSTALLATION_ID`).

**P2 — Enrolamiento.** Tras el login del propietario vía broker (con la aserción actual, reenviada a billing dentro de sus 60 s), el backend local:
1. Firma la prueba del dispositivo (`aud=billing-enroll`).
2. Llama a `POST /device/enroll` con `{ assertion, deviceProof, publicKey, store: { localStoreId, name } }`.
3. Es idempotente ante reintentos.

**P3 — Cliente de permisos (módulo `licensing`, hexagonal).**
- Puerto `EntitlementGateway`, adaptador HTTP con token de dispositivo de 120 s.
- Verificación del JWS:
  - llaves de confianza distribuidas con la aplicación, más el JWKS remoto;
  - un `kid` desconocido provoca una sola recarga.
- Anti-rollback por `seq`/`iat`.
- Tiempo confiable máximo persistido.
- Guardado del permiso en SQLite: tabla nueva en una migración incremental idempotente.

**P4 — Planificador.**
- Renovar en `refreshAfter`, con backoff exponencial y jitter ante errores de red.
- Un error de red **nunca** se interpreta como deuda: se conserva el permiso guardado hasta `offlineUntil`.

**P5 — Política de acceso (dominio puro).**

| Entrada | Resultado |
|---|---|
| Permiso con `allowed: true` | `ALLOWED` |
| Permiso con `allowed: false` | `BLOCKED_<reason>` (`BLOCKED_UNPAID`, `PAYMENT_REVERSED`, `ADMIN_HOLD`) |
| Permiso vencido o ausente | `LICENSE_UNVERIFIED` |
| 403 `INSTALLATION_REVOKED` | Borra el permiso y pide reenrolar |

Gracia de pedidos abiertos: `openOrdersGraceSeconds` (P6).

**P6 — Aplicación en el POS.**
- `OBSERVE`: solo registra y muestra avisos.
- `ENFORCE`: bloquea abrir ventas nuevas. Siempre se puede cerrar los pedidos abiertos durante la gracia, consultar, exportar y pagar.
- Nunca se bloquea el acceso a datos ya registrados ni el arqueo de caja.

**P7 — UI (front-admin-storev2).**
- Banner de estado: días de cobertura, deuda, sin verificar.
- Botón «Pagar», que pide `POST /device/portal-link` con alcance `PAY` y abre la URL en el navegador del sistema.
- Botón «Administrar suscripción», solo para el rol de administrador local, con alcance `MANAGE`.
- Pantalla de bloqueo con la causa y la acción, separando deuda de conexión.
- Componentes de pkg-components.

**P8 — Límites.** `plan.limits.maxRegisters` y `maxEmployees` se validan en el servidor al enrolar o crear. El POS solo los muestra.

**P9 — Pruebas.**
- Unitarias de la política (matriz completa de estados).
- Integración con la API en un PostgreSQL desechable y el proveedor simulado, cubriendo:
  - enrolar;
  - prueba gratis;
  - pago simulado y renovación;
  - 7 días sin conexión;
  - revocación;
  - rotación de llaves;
  - reloj retrasado.
- E2E con Playwright de los banners y del bloqueo.

**Despliegue gradual.**
1. `OBSERVE` en todos los comercios durante 2 ciclos de facturación: medir falsos bloqueos con `reason` registrado.
2. `ENFORCE` por comercio con `PUT /admin/stores/:id/enforcement`.
3. `ENFORCE` global.

**Requisitos previos.** Todos son pendientes reales:
- rotación de las credenciales comprometidas;
- llaves de firma de producción en un gestor de secretos;
- sandbox de Wompi con credenciales nuevas;
- rate limiting en el borde;
- identidad individual de los administradores.
