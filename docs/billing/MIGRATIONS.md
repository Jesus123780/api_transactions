# Migraciones

Umzug con lista explícita (`src/shared/db/migrator.ts`); el registro queda en la tabla `schema_migrations`.

- Desarrollo: `npm run db:migrate:dev` (ts-node). Pendientes: `npm run db:migrate:pending`.
- Producción: `npm run build && npm run db:migrate` (sobre `dist`). Es un paso de despliegue y no se ejecuta al arrancar la API.
- `20261213000001-billing-core`: DDL idempotente (`IF NOT EXISTS`) con índices, restricciones únicas y parciales, un trigger append-only en `audit_log` y la semilla de `billing_settings` (prueba 15 días, gracia 0, offline 7 días, órdenes abiertas 2 h, modo `OBSERVE`).
- `20261214000001-billing-reconciliation`: incidentes conciliables (tipo `UNRESOLVED_ATTEMPT`, tienda, monto, moneda, resolución, actor, nota, `credited_application_id` único, CHECK de coherencia estado/resolución) e índices `payment_incidents_open_idx`, `payment_applications_sub_idx`, `payment_attempts_store_idx` y `due_tasks_pending_run_idx (run_at, id)`, que reemplaza a `due_tasks_pending_idx` según el plan medido en PERFORMANCE.md. Es idempotente.
- `20261224000001-billing-obligations-period-index`: índice `obligations_subscription_seq_idx (subscription_id, seq)` sin filtro de estado, para leer todas las obligaciones de un periodo en cada checkout. Es idempotente.
- `down` se niega a ejecutarse salvo con `ALLOW_DESTRUCTIVE_BILLING_ROLLBACK=true`. Úsalo solo en bases desechables. En producción se corrige con migraciones nuevas, nunca borrando datos.
- Las migraciones ya ejecutadas no se editan: cualquier cambio de esquema va en una migración nueva.
