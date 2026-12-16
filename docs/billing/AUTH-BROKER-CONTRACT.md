# Contrato con auth-broker-service (sin cambios en el broker todavía)

La API trata al broker como un proveedor de identidad detrás del puerto `IdentityAssertionVerifier`. El dominio no conoce Google.

## Aserción que la API acepta (RS256)
| Claim | Valor |
|---|---|
| `iss` | `IDENTITY_BROKER_ISSUER` (URL del broker) |
| `aud` | `IDENTITY_PORTAL_AUDIENCE` para sesión del portal; **el `installationId`** para enrolar un POS |
| `sub` | id estable del usuario en el broker |
| `email`, `email_verified` | `email_verified` debe ser `true` |
| `jti` | único; la API lo consume una sola vez (`used_token_ids`) |
| `iat`, `exp` | vida ≤ 300 s (recomendado 60 s); tolerancia de reloj 30 s |

La API conoce solo la llave pública RSA (`IDENTITY_BROKER_PUBLIC_KEY_PATH`).

## Sin cambios en el broker (decisión 2026-12-16)
- **Enrolamiento:** la aserción actual (`aud = installationId`) se acepta tal cual. El backend del POS la reenvía a `/installations/enroll` dentro de su vida útil (60 s). Cada servicio consume el `jti` por separado.
- **Portal del propietario:** se abre desde una caja enrolada con un enlace de un solo uso (POS-CONTRACT §6). No hace falta una aserción con `aud` de portal.
- **Rotación de la llave del broker:** manual. Se actualiza `IDENTITY_BROKER_PUBLIC_KEY_PATH` en billing en la misma ventana en que el broker cambia su llave.

## Mejoras opcionales en el broker (no necesarias para operar)
1. Emitir esta aserción después del login de Google, con `aud` elegido por el cliente entre una lista permitida (portal o `installationId` con formato UUID).
2. Publicar la llave pública o un JWKS con `kid` para poder rotarla. La API acepta hoy un PEM; el soporte de JWKS es un cambio pequeño en `broker-identity.ts`.
3. No reenviar tokens de Google a la API.

## Sesión del propietario
`POST /api/v1/billing/auth/owner/session { assertion }` devuelve un token HS256 (`aud=billing-owner`) que dura `OWNER_SESSION_TTL_SECONDS`. Todas las rutas `/owner/*` comprueban la propiedad de la tienda y responden 404 cuando la tienda no es del propietario.
