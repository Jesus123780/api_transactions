# Pagos

## Modelo
Cada concepto es una entidad separada: obligación (periodo a cobrar), intento de pago, transacción del proveedor, aplicación (une una transacción a una obligación), recibo de pago, factura electrónica, nota crédito y reembolso. **Un recibo de pago no es una factura electrónica.** La obligación tributaria y el proveedor de facturación quedan pendientes de validar: `ElectronicInvoicePort` se implementa hoy con `NotConfiguredInvoicing`, que registra `NOT_CONFIGURED` a partir del evento `PAYMENT_APPLIED` del outbox.

## Garantías
- Una obligación tiene como máximo una aplicación, y una transacción también. Las dos restricciones son únicas en la base de datos.
- La aplicación del pago bloquea la fila de la suscripción y corre en una sola transacción.
- Webhook: se verifica la firma, se guarda en una bandeja durable con clave de deduplicación y se responde 200. El procesamiento **vuelve a consultar al proveedor con la llave privada** antes de acreditar.
- Los estados finales no retroceden. Una aprobación gana a un rechazo que llega tarde. Un mismo enlace admite varias transacciones (rechazo y reintento): el estado del intento depende del conjunto y no del orden de llegada. Gana la aprobación; si no la hay, una transacción `PENDING` deja el intento esperando, aunque estuviera rechazado o vencido, y vuelve a programar su conciliación. `VOIDED` después de `APPROVED` se trata como reverso.
- Monto distinto, doble aprobación o pago sin obligación aplicable: **se registran todas las transacciones aprobadas**, la cobertura se aplica una sola vez y se abre un incidente conciliable (`payment_incidents`) con monto y moneda. **No hay reembolso ni crédito automático.**
- Orden global de bloqueo: tienda → suscripción → obligación → intento → transacción del proveedor → incidente. Todo caso de uso que escriba en una tienda bloquea primero su fila, con la propiedad verificada bajo ese bloqueo.
- Resultado incierto (transacción en curso): responde 409 `PAYMENT_IN_PROGRESS`. La conciliación consulta cada 2 min durante 30 min y luego cada hora hasta 24 h.
  - Si no hay id de transacción (se perdieron el webhook y el retorno del navegador), la consulta se hace por referencia (`PaymentQueryPort.findByReference`), si el proveedor la ofrece. Wompi la ofrece sin documentarla (ver abajo). Si no responde, soporte usa `POST /admin/payments/sync` con el id que aparece en el comprobante del cliente.
  - Al cerrar la ventana de 24 h, el intento pasa a `EXPIRED` (sin transacción) o a `UNKNOWN`, con un incidente `UNRESOLVED_ATTEMPT`. `UNKNOWN` ya no bloquea nuevos cobros, y si el pago aparece después se aplica o se registra como excedente. La ventana se cierra aunque el proveedor siga fallando; si el worker no lo hizo, lo hace el siguiente checkout.
  - Un enlace rechazado o reemplazado sigue pagable en el proveedor: se concilia hasta que el proveedor responda una vez pasados 2 min de `expiresAt`, aunque nadie inicie otro pago. Un enlace ya pagado se consulta una vez al terminar, y uno pagado o anulado sigue en conciliación mientras tenga otra transacción `PENDING`, hasta la ventana de 24 h; un segundo cobro abre incidente.
  - Si el proveedor no encuentra una transacción que ya teníamos, se conserva el estado guardado y queda en el log.
- Enlace vencido sin pago: 2 min después de `expiresAt`, si la consulta por referencia responde sin transacciones, el intento pasa a `EXPIRED` sin esperar las 24 h. Si el proveedor no responde o no ofrece la consulta, sigue abierto hasta la ventana de 24 h. Una aprobación posterior se acredita igual.
- Mientras el dueño espera (`GET /owner/checkout-attempts/{id}`), billing consulta al proveedor en el momento, como máximo cada 8 s por intento. También si el intento fue rechazado (`DECLINED` o `ERROR`), hasta 2 min después de `expiresAt`, porque se puede reintentar en la misma página. Si el proveedor no responde, devuelve el estado guardado.
- Antes de crear otro enlace se consultan los tres últimos intentos del periodo por pagar, incluidos los de obligaciones anuladas por cambio de precio. Si durante la petición se acredita un pago, responde 409 `PAYMENT_ALREADY_APPROVED`; si alguno tiene una transacción sin resultado, `PAYMENT_IN_PROGRESS`; si el proveedor no responde, 503 y no se crea nada, salvo que ya se haya acreditado el periodo (409 `PAYMENT_ALREADY_APPROVED`). En los 2 min siguientes al vencimiento responde `PAYMENT_IN_PROGRESS`.
  - Sin consulta por referencia utilizable (proveedor que no la ofrece, que la retiró o que ya no está configurado) no se puede saber si un enlace vencido se pagó: **no bloquea** un enlace nuevo. Un pago del enlace viejo que aparezca después se acredita o abre incidente.
- Cambio de precio con un enlace vivo: el pago del enlace viejo se acredita si nada más puede pagar ese periodo; si no, abre `UNAPPLIED_PAYMENT`. Una transacción con incidente de dinero, abierto o resuelto, nunca se acredita sola aunque el periodo quede libre: solo con `CREDIT_NEXT_PERIOD`. `UNRESOLVED_ATTEMPT` no cuenta, porque solo indica que no había resultado.
- Modelos: `formal/checkout-expiry.tla.ts` (una obligación, dos enlaces del mismo precio, una transacción por enlace) y `formal/checkout-retry.tla.ts` (rechazo y reintento en un enlace, reemplazo por cambio de precio y webhooks perdidos). Dejan fuera la ventana de 24 h, los montos, las anulaciones y los bloqueos SQL reales.
- Si no se puede generar la firma de integridad, la transacción de base de datos se revierte y la respuesta es 502. No queda ningún intento creado.
- `Idempotency-Key` es obligatorio en el checkout.

