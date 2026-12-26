# Estado de la implementación del cobro por suscripción

Última actualización: 2026-12-16. **Leer este archivo primero para retomar.**

- **Repositorio:** `/Volumes/Externo/projects/api_transactions`
- **Rama:** `feat/billing-subscriptions`
- **Estado de Git:** rama `feat/billing-products` subida; `eb43bf9` en producción (2026-12-25).
- **Auditoría detallada:** `AUDIT-STATUS.md`.

## Resumen en una línea
El backend central de cobros (este repositorio) está completo y probado. El POS, el front y el portal web todavía **no** lo usan, así que el cobro aún no tiene efecto en las cajas.

## 1. Hecho: api_transactions (`src/modules/billing/`)

| Área | Estado | Dónde |
|---|---|---|
| Catálogo: planes y precios versionados (mensual, anual, N meses) | Hecho | `use-cases/catalog.ts` |
| Prueba gratis por tienda (una sola vez) | Hecho | `use-cases/subscriptions.ts` |
| Suscripción, periodos y estados de acceso (zona horaria de Bogotá) | Hecho | `domain/subscription.ts`, `domain/calendar.ts` |
| Checkout idempotente con Wompi (Checkout Web y firma de integridad) | Hecho; probado en el sandbox real (§6) | `use-cases/checkout.ts`, `infrastructure/payments/wompi/` |
| Webhooks: bandeja durable y verificación contra el proveedor | Hecho | `use-cases/payments.ts` |
| Aplicación exactamente una vez, reversos e incidencias conciliables | Hecho | `use-cases/payments.ts`, `use-cases/incidents.ts` |
| Conciliación de pagos perdidos y scheduler (vencimientos, recordatorios, outbox) | Hecho | `use-cases/scheduler.ts` |
| Permiso firmado Ed25519 para el POS (7 días sin conexión, anti-rollback) | Hecho | `domain/entitlement.ts`, `infrastructure/signing/` |
| Verificador de referencia del permiso para el POS | Hecho; sirve de modelo para implementarlo en el POS | `contracts/pos-permit-verifier.ts` |
| Enrolamiento de cajas, límite por plan y revocación | Hecho | `use-cases/accounts.ts` |
| Identidad del dueño con el broker **actual** (sin cambios en el broker) | Hecho | `infrastructure/identity/broker-identity.ts` |
| API del portal del dueño: login con el broker o enlace desde la caja (`PAY`/`MANAGE`, un solo uso, 5 min) | Hecho | `interfaces/http/routes.ts` (`/owner/*`, `/device/portal-link`, `/auth/portal-link/exchange`) |
| Administración: planes, precios, retención, modo por tienda, pagos manuales, incidencias, sincronización | Hecho | `/admin/*` |
| Migraciones idempotentes | Hecho | `infrastructure/sequelize/migrations/` (`20261213000001`, `20261214000001`) |
| OpenAPI | Hecho | `src/docs/openapi.ts` (`/docs`) |
| Pruebas: 128 en verde | Hecho | `test/integration`, `test/unit` |
| Benchmark con 1k, 10k y 100k suscripciones | Hecho | `test/bench/billing-bench.ts`, `PERFORMANCE.md` |
| Legacy de viajes aislado (apagado por defecto), Docker, CI y Husky | Hecho | `src/modules/legacy-rides`, `Dockerfile`, `.github/workflows` |

**Decisiones tomadas:**
- Un pago tardío arranca en la fecha de aprobación; uno anticipado extiende desde el fin de la cobertura.
- Gracia 0, órdenes abiertas 2 h, 7 días sin conexión.
- Dos pagos reales aprobados para la misma obligación: se registran ambos, la cobertura se aplica una vez y se abre una incidencia. No hay reembolso automático.
- El broker **no se modifica** (decisión 2026-12-16).
- El recibo no es factura electrónica.

## 2. No hecho (siguiente trabajo, en orden)

| # | Qué | Repositorio | Referencia |
|---|---|---|---|
| 1 | Módulo de licencias en el backend del POS: llave por caja, enrolamiento, verificación y guardado del permiso, renovación y política de acceso en modo `OBSERVE` | front-back-server | `POS-CONTRACT.md`, `INTEGRATION-PLAN.md` P1–P5 |
| 2 | Bloqueo de ventas en modo `ENFORCE` (nunca bloquea cierre de pedidos abiertos, arqueo ni consultas) | front-back-server | `POS-CONTRACT.md` §4, P6 |
| 3 | UI del POS: banner de estado, pantalla de bloqueo (deuda distinta de conexión) y botones «Pagar» y «Administrar» | front-admin-storev2 | P7 |
| 4 | Portal web del dueño: canjear el enlace y mostrar estado, pago y recibos | Nuevo (por definir) | `POS-CONTRACT.md` §6 |
| 5 | Pruebas de integración y E2E del POS contra la API | front-back-server, front | P9 |

