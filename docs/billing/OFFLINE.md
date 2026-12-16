# Operación sin conexión: garantías y límites reales

## Lo que se garantiza (verificado en `test/integration/licensing-audit.test.ts`)
- **Límite sin verificar.** El permiso vale como máximo 7 días desde su emisión (`offlineUntil = min(entitledUntil, iat + offlineMaxSeconds)`). Pasado ese plazo sin renovarlo, el POS debe pasar a `LICENSE_UNVERIFIED`.
- **El periodo pagado manda.** La tolerancia sin conexión nunca extiende una cobertura vencida. Si el pago vence antes, el motivo es `BLOCKED_UNPAID`, no la falta de conexión.
- **Deuda y conexión no se confunden.** La falta de conexión produce `LICENSE_UNVERIFIED`; la deuda produce `BLOCKED_UNPAID` y solo puede venir de un permiso firmado por el servidor.
- **Recuperación automática.** Al reconectar, el siguiente `GET /device/entitlement` devuelve un permiso nuevo y el acceso se restablece sin intervención.
- **Renovación anticipada.** El POS renueva en cada `refreshAfter` (1 h por defecto), mucho antes de `offlineUntil`.
- **Varias cajas.** Cada instalación tiene su llave Ed25519 y su permiso propio; el límite de cajas se aplica al enrolar.
- **Rotación de llaves.** Los permisos firmados con la llave anterior siguen siendo válidos mientras esa llave siga en el JWKS (`ENTITLEMENT_PREVIOUS_JWKS_PATH`). Una firma con una llave desconocida se rechaza.

## Límites (no son defectos corregibles en el servidor)
1. **Una caja revocada sigue funcionando sin conexión.** Lo hace hasta su `offlineUntil`, como máximo 7 días. La revocación es inmediata solo para cajas en línea (403 `INSTALLATION_REVOKED`). Para reducir la ventana, bajar `offlineMaxSeconds` (ajuste global).
2. **El reloj local no es confiable.** El POS guarda el mayor tiempo visto, así que un reloj atrasado no alarga el permiso. Pero si se manipula el reloj antes del primer arranque, o si se borra el almacenamiento local, el cliente pierde esa referencia. El servidor no puede impedirlo sin conexión.
3. **JWKS sin anclaje.** Si el POS descarga las llaves públicas sin anclarlas, quien controle la red o el binario puede inyectar su propia llave y firmar permisos falsos. Mitigación en el POS:
   - llaves de confianza distribuidas con el instalador;
   - validación TLS estricta;
   - rechazo de un `kid` desconocido que no aparezca tras una sola recarga.

   El licenciamiento en un cliente que controla el usuario es disuasivo, no un DRM: un binario modificado puede saltarse cualquier verificación local.
4. **Restauración de la base de datos.** Al restaurar un respaldo, `entitlement_seq` retrocede y los POS rechazan los permisos nuevos por anti-rollback. Ver el procedimiento en OPERATIONS.md (aumentar `entitlement_seq`).
5. **Escrituras por permiso.** `touchInstallation` escribe en cada petición de permiso, de forma asíncrona y sin bloquear la respuesta. Con 100.000 tiendas y renovación cada hora son ≈28 escrituras/s, una carga aceptable. Si se reduce `refreshAfter`, conviene muestrear o agrupar esas escrituras.
6. **Pedidos abiertos.** Al vencer el permiso se aplica `openOrdersGraceSeconds` para cerrar los pedidos en curso. Esa gracia la aplica el POS: el servidor solo la declara.