## Wompi (primer adaptador, Checkout Web)
Validado contra el sandbox real el 2026-12-24 con `npm run sandbox:wompi` y `npm run sandbox:wompi:check`: URL de pago, firma con vencimiento, tarjeta rechazada, reintento aprobado sobre la misma obligación, un solo recibo y permiso de la caja.

- **`redirect-url` local.** El checkout responde 403 si apunta a `localhost` o `127.0.0.1`. `env.ts` no deja arrancar con esa configuración; el sandbox local omite el parámetro.
- **Consulta por referencia.** `GET /v1/transactions?reference=` funciona pero no está documentada. Solo respalda la conciliación; si Wompi la retira (400/404/422) o responde algo que no se entiende, la consulta cuenta como no disponible, no como «sin pago», y el intento sigue su ventana normal de 24 h.
- El adaptador no usa `/merchants/{key}` (deprecado). Para el token de aceptación: `GET /merchants/info` con `x-merchant-public-key`; cada token sirve una sola vez.

Pendiente antes de producción:
1. ~~Recibir un evento real~~ Hecho el 2026-12-24 en staging: checksum y `X-Event-Checksum` correctos.
2. Retorno del navegador con `redirect-url` pública, y la página que lo recibe.
3. Pagos que quedan `PENDING` (PSE, Nequi) y anulaciones.

## Nuevos proveedores (Mercado Pago, PayU, Stripe)
1. Implementar `PaymentProvider` (checkout, query, events y, opcionalmente, refunds o authorizedCharges) y declarar `capabilities`.
2. Registrarlo en `src/index.ts`.
3. Añadirlo a `test/integration/provider-contract.test.ts`.

El dominio y la persistencia no cambian.

## Débito automático (propuesta, no implementado)
La tabla `charge_authorizations` y el puerto `AuthorizedChargesPort` ya existen. El flujo propuesto:
1. El dueño autoriza un medio de pago tokenizado (por ejemplo, la fuente de pago de Wompi).
2. Una tarea `CHARGE_RENEWAL` se programa N días antes de `coverageEndsAt` y crea un intento con la misma obligación y referencia.
3. El resultado entra por el mismo webhook, consulta y aplicación.
4. Los reintentos son limitados; al agotarse, se notifica al dueño.

Falta: requisitos legales del mandato, almacenamiento de tokens fuera del POS, y la autorización 3DS o la aceptación de términos del proveedor.

## Proveedor manual
Sirve para transferencias o consignaciones. Un operador confirma en `POST /admin/manual-payments` y el pago entra por el mismo contrato y la misma aplicación idempotente.

## Incidentes conciliables
| Tipo | Origen | Resoluciones permitidas |
|---|---|---|
| `DUPLICATE_APPROVAL` | Segunda aprobación real para una obligación ya pagada | `REFUND`, `CREDIT_NEXT_PERIOD`, `NO_ACTION` |
| `UNAPPLIED_PAYMENT` | Aprobación sin obligación aplicable (anulada y ya reemplazada) | `REFUND`, `CREDIT_NEXT_PERIOD`, `NO_ACTION` |
| `AMOUNT_MISMATCH` | Monto o moneda distintos de la obligación | `REFUND`, `NO_ACTION` |
| `ORPHAN_TRANSACTION` | Referencia desconocida | `REFUND`, `NO_ACTION` |
| `PAYMENT_REVERSED` | Reverso o anulación de un pago aplicado (cobertura antes y después) | `NO_ACTION` |
| `UNRESOLVED_ATTEMPT` | Intento sin resultado tras 24 h | `NO_ACTION` |

- **Endpoints.** `GET /admin/incidents?status&storeId&limit` y `POST /admin/incidents/:id/resolve` con `{ resolution, note }`.
- **Una sola resolución.** La resolución se aplica una única vez: un segundo intento responde 409 `INCIDENT_ALREADY_RESOLVED`, también bajo concurrencia.
- **`CREDIT_NEXT_PERIOD`.**
  - Requisitos: el monto debe ser exactamente un periodo del precio vigente, la transacción debe estar `APPROVED` y no puede tener aplicación previa.
  - Efecto: crea la obligación `paidSeq + 1` y la aplica. El índice único sobre `credited_application_id` impide un doble crédito.
- **`REFUND`.** Se rechaza (422) si la transacción está pagando un periodo. Crea una solicitud de reembolso, que ejecuta un operador en el proveedor. No mueve dinero automáticamente.
- **Auditoría.** Toda resolución deja una entrada de auditoría y un evento `PAYMENT_INCIDENT` en el outbox.

## Política de reverso
- Solo se retira la parte **no consumida** del periodo reversado: `retirado = max(0, fin − max(inicio, momento del reverso))`. La cobertura baja en esa cantidad.
- Los periodos posteriores ya pagados se conservan.
- Si la cobertura resultante queda en el momento del reverso o antes, el acceso se bloquea con `PAYMENT_REVERSED` hasta un nuevo pago.
- Si el periodo ya estaba consumido, no se retira nada. El incidente queda para el cobro.
- El historial nunca se borra: la aplicación y el recibo permanecen, y la transacción queda `VOIDED`.