Tareas que dependen del responsable (bloquean producción):
- Rotar las credenciales que estaban en `.env`, `.env.development` y `tokenizedCardId.json`. Siguen en el historial de Git.
- Llaves de producción (firma de permisos, sesión, token de admin) en un gestor de secretos.
- Autorizar commit, push y PR de esta rama.

Operación (antes de producción, ver `OPERATIONS.md`):
- Rate limiting en el proxy o WAF.
- Identidad individual para los administradores.
- PostgreSQL gestionado con TLS y PITR.
- Alertas de incidencias abiertas, tareas abandonadas y deadlocks.
- Construir y probar la imagen Docker (no hay Docker local).

Opcional:
- Mejoras del broker: `kid`/JWKS, `aud` de portal y `purpose` (`INTEGRATION-PLAN.md`, fase 1).
- Separar la conciliación de `PaymentProcessor`.
- Actualizar las dependencias de desarrollo con vulnerabilidades.
- Factura electrónica.

## 3. Cómo retomar
```bash
cd /Volumes/Externo/projects/api_transactions
git checkout feat/billing-subscriptions
export PATH=$HOME/.nvm/versions/node/v24.24.0/bin:$PATH   # Node 24
npm ci
npx tsc --noEmit && npm run lint
npx jest --runInBand          # levanta un PostgreSQL efímero (PG 17 de Homebrew) o usa TEST_DATABASE_URL
```
- Variables de entorno: `CONFIG.md`. No usar las credenciales antiguas.
- Contratos para el POS: `POS-CONTRACT.md`. Plan por pasos: `INTEGRATION-PLAN.md`.
- Al terminar cada fase, actualizar este archivo.

## 4. Avance 2026-12-17: cobro desde /setup del POS (sin commit)

Hecho:
- **api_transactions** (rama feat/billing-products): ajuste `trialDaysByProduct` (POS = 5 días; migración `20261219000001`). Catálogo POS en `POS-CATALOG.md`: un plan «Todo incluido», $29.900/mes o $299.000/año. Pruebas: 14 suites, 131 tests.
- **front-back-server** (feat/store-setup), módulo `src/modules/licensing`:
  - identidad Ed25519 por comercio, cliente de billing sobre http (el empaquetado usa Node 16), permiso verificado offline;
  - tabla pública `license_states`;
  - GraphQL `licenseStatus`/`licensePlans`/`startLicenseCheckout`/`licenseCheckoutAttempt`/`refreshLicense`;
  - activación vía broker con propósito `LICENSE_ENROLL` (solo propietario);
  - candado en `registerSalesStore`, `openTableSession` y `savePendingSale` nuevo.
- **front-admin-storev2**: tarjeta «Tu plan» en `/setup` (`container/setup/subscription`): activar prueba, elegir plan, pagar en la pasarela y consultar el estado hasta la aprobación.

Pendiente:
1. Publicar el catálogo POS en staging (script en `POS-CATALOG.md`) y configurar las variables `POS_BILLING_*` y `POS_LICENSING_MODE` del POS.
2. E2E real: login de Google vía broker y pago en el sandbox de Wompi. Requieren al usuario.
3. Banner global de «ventas en pausa» fuera de /setup; la venta bloqueada ya devuelve el mensaje.
4. Abrir la URL de pago en Electron: verificar setWindowOpenHandler o shell.openExternal.
5. Prueba de controlador para `LICENSE_ENROLL` en `identityComplete`.
6. Comercios existentes: al activar ENFORCE quedan bloqueados hasta activar la prueba. Decidir si se les da cortesía (PLAN §migración).

## 5. Avance 2026-12-21: página `/planes` del POS (sin commit)

- **Decisión:** el «plan gratis» es la prueba de 5 días; no hay plan gratuito permanente. Se mantiene un solo plan.
- **front-admin-storev2:** `src/container/plans` (página), `setup/subscription/useSubscription.ts` (lógica compartida con la tarjeta de `/setup`).
- El propietario sin licencia activada va a `/planes` al entrar (una vez por sesión); al activar la prueba sigue a `/setup` o al panel. Con licencia activada no se redirige.
- El intento de pago en curso se guarda en localStorage (24 h): recargar o cambiar de página ya no permite pagar dos veces.
- Pendiente: probar con billing real (Google y Wompi sandbox). La revisión visual se hizo con datos simulados.

