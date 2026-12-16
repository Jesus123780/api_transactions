# Estado del módulo billing (actualizado 2026-12-16)

> Estado general y siguiente trabajo: ver `STATUS.md`. Este archivo detalla solo la auditoría.

## Hecho
- **A1–A7:** auditoría financiera (diez escenarios) y correcciones. Ver `test/integration/financial-audit.test.ts`.
- **A8:** orden de bloqueo invertido en `setRenewal`, `schedulePriceChange`, `cancelPriceChange` y `revokeInstallation`, que causaba un deadlock reproducido. Ahora cada caso de uso bloquea la tienda primero y verifica la propiedad bajo ese bloqueo. Pruebas `5b`.
- **B:** licenciamiento. Ver `licensing-audit.test.ts` y `OFFLINE.md`.
- **C:** arquitectura: 0 violaciones de capas y 0 ciclos. Puertos `LoggerPort` y `DeviceSignatureVerifier`.
- **D:** rendimiento con 1.000, 10.000 y 100.000 suscripciones. Ver `PERFORMANCE.md` y `perf/bench-results.json`. Se añadió el índice `due_tasks_pending_run_idx`.
- **E:** diff legacy.
  - Pruebas equivalentes de users y driver.
  - Se restauró el parser urlencoded.
  - Cambio de configuración documentado en `CONFIG.md`.
- **F:** seguridad y operación (`OPERATIONS.md`) y endpoints admin en OpenAPI.
- **G (2026-12-16): el broker queda sin cambios.** Portal abierto desde la caja: `POST /device/portal-link` y `POST /auth/portal-link/exchange`, con sesión limitada a la tienda y alcance `PAY` o `MANAGE`. Pruebas en `portal-link.test.ts` y `owner-sessions.test.ts`.
- **Verificación:**
  - suite completa: 128/128;
  - `tsc` limpio;
  - lint limpio.

## Pendiente (fuera del alcance local o requiere autorización)
- Rotar las credenciales comprometidas (responsable: usuario).
- Probar contra el sandbox de Wompi con credenciales nuevas. Wompi no ofrece búsqueda por referencia: la recuperación es manual con `/admin/payments/sync`.
- Rate limiting en el borde.
- Identidad individual de los administradores.
- Vulnerabilidades de desarrollo: `npm audit`, solo dependencias transitivas de lint y test; producción solo tiene `uuid` moderada vía sequelize.
- Separar la conciliación de `PaymentProcessor`, que concentra responsabilidades (SRP).
- Integración con el POS: ver `INTEGRATION-PLAN.md`. El broker no requiere cambios; sus mejoras son opcionales.
- Portal web del propietario (frontend que canjea el enlace): no existe todavía.
