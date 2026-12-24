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
| `POS_LICENSING_MODE` | `OFF` (defecto) · `OBSERVE` (solo cuenta) · `ENFORCE` (bloquea ventas nuevas) |
| `POS_LICENSE_DIR` | Carpeta de las llaves por comercio (defecto `<home>/<PATH_EXTERNAL_OS>/license`) |

Bloqueo en `ENFORCE`: ventas nuevas (`registerSalesStore` sin cuenta de mesa ni pedido en espera), abrir mesa y guardar un pedido en espera nuevo. Nunca bloquea cobrar mesas o pedidos ya abiertos, arqueos ni consultas.