## 6. Avance 2026-12-24: Wompi sandbox real (sin commit)

- Llaves de prueba recibidas. Se leen de `WOMPI_KEYS_FILE` (por defecto `../front-admin-storev2/wompi_keys.md`); nunca se versionan.
- `npm run sandbox:wompi` levanta billing con Wompi real, base propia en `.sandbox-wompi` y los catálogos POS y PARKING. `npm run sandbox:wompi:check` verifica el flujo completo por HTTP. Resultado: en verde.
- Nuevo: `findByReference` en el adaptador (recupera pagos con webhook perdido) y rechazo de `CHECKOUT_REDIRECT_URL` local con Wompi. Pruebas: 14 suites, 133 en verde.

Siguiente paso:
1. Probar desde el POS: variables de `.sandbox-wompi/pos.env` en front-back-server. Con login de Google, el sandbox necesita `SANDBOX_IDENTITY_ISSUER` (URL del broker) y `SANDBOX_IDENTITY_PUBLIC_KEY_PATH` (PEM público del broker, el mismo de `AUTH_BROKER_SIGNING_PUBLIC_KEY`).
2. Webhook real con una URL https pública (ver `PAYMENTS.md`).
3. **Bloqueante para cobrar de verdad:** desplegar billing (PostgreSQL gestionado, llaves en un gestor de secretos, URL https) y definir la página de retorno. Depende del responsable: dónde se aloja.

## 7. Despliegue de staging en Render (2026-12-24)

- Rama `feat/billing-products` subida a GitHub (repositorio público).
- PostgreSQL `billing-staging` creado: plan gratis, versión 17, Oregon. **Caduca el 2027-01-23.**
- Servicio web `pos-billing-staging`: **activo** en `https://pos-billing-staging.onrender.com`. Node, plan gratis, compilación `npm ci --include=dev && npm run build`, arranque `npm run db:migrate && npm start`, salud `/health`.
- Llaves y variables en `.secrets/render-staging/` (ignorado por Git). Las pega el responsable.

Hecho: despliegue, migraciones y catálogo POS publicado.

URL de eventos registrada en Wompi (pruebas): `https://pos-billing-staging.onrender.com/api/v1/billing/webhooks/wompi`. Retorno del pago: `GET /pago`.

- 2026-12-24: webhook real de Wompi (pruebas) recibido y validado en staging (HTTP 200, firma correcta). `GET /pago` creada (`src/server/payment-return.ts`). POS local contra staging: `.secrets/render-staging/pos.env` (modo `OBSERVE`).
- 2026-12-24, correcciones en el POS (sin commit): elegir un precio en la primera visita activa y sigue al pago; un intento que billing no conoce (`NOT_FOUND`) deja de bloquear los botones; pagado durante la prueba (`TRIALING` con cobertura) ya no ofrece pagar otra vez.
- 2026-12-24 22:41 UTC, pago completo verificado en staging desde el POS (Wompi pruebas, mensual 2.990.000 centavos): webhook 200, 1 intento APPROVED, 1 obligación PAID, 1 recibo, periodo 2026-12-29 → 2027-01-29 (empieza al terminar la prueba), sin incidencias. Pendiente: `POS_BILLING_*` en `desktop-env.cjs` del POS, llaves de producción y planes de pago en Render.

## 8. Producción (2026-12-24, en preparación, nada publicado)

