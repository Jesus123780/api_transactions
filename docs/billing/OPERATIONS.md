# Operación en producción

## Despliegue
- **Imagen.** Node 24 slim en varias etapas: `npm ci --ignore-scripts`, compilación, `npm prune --omit=dev` y ejecución como usuario `node`. La imagen no contiene secretos ni archivos `.env`, como asegura `.dockerignore`.
- **Configuración.** Por variables de entorno. Las llaves se montan como archivos de solo lectura. El arranque falla si la configuración de producción es insegura (ver CONFIG.md).
- **Orden de despliegue.**
  1. Compilar.
  2. Aplicar las migraciones como paso propio (`npm run db:migrate`).
  3. Arrancar la API.
  4. Arrancar los workers (`WORKER_ENABLED`): varias réplicas son seguras gracias a `FOR UPDATE SKIP LOCKED` y al lease de tareas.
- **Base de datos.**
  - `DATABASE_SSL=verify-full` es obligatorio en producción, con un CA bundle del proveedor si hace falta.
  - Pool por réplica: `DATABASE_POOL_MAX`. Las réplicas por el pool no deben superar `max_connections` menos el margen administrativo.
- **Proxy.** Terminación TLS en el proxy o el balanceador, con `TRUST_PROXY=true` solo si hay exactamente un proxy confiable delante. Se usa HSTS (helmet).
- **Rate limiting.** No está implementado en la API. Es obligatorio aplicarlo en el borde (WAF o proxy) sobre `/owner/session`, `/device/enroll`, `/device/*`, `/webhooks/*` y `/admin/*`.

## Respaldo y recuperación
- **Respaldo.** PITR continuo (WAL) con una retención mínima de 35 días, más un respaldo lógico diario cifrado y guardado en otra cuenta o región.
  - Tablas con valor contable: `provider_transactions`, `payment_applications`, `payment_receipts`, `payment_incidents`, `refunds` y `audit_log`, que es de solo inserción gracias a un trigger.
- **Prueba de restauración.** Trimestral en un entorno aislado. Verificar los invariantes del libro con las consultas de `assertLedger` en `test/integration/financial-audit.test.ts`.
- **Tras restaurar (obligatorio, antes de abrir el tráfico):**
  1. `UPDATE stores SET entitlement_seq = entitlement_seq + 1000000;`
     Evita que los POS rechacen los permisos nuevos por anti-rollback (`seq` menor que el que ya guardaron). Cubierto por `licensing-audit` («seq rollback»).
  2. Conciliar con el proveedor los pagos aprobados después del punto de restauración:
     - `POST /admin/payments/sync` por cada id que aparezca en el reporte del proveedor;
     - o reprocesar los webhooks: el proveedor reintenta y la deduplicación hace que el reprocesamiento sea idempotente.
  3. Revisar `GET /admin/incidents?status=OPEN`.
- **Pérdida del worker.** Las tareas tienen un lease (`locked_until`) y las retoma otro worker. Tras `MAX_TASK_ATTEMPTS` intentos se marcan como fallidas y queda una entrada `task.abandoned` en la auditoría. Hay que alertar sobre ellas.

## Monitoreo y alertas mínimas
- **Incidentes abiertos.** Alertar si alguno supera 24 h en `payment_incidents` con estado `OPEN`. El índice `payment_incidents_open_idx` cubre esa consulta.
- **Tareas atrasadas.** Alertar sobre tareas vencidas sin procesar con antigüedad mayor a 5 min, y sobre cualquier `task.abandoned`.
- **Webhooks.** Alertar ante firmas inválidas repetidas (posible ataque o secreto rotado sin actualizar) y ante una bandeja de entrada con eventos sin procesar.
- **Base de datos.** Alertar sobre deadlocks (`pg_stat_database.deadlocks`), que deben quedarse en 0, y sobre la espera del pool.

## Seguridad operativa
- **Credenciales comprometidas.** Las de Wompi, la base de datos y la llave de cifrado que estaban en `.env` y `.env.development` siguen en el historial de Git, que no se reescribe. **Rotarlas antes de cualquier despliegue** y no reutilizarlas (ver CONFIG.md, «Credenciales expuestas»).
- **Token de administración.** Es estático y compartido, y el actor queda registrado como `platform-admin`. Mientras no exista identidad por operador:
  - rotarlo con frecuencia y restringirlo por red;
  - exigir `note` en cada resolución.

  Recomendación: autenticar a los administradores con el broker (identidad individual) antes de dar acceso a más operadores.
- **Llave de firma de permisos (`ENTITLEMENT_SIGNING_KEY_PATH`).**
  1. Generar `k2`.
  2. Publicar `k1` en `ENTITLEMENT_PREVIOUS_JWKS_PATH`.
  3. Desplegar firmando con `k2`.
  4. Retirar `k1` después de `offlineMaxSeconds` más un margen, cuando ya no queden permisos vigentes firmados con ella.
