# Estado de la implementación del cobro por suscripción

Última actualización: 2026-12-16. **Leer este archivo primero para retomar.**

- **Repositorio:** `/Volumes/Externo/projects/api_transactions`
- **Rama:** `feat/billing-subscriptions`
- **Estado de Git:** **sin commit ni push.** El último commit de la rama es el de `main` (`8ad2cb2`); todo el trabajo está en el árbol local.
- **Auditoría detallada:** `AUDIT-STATUS.md`.

## Resumen en una línea
El backend central de cobros (este repositorio) está completo y probado. El POS, el front y el portal web todavía **no** lo usan, así que el cobro aún no tiene efecto en las cajas.

## 1. Hecho: api_transactions (`src/modules/billing/`)

| Área | Estado | Dónde |
|---|---|---|
| Catálogo: planes y precios versionados (mensual, anual, N meses) | Hecho | `use-cases/catalog.ts` |
| Prueba gratis por tienda (una sola vez) | Hecho | `use-cases/subscriptions.ts` |
| Suscripción, periodos y estados de acceso (zona horaria de Bogotá) | Hecho | `domain/subscription.ts`, `domain/calendar.ts` |
| Checkout idempotente con Wompi (Checkout Web y firma de integridad) | Hecho; **sin probar en sandbox real** | `use-cases/checkout.ts`, `infrastructure/payments/wompi/` |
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
- Credenciales nuevas del sandbox de Wompi y una prueba real de punta a punta.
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