- Decisión: Render `pos-billing-staging` queda para Wompi sandbox; producción usa un segundo servicio web de Render (`pos-billing-production`) con PostgreSQL 17 de Neon (Oregón, plan gratis) y llaves de producción. Nunca comparten base, llave de firma ni token.
- `pos-billing.onrender.com` pertenece a un tercero: no usarlo.
- Configuración local en `.secrets/render-production/` (ignorado). Completa: llaves de producción de Wompi (comercio activo) y `DATABASE_URL` de Neon (conexión directa).
- `WORKER_MAX_IDLE_MS` (nuevo, sin publicar; por defecto igual que antes): sin trabajo pendiente, el worker espera al siguiente vencimiento para que Neon pueda suspenderse. En producción, 3600000.
- Copias: repositorio local `pos-billing-backups`, por publicar como privado. Ensayado contra staging: copia, restauración idéntica, rechazo de destino con datos, inaccesible y copia dañada. Los flujos de GitHub no se han ejecutado.
- 2026-12-24: migraciones aplicadas en Neon (27 tablas, sin catálogo). Arranque local con la configuración de producción verificado: `/health`, `/jwks` (`production-1`) y rechazo de webhook sin firma. Falta: pegar `entitlement.pem` y variables en Render, publicar, cargar el catálogo y registrar la URL de eventos de producción.
- 2026-12-24: **producción publicada** en `https://pos-billing-production.onrender.com` (Render gratis, despliegue automático apagado, commit `79176da`, Neon). Catálogo POS cargado ($29.900 mensual, $299.000 anual, prueba de 5 días). Falta: registrar en Wompi (producción) `https://pos-billing-production.onrender.com/api/v1/billing/webhooks/wompi`, copias diarias y `POS_BILLING_*` en el instalador. Ningún POS apunta aún a producción.
- 2026-12-24: repositorio privado `Jesus123780/pos-billing-backups` activo. Copia de producción ejecutada en GitHub, descargada, descifrada y restaurada en local (27 tablas, 2 precios). Vigilancia cada 6 h contra producción. Falta: webhook de producción en Wompi (por confirmar), `POS_BILLING_*` en el instalador y un pago real de prueba.
- 2026-12-24: `scripts/desktop-env.cjs` del POS fija el billing de producción (`OBSERVE`) en el instalador. Menú Tienda → «Plan y pagos» (`/plans`, migración `20261224200000`). Melo 1.0.21 regenerada e instalada en el Mac del responsable; sin publicar y sin commit. Falta: confirmar el webhook de producción y un pago real.
- 2026-12-24: «No hay conexión con el servicio de suscripciones» al pagar desde Melo: pérdidas intermitentes al conectar con 216.24.57.16 (Render); la solicitud no llegaba a billing. `billing-client.ts` del POS ahora rota direcciones (3 s por intento, solo antes de conectar) y espera hasta 75 s en acciones de la persona. App regenerada; falta instalarla y probar el pago.
- 2026-12-24: un enlace de pago sin usar dejaba `/plans` bloqueado hasta 24 h en «Esperando la confirmación» (intento `70469fc9…`, sin transacción en Wompi). Billing ahora consulta a Wompi cuando la app pregunta y vence el enlace 2 min después de `expiresAt`. Pruebas: 149 en verde; modelo `formal/checkout-expiry.tla.ts` sin violaciones (59 estados). El cambio de pantalla llega con la siguiente versión del POS.
- 2026-12-24: `460d0a9` desplegado en producción. Auditoría en 3 vueltas del flujo de pago; correcciones desplegadas el 2026-12-25 con `eb43bf9` (en el POS, `src/modules/licensing`, `setup/subscription` y `plans`, ya en `main`): rechazo con reintento pendiente bloquea otro enlace, enlaces reemplazados se siguen conciliando, un pago con incidencia no se acredita solo, la app muestra el motivo del rechazo. Migración nueva `20261224000001` (índice, se aplica al desplegar). Pruebas: billing 196, licensing 52, plans+setup 111.
  - Pendiente de decidir: si se paga un enlace reemplazado con el nuevo vigente, queda `UNAPPLIED_PAYMENT` y `startCheckout` sigue ofreciendo el nuevo.
  - Pendiente menor: `REFUND` no comprueba que la transacción siga `APPROVED` (`incidents.ts`).

## 9. Plan obligatorio en el POS (2026-12-25, en `main`)
- Causa: el instalador iba en `OBSERVE`, `/plans` se ofrecía una sola vez por sesión y el backend solo miraba la licencia al vender.
- front-back-server `9c8bb69` y front-admin-storev2 `0647c56` (1.0.23). Sin cambios de código aquí; billing en producción es `eb43bf9`.
  - El instalador pasa a `ENFORCE`. Sin plan, toda mutación fuera de `OPEN_WITHOUT_PLAN` responde `LICENSE_REQUIRED`.
  - El propietario sin plan va siempre a `/plans`; el equipo ve quién lo resuelve. Con mesas, pedidos o turnos abiertos (`openWork`) la app no se retiene: se cobran y se cierran.
  - En cada inicio de sesión con la prueba gratis se avisan los días que quedan.
- Front y back deben publicarse juntos: el front pide `openWork`.
- App 1.0.23 publicada el 2026-12-26 (Windows, macOS arm64 y x64).
- **Pendiente:** producción sigue con `enforcementModeDefault=OBSERVE`: el comercio que nunca eligió plan se bloquea, la prueba **vencida** todavía no; requiere pasar a `ENFORCE`.
