# Catálogo del POS

Decisión 2026-12-17: **un solo plan**, lo más accesible y simple de cobrar. Sin límites de cajas ni empleados: nada que explicar ni vender por niveles. Dos frecuencias. La anual equivale a 10 meses (2 gratis).

| Plan (code) | Precio (code) | Intervalo | Valor (centavos COP) | Valor |
|---|---|---|---|---|
| `pos-todo-incluido` · «Todo incluido» | `pos-mensual` | 1 mes | 2.990.000 | $29.900 |
| | `pos-anual` | 12 meses | 29.900.000 | $299.000 |

Prueba gratis: **5 días** (`trialDaysByProduct.POS = 5`, migración `20261219000001`), con todas las funciones (`trialPlanCode = null`: sin límites). Una sola prueba por tienda.

## Alta (staging; no ejecutar contra producción sin aprobación)

Requisitos: `$BILLING` (…`/api/v1/billing`) y `$ADMIN_TOKEN`.

```bash
H=(-H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json')
PLAN=$(curl -s "${H[@]}" "$BILLING/admin/plans" -d '{"code":"pos-todo-incluido","name":"Todo incluido","product":"POS","limits":{},"features":[]}' | jq -r .id)
price() { curl -s "${H[@]}" "$BILLING/admin/plans/$PLAN/prices" -d "{\"code\":\"$1\",\"interval\":{\"unit\":\"MONTH\",\"count\":$2},\"amountCents\":$3,\"currency\":\"COP\",\"label\":\"$4\"}" | jq -r .id; }
curl -s -X POST "${H[@]}" "$BILLING/admin/prices/$(price pos-mensual 1 2990000 Mensual)/publish"
curl -s -X POST "${H[@]}" "$BILLING/admin/prices/$(price pos-anual 12 29900000 Anual)/publish"
curl -s -X PATCH "${H[@]}" "$BILLING/admin/settings" -d '{"trialDaysByProduct":{"POS":5}}'
```

## Configuración del POS (front-back-server)

| Variable | Uso |
|---|---|
| `POS_BILLING_URL` | Base `…/api/v1/billing`. Sin ella el POS no cobra ni bloquea (desarrollo) |
| `POS_BILLING_ISSUER` | `iss` de los permisos (= `BILLING_ISSUER` de billing) |
| `POS_BILLING_JWKS` | JWKS público anclado (JSON o ruta). Obligatorio en producción |
| `POS_BILLING_ALLOW_REMOTE_JWKS=true` | Solo desarrollo: descarga el JWKS de billing |
| `POS_LICENSING_MODE` | `OFF` (defecto) · `OBSERVE` (solo cuenta) · `ENFORCE` (bloquea; ver abajo). El instalador usa `ENFORCE` |
| `POS_LICENSE_DIR` | Carpeta de las llaves por comercio (defecto `<home>/<PATH_EXTERNAL_OS>/license`) |

Bloqueo en `ENFORCE` (una consulta GraphQL nunca se bloquea):

- **Sin plan** (nunca activó la prueba, o el equipo fue desvinculado; no hay permiso guardado): se rechaza con `LICENSE_REQUIRED` toda mutación fuera de `OPEN_WITHOUT_PLAN` (`src/shared/infrastructure/authorization/license-gate.ts`), y también vender, abrir mesa (incluso al separar productos hacia una mesa libre), guardar un pedido en espera nuevo y agregar productos a lo abierto. Cobrar o cancelar lo que ya estaba abierto y cerrar la caja siguen permitidos, sin límite de tiempo; si queda una mesa o un pedido por cobrar también se puede abrir caja. `licenseStatus.openWork` indica si a ese usuario le quedó algo por terminar (el turno de caja solo cuenta para quien lo abrió).
- **Plan terminado** (prueba vencida, sin pago, reversado, cancelado o en revisión; solo si el permiso trae `mode=ENFORCE`): igual, pero agregar productos y cobrar solo se permite en mesas o pedidos abiertos antes del corte y hasta 2 h después de él (`openOrdersGraceSeconds`).
- **Sin verificar** (`LICENSE_UNVERIFIED`): solo se detienen las ventas nuevas; las demás mutaciones siguen abiertas.
  - Permiso vencido por falta de conexión: lo abierto sigue la misma gracia de 2 h, contada desde `offlineUntil`.
  - Permiso guardado que no se puede validar (firma o llave): lo abierto se puede cobrar sin límite, pero no agregarle productos, hasta que llegue un permiso válido o el propietario active de nuevo el equipo en `/plans`.
