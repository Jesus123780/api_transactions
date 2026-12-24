# Producto PARKING en billing

La suscripción del sistema de parqueadero (repos `parking-server` y `parking-admin`) reutiliza el mismo motor que el POS: catálogo, prueba, renovaciones, pagos (Wompi), permisos firmados, instalaciones y auditoría. La única dimensión nueva es `product` (migración `20261218000001-billing-products`): tiendas y planes llevan `POS` o `PARKING`. El checkout, el cambio de precio y el enrolamiento rechazan mezclar productos.

## Entitlements que lee el parqueadero

El permiso firmado lleva `plan.limits` y `plan.features`. El parqueadero solo interpreta estas claves (`parking-server/src/modules/licensing/domain/entitlements.ts`):

| Clave | Significado |
|---|---|
| `features: module.parking`, `module.wash` | Módulos que el plan habilita |
| `limits.maxModules` | Módulos activos a la vez (1 = el cliente elige uno) |
| `limits.maxTablets` | Tablets o celulares vinculados activos (el equipo servidor no cuenta) |
| `limits.maxRegisters` | Instalaciones servidor por tienda (lo aplica billing en el enrolamiento) |

Un límite ausente es ilimitado.

## Catálogo propuesto

Precios en centavos de COP. Anual = 10 meses.

| Plan (code) | maxModules | maxTablets | maxRegisters | Mensual | Anual |
|---|---|---|---|---|---|
| `parking-esencial` | 1 | 1 | 1 | 4.900.000 (49.000) | 49.000.000 (490.000) |
| `parking-completo` | 2 | 5 | 1 | 8.900.000 (89.000) | 89.000.000 (890.000) |
| `parking-trial` (solo prueba, sin precio) | 2 | 5 | 1 | — | — |

## Alta del catálogo (staging; no ejecutar contra producción sin aprobación)

Requisitos: `$BILLING` (por ejemplo `https://.../api/v1/billing`) y `$ADMIN_TOKEN`.

```bash
H=(-H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json')
FEATURES='["module.parking","module.wash"]'

plan() { curl -s "${H[@]}" "$BILLING/admin/plans" -d "{\"code\":\"$1\",\"name\":\"$2\",\"product\":\"PARKING\",\"limits\":$3,\"features\":$FEATURES}" | jq -r .id; }
price() { curl -s "${H[@]}" "$BILLING/admin/plans/$1/prices" -d "{\"code\":\"$2\",\"interval\":{\"unit\":\"MONTH\",\"count\":$3},\"amountCents\":$4,\"currency\":\"COP\",\"label\":\"$5\"}" | jq -r .id; }
publish() { curl -s -X POST "${H[@]}" "$BILLING/admin/prices/$1/publish"; }

ESENCIAL=$(plan parking-esencial Esencial '{"maxModules":1,"maxTablets":1,"maxRegisters":1}')
COMPLETO=$(plan parking-completo Completo '{"maxModules":2,"maxTablets":5,"maxRegisters":1}')
plan parking-trial 'Prueba' '{"maxModules":2,"maxTablets":5,"maxRegisters":1}'

publish "$(price "$ESENCIAL" parking-esencial-m 1 4900000 Mensual)"
publish "$(price "$ESENCIAL" parking-esencial-a 12 49000000 Anual)"
publish "$(price "$COMPLETO" parking-completo-m 1 8900000 Mensual)"
publish "$(price "$COMPLETO" parking-completo-a 12 89000000 Anual)"

curl -s -X PATCH "${H[@]}" "$BILLING/admin/settings" -d '{"trialPlanCodeByProduct":{"PARKING":"parking-trial"}}'
```

## Configuración del parqueadero

| Variable | Uso |
|---|---|
| `PARKING_BILLING_URL` | Base `/api/v1/billing`. Sin ella el parqueadero funciona sin licenciamiento (desarrollo) |
| `PARKING_BILLING_ISSUER` | `iss` de los permisos (debe coincidir con billing) |
| `PARKING_BILLING_JWKS` | JWKS público anclado (JSON o ruta). Obligatorio en producción |
| `PARKING_BILLING_ALLOW_REMOTE_JWKS=true` | Solo desarrollo: descarga el JWKS de billing |
| `PARKING_BROKER_URL` | auth-broker-service (por defecto el desplegado) |
| `PARKING_LICENSE_AUTO_REFRESH=false` | Desactiva la renovación automática |
