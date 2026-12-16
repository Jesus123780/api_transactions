# PLAN — Suscripciones por tienda en `api_transactions`

Modo: **PLAN, solo lectura**. No se modificó el repositorio, no se usaron credenciales ni se llamó a Wompi.
Fecha: 2026-12-13. Copia de trabajo: `/Volumes/Externo/projects/api_transactions` (clon nuevo).

Convención: **[H]** hecho verificado en código · **[S]** supuesto · **[P]** propuesta · **[D]** decisión comercial pendiente.

---

## 0. Recomendación y decisiones pendientes

**Recomendación.**
1. Evolucionar `api_transactions` a un monolito modular. Añadir `src/modules/billing/` con arquitectura hexagonal y el contexto de viajes aislado en `src/modules/legacy-rides/`, sin cambiar sus rutas.
2. Usar PostgreSQL administrado como única base. No habrá colas al inicio: un *scheduler* con `SELECT … FOR UPDATE SKIP LOCKED` sobre una tabla de tareas cubre vencimientos, avisos y conciliación.
3. MVP de pago: **Wompi Checkout Web** por el valor completo del ciclo, con renovación manual. El débito automático (fuentes de pago) será una entrega posterior e independiente.
4. POS: **permiso firmado (Ed25519/JWS)** que se verifica localmente. Incluye `entitledUntil` (corte comercial) y `refreshBy` (tolerancia técnica). La terminal hace cumplir el corte aunque esté desconectada. El pago se reconoce al reconectar.
5. **Antes de cualquier trabajo [H]:** el repositorio es público y versiona `.env` y `.env.development`. Hay que revocar y rotar todas las credenciales (§2.2).

**Decisiones comerciales pendientes [D].**
| # | Decisión | Valor inicial propuesto |
|---|---|---|
| D1 | Pago tardío de una renovación: ¿se reancla en la fecha de aprobación o se conserva el ancla y se cobra el tiempo suspendido? | Reanclar en la aprobación, sin cobrar el tiempo suspendido (igual que tras la prueba) |
| D2 | Gracia comercial en renovaciones | 0 días (configurable por tarifa) |
| D3 | Varios periodos vencidos | No se acumulan. Solo se cobra el ciclo nuevo (consecuencia de D1) |
| D4 | Cambio inmediato de frecuencia con prorrateo | No en el MVP. El cambio aplica al final de la vigencia |
| D5 | Reembolso y contracargo de un periodo ya consumido | Bloqueo `PAYMENT_REVERSED` desde la fecha del evento, sin efecto retroactivo |
| D6 | Antiabuso de la prueba (misma persona, varias tiendas) | Una prueba por `cloudStoreId`. Señales blandas (cuenta propietaria, NIT) solo como alerta |
| D7 | Facturación electrónica DIAN de la suscripción | Fuera del alcance. El comprobante de pago no es una factura |

---

## 1. Verificación del proyecto (hechos)

| Punto | Resultado |
|---|---|
| Remoto / rama / commit | `origin https://github.com/Jesus123780/api_transactions.git`, `main` en `8ad2cb2` (= referencia). Último push: 2024-03-04. Árbol limpio. Sin otras ramas. |
| Copia local previa | No existía. Se clonó en `/Volumes/Externo/projects/api_transactions`. |
| POS | Accesible en `/Volumes/Externo/projects/front-back-server` (rama `feat/supplier-form-redesign`, no se tocó). `auth-broker-service` también es accesible. |

### 1.1 Hallazgos verificados en `api_transactions`

**Arranque, dependencias y despliegue**
- `package.json`: `express` está en **devDependencies**. El `Dockerfile` ejecuta `npm prune --production`, así que la imagen final no trae `express` y `npm start` (`node build/src/index.js`) falla. [H]
- `Dockerfile` usa `node:16.17.0`. El código usa `fetch` global (`src/domain/transaction/index.ts`) y `crypto.subtle` (`src/domain/ride/helpers/index.ts:96`), que requieren Node ≥ 18. CI (`.github/workflows/pepelines.yml`) usa 20.8.1 solo en `validate-commit`. El job `build` no fija la versión. [H]
- `src/utils/enCrypt.ts` usa `crypto.createCipher`/`createDecipher`, que no existen en Node 22. [H]
- `build/` y `dist/` están versionados (aunque `/build` está en `.gitignore`), igual que `tokenizedCardId.json`. [H]
- El script `swagger` ejecuta `tsoa spec` sin `tsoa.json`. La documentación real sale de `swagger-jsdoc` en `swagger.ts`. `tsoa` sobra. [H]

**Rutas registradas vs documentadas** (`src/routes/index.ts`)
| Montaje | Registrado | Documentado en swagger |
|---|---|---|
| `/api/v1/wompi` | `GET /transaction/` → `createTransaction`; `POST /transaction/tokens/cards` → `tokensCards` | `POST /transaction` → `createTransactionLink` (**no está enrutado**; además le falta el prefijo) |
| `/api/v1/ride` | `POST /createRide/` | `POST /api/v1/ride/createRide` |
| `/api/v1/users`, `/api/v1/driver` | userRider, driver | coinciden |

**`src/domain/transaction/index.ts` + `controller/transaction/index.ts`** [H]
- `createTransaction(transactionData)` está montado como handler de Express con **GET**. Recibe `req` como `transactionData`, lo serializa entero hacia Wompi, devuelve un objeto y **nunca responde** (`res` no se usa), así que la petición queda colgada. Crear cobros con GET viola la idempotencia HTTP.
- `tokensCards()` está montado como POST. Tokeniza una **tarjeta fija** (`4242…`, CVC `123`, titular de ejemplo), no recibe `req` y tampoco responde.
- `createTransactionLink`: importe fijo `500000`, nombre `'Pay Ride'`, campos de ejemplo («Número de Apartamento»). Compara un string con una RegExp (`type === INVALID_ACCESS_TOKEN`), lo que siempre da falso.
- Los `fetch` no envían `Content-Type: application/json`. Hay mezcla de transporte HTTP, configuración (`process.env.*`) y tipos de Wompi en el mismo archivo.
- `getPresignedAcceptanceToken` usa `GET /merchants/{public_key}`. Según la documentación, ese endpoint **deja de estar disponible el 31-oct-2026**; el vigente es `GET /merchants/info` con el header `x-merchant-public-key`. Solo obtiene `presigned_acceptance` y falta `presigned_personal_data_auth`, que ahora es obligatorio.
- `createIntegrityFirm` (`ride/helpers/index.ts:82`) concatena `reference+amount+"COP"+secret`, con la moneda fija. Si falla, **devuelve el mensaje de error como firma**.

**`src/domain/ride/index.ts`** [H]
- `createRide` crea un `Ride` en la base, tokeniza la tarjeta fija y crea una `payment_source` y una transacción con `recurrent: true`, importe calculado por distancia y referencia de `Math.random` (`generateRandomCode`). Es el flujo de viajes: no se reutiliza para suscripciones.

**`src/domain/repositories/repositories_sequelize.ts`** [H]
- El dialecto viene de `DIALECT_DB`. Instala `pg` y `mysql2`. En PostgreSQL usa `ssl.rejectUnauthorized: false` (TLS sin verificar) y `logging: true` (vuelca SQL con datos). No hay migraciones; `sync()` está comentado. No se pudo verificar el motor desplegado (habría que leer valores secretos). [S: PostgreSQL]

**Pruebas** (`src/tests/*.test.ts`) [H]
- Usan Supertest contra `server` real, **sin dobles**. Llegan a la base de `.env` y a Wompi, y envían un **correo personal real** como dato de prueba. Esperan `amount_in_cents === 1419646` y `status === 'PENDING'`, lo que depende del proveedor externo. `npm test` ejecuta `tsc && jest`.

### 1.2 Seguridad — prioridad 0
- [H] `.env` y `.env.development` están versionados desde `179a633`/`363eba2` (2024-02-27), aunque están en `.gitignore`. Claves presentes (**no se leyeron sus valores**): `DIALECT_DB, PORT_DB, HOST_DB, NAME_DB, USER_DB, PASS_DB, SECRET_KEY, URL_API_WOMPI, URL_API_WOMPI_PAYMENT_CLIENT, PUBLIC_KEY_WOMPI, PRIVATE_KEY_WOMPI` y, solo en `.env`, `INTEGRITY_FIRM`.
- No se determinó si las llaves son de sandbox o de producción, porque eso requería inspeccionar los valores. **Tratar todas como comprometidas.**
- Acciones propuestas (las ejecuta el propietario, no el agente):
  1. Revocar y rotar en Wompi la llave privada, el secreto de integridad y el de eventos de **ambos** ambientes. Rotar la contraseña de la base y `SECRET_KEY`. Si `SECRET_KEY` cifró IDs persistidos, planear un re-cifrado.
  2. Revisar el uso: transacciones y *payment sources* creadas en Wompi desde 2024-02-27 que no se reconozcan, y registros de conexión de la base.
  3. Retirar del seguimiento con `git rm --cached .env .env.development tokenizedCardId.json` y retirar `build/ dist/`. **No reescribir el historial** sin autorización; el secreto ya es público y la rotación es la mitigación real (ver la guía de GitHub).
  4. Activar *secret scanning* y *push protection* en el repositorio.
  5. Plantilla `.env.example` (sin valores):
```dotenv
NODE_ENV=development
PORT=3000
DATABASE_URL=                 # postgres://… ; TLS verificado
DATABASE_CA_CERT_PATH=
BILLING_TIMEZONE=America/Bogota
WOMPI_ENV=sandbox             # sandbox|production
WOMPI_API_BASE=https://sandbox.wompi.co/v1
WOMPI_PUBLIC_KEY=             # pub_test_…
WOMPI_PRIVATE_KEY=            # prv_test_…
WOMPI_INTEGRITY_SECRET=       # test_integrity_…
WOMPI_EVENTS_SECRET=          # test_events_…
WOMPI_CHECKOUT_REDIRECT_URL=
ENTITLEMENT_SIGNING_KEY_PATH= # Ed25519 privada (KMS/Secrets Manager en prod)
ENTITLEMENT_KEY_ID=
OWNER_AUTH_ISSUER=            # emisor de identidad del propietario (p. ej. auth-broker)
OWNER_AUTH_JWKS_URL=
LEGACY_RIDES_ENABLED=true
LEGACY_ID_CIPHER_KEY=         # antes SECRET_KEY
```

### 1.3 Matriz de componentes
| Componente | Acción | Detalle |
|---|---|---|
| `src/server/index.ts` (helmet, cors, morgan, swagger-ui) | **Adaptar** | CORS restringido, límite de body de 1 MB (hoy 50 MB), body crudo para el webhook, `requestId`, manejador de errores |
| `src/routes/index.ts` | **Adaptar** | Añadir `/api/v1/billing`. Conservar las rutas existentes |
| `src/controller/transaction`, `domain/transaction` | **Aislar** → `modules/legacy-rides` | Conservar el contrato actual. Marcar `GET /transaction` y `POST /tokens/cards` como obsoletos y proponer su retirada aparte. No se reutilizan |
| `createPaymentSource`, `getPresignedAcceptanceToken`, `createIntegrityFirm` | **Reescribir como adaptador** | `modules/billing/infrastructure/wompi/*`, sin `process.env` dentro, con moneda parametrizada y el endpoint `/merchants/info` |
| `domain/ride`, `driver`, `userRider`, modelos `Ride/RideRequest/driver/users` | **Aislar** | `modules/legacy-rides`, detrás de `LEGACY_RIDES_ENABLED` |
| `repositories_sequelize.ts` | **Adaptar** | `DATABASE_URL`, TLS verificado, `logging` desactivado en prod, **migraciones versionadas** (Umzug o sequelize-cli) |
| `utils/enCrypt.ts` | **Adaptar** | Pasar a `createCipheriv` (AES-256-GCM) con compatibilidad de lectura del formato viejo; solo legacy |
| `swagger.ts`, `tsoa` | **Adaptar / retirar `tsoa`** | OpenAPI 3 por módulo; añadir rutas `billing` |
| Tests actuales | **Aislar** | Mover a `tests/legacy/` con dobles de Wompi y base de prueba; quitar el correo real |
| `Dockerfile`, CI | **Adaptar** | Node 20 LTS, `express` en dependencies, `npm ci`, jobs de lint/typecheck/test |
| `modules/billing/**` | **Añadir** | Ver §4 |

### 1.4 Hallazgos del POS (`front-back-server`) relevantes [H]
- Identidad de tienda: `idStore` UUID (`modules/store/infrastructure/db/sequelize/models/sequelize-model.ts:98`) **generado localmente**, así que no prueba pertenencia.
- Instalación: `POS_INSTALLATION_ID` (UUID v1–8) en `modules/auth/infrastructure/services/identity-broker.service.ts:84`. Se envía al broker de identidad.
- Identidad global del propietario: `auth-broker-service` (Vercel) emite una aserción RS256 de corta vida tras verificar Google OIDC. Es el punto natural para probar quién es el propietario.
- Autorización: tabla deny-by-default `shared/infrastructure/authorization/operation-policies.ts` aplicada en `authorize.ts` (`enforcePolicy`, `applyAuthorization`). Operaciones clave: `registerSalesStore`, `createOrder` (`:433`), `openCashSession`, `recordCashMovement` (`:296`).
- Sesiones: JWT local (`modules/auth/infrastructure/services/jwt-token.service.ts`). Los eventos de acceso se emiten por WS (`shared/infrastructure/realtime/access-changed.subscription.ts`).

**Cómo vincular instalación ↔ tienda global** [P]:
1. Al iniciar, el backend local genera un par **Ed25519 por instalación** y guarda la privada en almacenamiento del sistema (Electron `safeStorage`).
2. El propietario se autentica con el broker (Google). El backend local recibe la aserción firmada y la reenvía a `POST /billing/v1/installations/enroll` junto con `installationId`, `devicePublicKey`, `localStoreId` y una prueba de posesión (nonce firmado).
3. La nube verifica la aserción (JWKS del broker, `aud`, `exp`, `nonce`) y resuelve o crea `owner_account` por `sub`/correo verificado. Con eso crea o asocia un **`cloudStoreId`** (UUID emitido por la nube) y registra la instalación.
4. Desde entonces, toda llamada de la terminal va firmada con la llave del dispositivo (JWT corto `iss=installationId`, `aud=billing`, `jti`, `iat`). `localStoreId` se trata como etiqueta, nunca como prueba.
5. Una segunda caja de la misma tienda se enrola con un **código de vinculación** de un solo uso que emite el propietario (o vía LAN desde la caja principal, con aprobación del propietario).

---

## 2. Reglas de negocio formalizadas

### 2.1 Tiempo
- Los instantes se persisten en UTC (`timestamptz`). Los límites se calculan en `America/Bogota` (UTC−5, sin horario de verano, pero se usa la base IANA, no un offset fijo).
- Periodos `[start, end)`. Cálculo **desde el ancla**, nunca iterativo: `end_n = clamp(anchorLocal + n·intervalo)`. Si el día del ancla no existe en el mes destino, se usa el último día válido y en el mes siguiente se recupera el día original.
- Librería [P]: `luxon` (`DateTime.plus({months})` ya limita al fin de mes; el cálculo desde el ancla garantiza la recuperación).
- Reloj inyectable (`Clock` port), así que ninguna regla llama a `new Date()`.

### 2.2 Prueba
- Única por `cloudStoreId` (`UNIQUE(store_id)` en `trials`). La crea la primera activación confirmada por la nube: `trialEndsAt = trialStartedAt + 15 días calendario en Bogotá, misma hora`. Es idempotente: reintentos, reinstalaciones y nuevas terminales leen la misma fila.
- `TRIALING` no crea obligaciones ni transacciones. Avisos a T−3 días y T−1 día si no hay compra confirmada.
- Compra durante la prueba: una obligación con `period_start = trialEndsAt`. El estado sigue `TRIALING` con `pendingPlanStartsAt`; al llegar `trialEndsAt` pasa a `ACTIVE` sin cobro nuevo. Un intento rechazado o pendiente no altera la prueba.
- Vencida sin pago: `TRIAL_EXPIRED`, saldo 0, sin mora. Si paga después: `period_start = max(trialEndsAt, approvedAt)`.
- Transición única: la transición se hace con `UPDATE subscriptions SET … WHERE id=? AND version=?` (bloqueo optimista) dentro de la misma transacción que aplica el pago. Ver §4.4.

### 2.3 Intervalos
`interval_unit ∈ {DAY, WEEK, MONTH}`, `interval_count > 0`. Anual = `MONTH×12`, bienal = `MONTH×24`. Personalizada = cualquier combinación publicada por el administrador. El dominio solo conoce `(unit, count)`, así que añadir «cuatrimestral» es insertar una fila en `plan_prices`.

### 2.4 Cobertura y renovación
Campos separados en `subscriptions`: `coverage_ends_at` (fin pagado), `next_charge_at` (cuándo se abre la siguiente obligación o aviso), `current_obligation_due_at`.
- Renovación anticipada: `period_start = coverage_ends_at`. Una obligación por `(subscription_id, period_start)`.
- Pago tardío (D1): `period_start = approvedAt` y el ancla se reinicia. Sin cobro del tiempo suspendido.
- Cambio de frecuencia: fila en `scheduled_changes` con `effective_at = coverage_ends_at`. Las obligaciones abiertas de la tarifa vieja con `period_start ≥ effective_at` se anulan (`VOIDED`, motivo `PRICE_CHANGED`).
- Cancelar la renovación: `cancel_at_period_end = true`. El acceso sigue hasta `coverage_ends_at` y no se abren obligaciones nuevas.

### 2.5 Estados

**Suscripción:** `TRIALING → ACTIVE → PAST_DUE(gracia) → SUSPENDED`; `TRIALING → TRIAL_EXPIRED`; `* → CANCELED` (fin de cobertura con cancelación). Bloqueo administrativo como **bandera ortogonal** `admin_hold` (no es un estado de deuda).
**Obligación:** `OPEN → PAID | VOIDED | EXPIRED`; `PAID → REVERSED`.
**Intento:** `CREATED → PENDING → APPROVED | DECLINED | ERROR | VOIDED | EXPIRED`; `UNKNOWN` (timeout) → se concilia.
**Permiso (derivado, no persistido como verdad):** `ALLOWED` si `admin_hold = false` y `now < entitledUntil`, donde `entitledUntil = max(trialEndsAt si no expiró, coverage_ends_at + grace)`. Si no se cumple, `BLOCKED(reason)` con `reason ∈ {TRIAL_EXPIRED, UNPAID, PAYMENT_REVERSED, ADMIN_HOLD, CANCELED}`.

| Evento | Condición | Efecto | Recuperación |
|---|---|---|---|
| `TrialActivated` | No existe trial para la tienda | Crea trial y sub `TRIALING` | — (idempotente) |
| `PaymentApproved` (verificado) | Obligación `OPEN`, importe/moneda/referencia coinciden | Obligación `PAID` y `payment_application` única; cobertura extendida; sub `ACTIVE` (o `TRIALING` con plan reservado); permiso nueva versión | — |
| `PaymentApproved` | Obligación ya `PAID` por otra transacción | Registrar `DUPLICATE_APPROVAL` y abrir caso de reembolso | Reembolso manual o automático (puerto `Refunds`) |
| `PaymentDeclined/Error` | Cualquiera | Intento cerrado; **sin cambio de cobertura** | El usuario reintenta |
| `TrialDeadlineReached` | Sin compra aplicada | `TRIAL_EXPIRED` | Pago → `ACTIVE` desde la aprobación |
| `CoverageEnded` | `now ≥ coverage_ends_at + grace` y sin obligación pagada para el periodo siguiente | `SUSPENDED` | Pago → `ACTIVE` (D1) |
| `CoverageEnded` | `cancel_at_period_end` | `CANCELED` | Nueva contratación |
| `PaymentVoided/Refunded/Chargeback` | Obligación `PAID` | Obligación `REVERSED`; si cubría el periodo vigente → `SUSPENDED(PAYMENT_REVERSED)` desde el evento | Nuevo pago |
| `AdminHoldSet/Cleared` | Rol plataforma | Bandera; el pago no la quita | Liberación manual auditada |

Reglas: un rechazo nunca acorta la cobertura; un pago aplicado a un periodo antiguo no habilita si `coverage_ends_at` sigue en el pasado; el permiso se calcula siempre con `now`, no con el estado guardado, así que respeta el corte aunque el *job* se retrase.

---

## 3. Diagramas

```mermaid
flowchart LR
  subgraph Tienda
    POS1[Caja 1 Electron] --- LB[(Backend local + SQLite)]
    POS2[Caja 2] --- LB
  end
  LB -- HTTPS firmado por dispositivo --> API[api_transactions /api/v1/billing]
  Owner[Portal propietario web/móvil] -- OIDC --> Broker[auth-broker-service]
  Owner --> API
  API --> DB[(PostgreSQL)]
  API -- worker in-process --> DB
  API -- Checkout/consulta --> Wompi
  Wompi -- webhook transaction.updated --> API
  API -- JWKS Ed25519 --> LB
```

```mermaid
sequenceDiagram
  autonumber
  participant POS as Backend POS
  participant API as Billing API
  participant DB as Postgres
  POS->>API: POST /installations/enroll (aserción broker, devicePubKey)
  API->>DB: upsert owner, store, installation
  POS->>API: POST /stores/{id}/trial (Idempotency-Key)
  API->>DB: INSERT trials ON CONFLICT(store_id) DO NOTHING; SELECT
  API-->>POS: trialEndsAt + permiso firmado (entitledUntil=trialEndsAt)
```

```mermaid
sequenceDiagram
  autonumber
  participant O as Propietario
  participant API
  participant DB
  participant W as Wompi
  O->>API: POST /subscriptions/{id}/checkout {priceId} (Idempotency-Key)
  API->>DB: obligación OPEN (sub, period_start) UNIQUE + intento + referencia
  API-->>O: parámetros Checkout (importe del servidor, firma integridad)
  O->>W: paga
  W->>API: webhook transaction.updated
  API->>DB: guarda evento (UNIQUE) y responde 200
  API->>W: GET /transactions/{id} (llave privada)
  API->>DB: TX: aplica pago una vez, extiende cobertura, nueva versión de permiso
  O->>API: GET /checkout-attempts/{id} (página de retorno: solo informa)
```

```mermaid
sequenceDiagram
  autonumber
  participant J as Scheduler
  participant DB
  participant POS
  participant API
  J->>DB: tareas due (SKIP LOCKED)
  J->>DB: sub SUSPENDED si no hay pago aplicado (versión optimista)
  Note over POS: aun sin conexión, POS bloquea en entitledUntil del último permiso
  POS->>API: GET /entitlement (cada 5 min suspendida / botón "Verificar pago")
  API-->>POS: permiso v+1 entitledUntil futuro → POS reactiva
```

---

## 4. Diseño del servicio

### 4.1 Infraestructura AWS inicial de bajo costo [P]
- **App Runner** (o ECS Fargate con 1 tarea) con la imagen Docker, y **RDS PostgreSQL** `db.t4g.micro` con Multi-AZ apagado al inicio, backups de 7 días y PITR.
- Secretos en **Secrets Manager**. Llave de firma del permiso en **KMS** (asimétrica `ECC_NIST_P256`/ES256 si KMS no ofrece Ed25519 en la región; el algoritmo es parametrizable vía `kid`).
- Scheduler dentro del proceso (cada minuto) con lease en tabla. Para pocas instancias, *EventBridge Scheduler* puede invocar `POST /internal/jobs/tick` como respaldo.
- Métricas que justifican crecer: con > 2 instancias o p95 del tick > 30 s, separar el worker; con picos de webhooks > 50/s o reintentos > 1 %, usar SQS; con CPU de RDS > 60 % sostenido o lecturas de permiso > 200/s, réplica de lectura o caché del permiso.

### 4.2 Árbol objetivo (N = nuevo, M = modificado, = existente)
```
src/
  index.ts                         M  arranque + worker opcional (WORKER_ENABLED)
  server/index.ts                  M  raw body webhook, errores, CORS
  routes/index.ts                  M  monta /api/v1/billing y legacy
  config/env.ts                    N  validación de entorno (zod)
  shared/
    clock.ts                       N  Clock port + SystemClock/FixedClock
    db/sequelize.ts                N  (reemplaza domain/repositories/repositories_sequelize.ts) M
    db/migrations/*.ts             N  Umzug
    http/idempotency.ts            N  middleware Idempotency-Key
    http/errors.ts                 N
  modules/
    billing/
      domain/
        calendar.ts                N  addInterval(anchor,unit,count,n,tz)
        subscription.ts            N  agregado + transiciones puras
        obligation.ts, attempt.ts  N
        entitlement.ts             N  derivePermission(sub, trial, now)
        errors.ts, events.ts       N
      application/
        activate-trial.ts          N
        start-checkout.ts          N
        apply-verified-payment.ts  N
        schedule-price-change.ts   N
        cancel-renewal.ts          N
        get-entitlement.ts         N
        run-due-tasks.ts           N
        reconcile-attempts.ts      N
        ports/
          repositories.ts          N  SubscriptionRepo, ObligationRepo, … , UnitOfWork
          payment-checkout.ts      N  createCheckout(input) → CheckoutSession
          payment-query.ts         N  getTransaction(id), findByReference(ref)
          payment-events.ts        N  verifyAndParse(raw, headers) → ProviderEvent
          payment-refunds.ts       N  (opcional por proveedor)
          authorized-charges.ts    N  (fase posterior)
          entitlement-signer.ts    N
          owner-identity.ts        N  verifica aserción del broker
      infrastructure/
        sequelize/models/*.ts      N
        sequelize/*-repository.ts  N
        wompi/wompi-http.ts        N  cliente HTTP (timeouts, Content-Type)
        wompi/wompi-checkout.ts    N
        wompi/wompi-query.ts       N
        wompi/wompi-events.ts      N  checksum X-Event-Checksum
        manual/manual-provider.ts  N  segundo adaptador (solo pago manual)
        signing/kms-signer.ts      N; local-ed25519-signer.ts N
        jobs/scheduler.ts          N
      interfaces/http/
        routes.ts, controllers/*.ts, schemas.ts  N
        openapi.yaml               N
      main/container.ts            N  composición de dependencias
    legacy-rides/                  ← src/controller/{ride,driver,user,transaction}, src/domain/** (movidos sin cambiar contratos)
tests/
  billing/unit/*.test.ts           N  calendario, transiciones, permiso
  billing/integration/*.test.ts    N  Postgres en Testcontainers
  billing/contract/payment-provider.contract.ts N (lo ejecutan Wompi-fake y manual)
  billing/pos-consumer.test.ts     N  simula al POS
  legacy/*.test.ts                 M  con dobles
docs/billing/{PLAN.md,CONFIG.md,MIGRATIONS.md,POS-CONTRACT.md} N
```

### 4.3 Modelo relacional (PostgreSQL)
| Tabla | Columnas clave | Restricciones / índices |
|---|---|---|
| `owner_accounts` | id, identity_sub, email_verified | UNIQUE(identity_issuer, identity_sub) |
| `stores` | id (cloudStoreId), owner_id, local_store_id, name, admin_hold, admin_hold_reason | idx(owner_id) |
| `installations` | id, store_id, installation_id, public_key, status, last_seen_at | UNIQUE(installation_id); idx(store_id) |
| `plans` | id, code, features jsonb, active | UNIQUE(code) |
| `plan_prices` | id, plan_id, version, interval_unit, interval_count, amount_cents bigint, currency char(3), grace_days, published_at, retired_at | UNIQUE(plan_id, interval_unit, interval_count, version); CHECK(amount_cents>0, interval_count>0) |
| `trials` | store_id PK, started_at, ends_at, activated_by_installation | PK = una sola prueba |
| `subscriptions` | id, store_id, status, price_id, anchor_at, coverage_ends_at, next_action_at, cancel_at_period_end, version int | UNIQUE(store_id) WHERE status<>'CANCELED'; **idx(next_action_at) WHERE status IN (...)** |
| `scheduled_changes` | id, subscription_id, new_price_id, effective_at, status | UNIQUE(subscription_id) WHERE status='PENDING' |
| `periods` | id, subscription_id, start_at, end_at, price_snapshot jsonb | UNIQUE(subscription_id, start_at); EXCLUDE USING gist (subscription_id WITH =, tstzrange(start_at,end_at) WITH &&) |
| `obligations` | id, subscription_id, period_start_at, amount_cents, currency, price_snapshot jsonb, status, due_at | **UNIQUE(subscription_id, period_start_at)** + UNIQUE parcial (subscription_id) WHERE status='OPEN'. `kind ∈ {RENEWAL, FIRST, REACTIVATION}`; en `REACTIVATION` el `period_start_at` es NULL hasta aplicar el pago (se fija = `approvedAt`) |
| `payment_attempts` | id, obligation_id, provider, reference, status, idempotency_key, created_at | UNIQUE(provider, reference); UNIQUE(idempotency_key) |
| `provider_transactions` | id, provider, provider_tx_id, reference, status, amount_cents, currency, approved_at, raw jsonb | UNIQUE(provider, provider_tx_id) |
| `payment_applications` | id, obligation_id, provider_transaction_id, applied_at | **UNIQUE(obligation_id)**; **UNIQUE(provider_transaction_id)** |
| `provider_events` | id, provider, event_key (sha256 del cuerpo o provider_tx_id+status+timestamp), received_at, verified, processed_at, error | UNIQUE(provider, event_key) |
| `charge_authorizations` | id, store_id, provider, source_ref, scope (amount_max, interval), consented_at, revoked_at | fase posterior |
| `entitlement_versions` | store_id, seq bigint, entitled_until, reason, issued_at | PK(store_id, seq) |
| `due_tasks` | id, kind, subject_id, run_at, locked_until, attempts | UNIQUE(kind, subject_id, run_at); idx(run_at) WHERE done=false |
| `idempotency_keys` | key, actor, request_hash, response, created_at | PK(actor, key) |
| `audit_log` | id, actor, action, subject, before, after, at | append-only (sin UPDATE/DELETE por grant) |

Garantías: **una obligación por periodo** (`UNIQUE(subscription_id, period_start_at)`); **una sola aplicación por pago y por obligación** (dos UNIQUE en `payment_applications`); la extensión de cobertura ocurre en la misma transacción que el INSERT de la aplicación, así que un evento duplicado choca con el UNIQUE y no suma un año.

### 4.4 Concurrencia
- `apply-verified-payment`: transacción `SERIALIZABLE` (o `READ COMMITTED` + `SELECT … FOR UPDATE` sobre `subscriptions`). Pasos: lock sub → INSERT aplicación (si hay conflicto, devuelve «ya aplicado») → recalcula cobertura → `version+1` → nueva `entitlement_versions.seq`.
- Suspensión: el job toma la misma fila con `FOR UPDATE SKIP LOCKED`. Si un pago la tiene bloqueada, la salta y reintenta; después de obtener el lock **revalida** `now ≥ coverage_ends_at + grace` y que no haya aplicación nueva. Como el permiso se deriva de `coverage_ends_at` y `now`, aunque el job suspenda «tarde» o «de más», el permiso emitido es correcto.
- Workers: `SELECT id FROM due_tasks WHERE run_at <= now() AND done=false AND (locked_until IS NULL OR locked_until < now()) ORDER BY run_at LIMIT 200 FOR UPDATE SKIP LOCKED`, `locked_until = now()+2min`. Las tareas omitidas se recuperan porque la consulta usa `<= now()`. Un *sweeper* diario reconstruye las tareas desde `subscriptions.next_action_at` por si acaso.

### 4.5 Contratos `/api/v1/billing` (todos JSON; las mutaciones exigen `Idempotency-Key`)
| Contrato | Actor / autorización | Datos mínimos | Errores | Idempotencia |
|---|---|---|---|---|
| `POST /installations/enroll` | Backend POS + aserción broker | assertion, installationId, devicePublicKey, localStoreId, nonceSig | 401 assertion, 409 instalación de otra tienda | por installationId |
| `POST /stores/{storeId}/trial` | Instalación (JWT dispositivo) | — | 403 no pertenece, 409 ya tuvo plan pago | natural (UNIQUE store) |
| `GET /stores/{storeId}/trial` | Instalación o propietario | — | 404 | lectura |
| `GET /plans/prices` | Público/propietario | — | — | lectura |
| `POST /stores/{storeId}/checkout` | Propietario (JWT broker) | priceId, returnUrl | 409 obligación ya pagada para el periodo, 422 tarifa retirada | Idempotency-Key + obligación UNIQUE |
| `GET /checkout-attempts/{id}` | Propietario | — | 404 | lectura; concilia si está `PENDING` > 2 min |
| `POST /subscriptions/{id}/price-change` | Propietario | priceId | 409 cambio pendiente | Idempotency-Key |
| `DELETE /subscriptions/{id}/price-change` | Propietario | — | 404 | natural |
| `POST /subscriptions/{id}/cancel-renewal` / `resume-renewal` | Propietario | — | — | natural |
| `GET /stores/{storeId}/entitlement` | Instalación | `If-None-Match: seq` | 403 | lectura; 304 si no cambió |
| `POST /webhooks/wompi` | Wompi (checksum) | evento crudo | 401 checksum (responder 200 tras persistir si es válido) | UNIQUE event_key |
| `GET/POST /admin/subscriptions…`, `POST /admin/stores/{id}/hold` | Plataforma (rol interno) | motivo | — | Idempotency-Key + auditoría |

**Ejemplo: contratación anual (tienda B, 2026-12-15 09:00 Bogotá).**
```http
POST /api/v1/billing/stores/st_B/checkout
Idempotency-Key: 7f1c…
{ "priceId": "price_pos_annual_v1", "returnUrl": "https://portal/…/return" }
```
```json
201 {
  "attemptId": "att_01", "obligationId": "obl_01",
  "period": { "start": "2026-12-15T14:00:00Z", "end": "2027-12-15T14:00:00Z" },
  "amount": { "cents": 120000000, "currency": "COP" },
  "provider": "wompi",
  "checkout": { "url": "https://checkout.wompi.co/p/", "params": {
    "public-key": "pub_test_…", "currency": "COP", "amount-in-cents": 120000000,
    "reference": "sub_st_B_obl_01_a1", "signature:integrity": "<sha256>",
    "redirect-url": "https://portal/…/return?attempt=att_01", "expiration-time": "2026-12-15T15:00:00Z" } },
  "status": "PENDING"
}
```
(El precio es ilustrativo. Si el pago queda aprobado, `coverageEndsAt=2027-12-15T14:00:00Z`, con una sola obligación y sin `next_charge` intermedio.)

**Ejemplo: cambio de mensual a anual a mitad de mes.**
```http
POST /api/v1/billing/subscriptions/sub_A/price-change
Idempotency-Key: 91ab…
{ "priceId": "price_pos_annual_v1" }
```
```json
202 { "scheduledChange": { "id": "chg_1", "newPriceId": "price_pos_annual_v1",
  "effectiveAt": "2027-02-28T14:00:00Z", "status": "PENDING" },
  "currentCoverageEndsAt": "2027-02-28T14:00:00Z",
  "voidedObligations": [], "nextAction": "CHECKOUT_ANNUAL_AVAILABLE_FROM_NOW" }
```
El propietario puede pagar el anual de inmediato. Esa obligación tiene `period_start = 2027-02-28T14:00Z` y no se genera una obligación mensual para ese periodo.

---

## 5. Wompi como primer adaptador

Fuentes (leídas el 2026-12-13): *Widget y Checkout Web* (pasos 2–5), *Ambientes y llaves*, *Eventos* (Seguridad, Manejar un evento), *Seguimiento de transacciones*, *Fuentes de pago*, *Tokens de aceptación*, *Reintento de pago*.

- **Checkout Web.** Parámetros obligatorios: `public-key, currency, amount-in-cents, reference, signature:integrity`. Opcionales: `redirect-url, expiration-time`. Firma: `SHA256(reference + amountInCents + currency [+ expirationTime] + integritySecret)`, calculada **en el servidor**. La referencia es única (`sub_{store}_{obligation}_{attemptN}`). El `redirect-url` añade `?id=`, pero **no valida el pago**.
- **Ambientes.** Sandbox `https://sandbox.wompi.co/v1` (`pub_test_`, `prv_test_`, `test_integrity_`, `test_events_`). Producción `https://production.wompi.co/v1` (`*_prod_*`). Al arrancar se valida que los prefijos coincidan con `WOMPI_ENV`, y si no, el servicio no arranca.
- **Eventos.** `transaction.updated`. El checksum es `SHA256(concat(valores de signature.properties en data) + timestamp + eventsSecret)` y debe coincidir con `X-Event-Checksum`/`signature.checksum`. Se usan las properties **de cada evento**, no una lista fija. Wompi reintenta hasta 3 veces en 24 h (30 min, 3 h, 24 h) si no recibe 200. La documentación no menciona duplicados ni orden, así que se asumen ambos [S]. El flujo es: persistir crudo → 200 → procesar asíncrono → **consultar `GET /transactions/{id}` con llave privada** antes de acreditar. El evento es solo un aviso.
- **Seguimiento.** `GET /v1/transactions/{id}` solo con llave privada. Estados finales: `APPROVED, DECLINED, VOIDED, ERROR`; `PENDING` sigue en curso. La documentación leída **no documenta búsqueda por referencia**: hay que validarlo en sandbox (página *referencia/transacciones* pendiente de leer). Mientras tanto, la conciliación de intentos sin `provider_tx_id` usa el `id` recibido en el redirect o el evento, y se marca `UNKNOWN` para revisión.
- **Reintento.** Una referencia puede tener una transacción declinada y luego otra aprobada (con otro medio, en un plazo de 3 min). Por eso: `provider_transactions` se indexa por `provider_tx_id`, no por referencia; el intento pasa a `APPROVED` si **alguna** transacción de su referencia queda aprobada; un `DECLINED` que llega después de un `APPROVED` de la misma referencia se registra y no cambia nada (estados de intento monotónicos: un estado final aprobado no retrocede).
- **Timeout incierto.** El intento queda en `UNKNOWN`. No se crea otro intento para esa obligación hasta conciliar (job cada 2 min durante 30 min y luego cada hora durante 24 h). Si siguen sin aparecer transacciones, se marca `EXPIRED` y se permite un intento nuevo con otra referencia.
- **Dos aprobaciones para el mismo periodo.** La segunda choca con `UNIQUE(obligation_id)`. Se registra `DUPLICATE_APPROVAL`, se alerta y se aplica la política [D]: reembolso (por defecto) o crédito hacia el siguiente periodo. Nunca se extiende la cobertura dos veces.
- **Tokens de aceptación.** Usar `GET /merchants/info` con `x-merchant-public-key`. El endpoint viejo quedó obsoleto el 31-oct-2026, y `createRide` lo sigue usando (riesgo legacy). Para fuentes de pago hacen falta `acceptance_token` y `accept_personal_auth`, con aceptación explícita del usuario (casillas).
- **Débito automático (entrega aparte).** Wompi permite crear `payment_sources` (tarjeta, Nequi; DaviPlata requiere activación comercial) y cobrar desde el backend con `payment_source_id`. **Wompi no programa nada: el calendario es de `api_transactions`.** La autorización propia (`charge_authorizations`) guarda el alcance: tarifa, monto máximo, frecuencia y fecha de consentimiento. Un cambio de precio o frecuencia que supere ese alcance exige un consentimiento nuevo. La revocación se hace en el portal y anula la fuente (`VOIDED`). Hay que verificar con Wompi la habilitación de cobros recurrentes (COF) en la cuenta; la documentación leída no lo confirma de forma literal. Sin esa capacidad, se mantiene la renovación manual.
- **Segundo adaptador «manual».** Implementa solo `PaymentCheckout` (genera una referencia e instrucciones) y `PaymentQuery` (lee lo que confirmó un administrador). Archivos: `infrastructure/manual/manual-provider.ts`, su registro en `main/container.ts` y una fila en `providers`. No se toca el dominio ni el POS. Debe pasar `tests/billing/contract/payment-provider.contract.ts`: importe del servidor, referencia única, verificación previa a la acreditación, idempotencia ante una confirmación duplicada y rechazo de un importe o moneda distintos.

---

## 6. Integración con el POS

### 6.1 Política
| Opción | Ventaja | Problema |
|---|---|---|
| Conexión obligatoria en el corte | Simple, revocación inmediata | Una caída de internet o de la nube bloquea ventas legítimas |
| **Permiso firmado verificable localmente** (recomendado) | Opera sin conexión, corte determinista | La revocación no llega a una terminal desconectada |

Permiso (JWS EdDSA/ES256): `{ iss, aud:"pos", kid, storeId, installationId, seq, status, reason, trialEndsAt?, coverageEndsAt, entitledUntil, refreshBy, hardOfflineUntil, iat }`.
- `entitledUntil` es el corte comercial (`trialEndsAt` en prueba). La terminal **bloquea al llegar ahí aunque esté desconectada**.
- `refreshBy = iat + 24 h`. Pasado ese momento sin renovar, aparece un aviso de «sin verificación» y **se sigue operando** si `now < entitledUntil`.
- `hardOfflineUntil = min(entitledUntil, iat + 7 d)`. Pasado ese límite, el bloqueo es técnico (`OFFLINE_UNVERIFIED`), distinto de `UNPAID`, y el mensaje no habla de deuda.
- Cuantificación: una terminal desconectada opera como máximo 7 días después de su último permiso y nunca más allá del corte pagado. Una revocación (contracargo, bloqueo administrativo) tarda en aplicarse como máximo 7 días si la terminal no se conecta, que es el límite inherente al modo sin conexión. El pago se reconoce al reconectar: polling cada 5 min si está suspendida, cada 60 min si está activa, más el botón «Verificar pago» y un refresco al iniciar.
- Anti-rollback: el POS guarda el `seq` máximo y rechaza permisos con `seq` menor (respuestas viejas que llegan tarde). Reloj: guarda la mayor hora confiable vista (`iat` del servidor y su propio reloj monotónico acumulado). Si el reloj del sistema queda por debajo, usa ese máximo, así que atrasar el reloj no extiende el corte. Rotación de llaves: JWKS con `kid`, dos llaves activas durante la transición y una llave pública de arranque incluida en la app.
- Copia local mínima: tabla `billing_entitlement` (un registro: jws, seq, maxTrustedTime). Sin datos de pago.
- Una reinstalación genera un `installationId` nuevo que se enrola y recibe el permiso vigente de la tienda; la prueba no se reinicia.

### 6.2 Cumplimiento en el backend del POS [P]
Se añade una política `entitled` que se compone con las de `operation-policies.ts`. `enforcePolicy` (`authorize.ts:181`) consulta un `EntitlementGuard` local (sin llamada remota) para las operaciones comerciales nuevas: `registerSalesStore`, `createOrder`, `openCashSession`, la creación de pedidos y mesas, y las importaciones masivas. Responde con el error tipado `STORE_ENTITLEMENT_BLOCKED{reason}`.

### 6.3 Matriz de acciones
| Acción | ALLOWED | BLOCKED (cajero) | BLOCKED (propietario) |
|---|---|---|---|
| Venta nueva / pedido nuevo | Sí | No | No |
| Completar pedido abierto o cobro en curso (iniciado antes del corte) | Sí | **Sí** (ventana de 2 h) | Sí |
| Abrir caja | Sí | No | No |
| Cerrar caja / arqueo | Sí | Sí | Sí |
| Devoluciones / cancelaciones | Sí | No | Sí (auditoría) |
| Consultas, reportes, historial | Sí | Sí (solo lectura) | Sí |
| Exportación de datos | Sí | No | Sí |
| Soporte / diagnóstico | Sí | Sí | Sí |
| Ver estado y pagar suscripción | — | Ve «Tienda suspendida: contacte al propietario» | Ve deuda, fecha de corte, botón Pagar (QR o enlace al portal) |

### 6.4 Alta gradual
1. **Observación:** el POS consulta y registra el permiso, pero no bloquea. Métrica: `would_block` por tienda.
2. **Avisos:** se muestran banners al propietario.
3. **Cumplimiento** por cohorte, con la bandera remota `enforcement=on` firmada dentro del permiso.
- Los comercios existentes se migran con una cobertura de cortesía (p. ej. 30 días) en lugar de una prueba. Un fallo de vinculación produce `status=UNLINKED`, que **no bloquea** y dispara una alerta.
- Interruptor de emergencia: `enforcement=off` global en la nube. El POS en modo `UNVERIFIED` nunca bloquea si el último permiso válido estaba en observación.
- Alertas: tiendas bloqueadas por hora, comparadas con el histórico; si aumentan más de 3σ, se pausa el cumplimiento automáticamente.
- Reversión: desplegar la versión anterior del POS o apagar la bandera. Los pagos y las obligaciones no se borran.

---

## 7. Ejemplo recorrido (hora de Bogotá; UTC = +5 h)

**Tienda A, mensual.** Ancla el día 31 a las 09:00. `coverage_ends_at = 2027-01-31 09:00`, gracia 0. Caja A1 en línea, caja A2 sin conexión desde el 30-ene.
- 31-ene 09:00: el permiso de A1 y el de A2 tienen `entitledUntil = 31-ene 09:00`. **Las dos cajas bloquean ventas nuevas** (A2 por su copia local). El job marca `SUSPENDED` en la nube y se pueden cerrar las cajas.
- 09:40: el propietario abre el portal en el celular y elige mensual → obligación de reactivación `OPEN` (por D1 el inicio no se fija al crearla: será la fecha de aprobación) → intento con referencia R.
- 09:41: la transacción T1 sale **DECLINED** (tarjeta) y el propietario reintenta con Nequi: T2 **APPROVED** a las 09:43, con la misma referencia R.
- Llega el evento T2 APPROVED: se persiste, se consulta T2 (APPROVED, importe y moneda correctos) y en una transacción se aplica el pago. Cobertura hasta `2027-02-28 09:43` (31 → 28 por fin de mes), sub `ACTIVE`, permiso `seq+1`.
- Llega el evento T2 duplicado: choca con `UNIQUE(event_key)` o con `payment_applications.provider_transaction_id`, y **no se suma otro mes**.
- Llega tarde el evento T1 DECLINED: se registra `provider_transactions(T1)`. El intento ya está `APPROVED`, así que no cambia nada.
- A1 (en línea) recibe el permiso nuevo en ≤ 5 min o al pulsar «Verificar pago» y vuelve a vender. A2 sigue bloqueada mientras no tenga conexión, mostrando «Pago pendiente de verificar: conecte a internet». Al reconectar, descarga `seq+1` y se reactiva.
- **Próximo corte de A: 2027-02-28 09:43**, y después el 31-mar 09:43 (se recupera el día 31).
- Con la alternativa D1 = conservar el ancla, el corte sería el 28-feb 09:00.

**Tienda B, anual** pagado el 15-dic-2026 a las 09:00. Su cobertura llega hasta el **15-dic-2027 09:00** y no le afecta nada de lo que pasa en A: suscripción, obligaciones y permisos son por tienda. Si renueva el 1-dic-2027, la cobertura queda hasta el 15-dic-2028 09:00.

---

## 8. Plan por fases

| Fase | Repo | Contenido | Dependencias | Pruebas | Aceptación medible | Reversión |
|---|---|---|---|---|---|---|
| **F0 Seguridad** | api_transactions + consolas | Rotar y revocar credenciales, `git rm --cached`, `.env.example`, secret scanning | Propietario | — | 0 secretos rastreados (`git ls-files` y gitleaks limpios); llaves viejas revocadas | n/a |
| **F1 Base técnica** | api_transactions | Node 20, express en dependencies, Dockerfile, CI lint/typecheck/test, Postgres de prueba (Testcontainers), migraciones Umzug, tests legacy con dobles, `Clock` | F0 | legacy en verde sin red | `npm ci && npm run build && npm test` sin acceso a red externa | revert de commit |
| **F2 Dominio billing** | api_transactions | calendario, transiciones, permiso, pruebas de las tablas §9 con FixedClock | F1 | unitarias | 100 % de los casos §9 en verde | módulo inerte |
| **F3 Flujo vertical sandbox-free** | api_transactions | modelos, casos de uso, HTTP, scheduler, proveedor **fake**, firma local Ed25519, prueba consumidora POS | F2 | integración + concurrencia + contrato | dos tiendas, todos los intervalos, cambio de frecuencia, renovación, suspensión y reactivación; 0 dobles aplicaciones en 1000 eventos duplicados concurrentes | flag `BILLING_ENABLED=false` |
| **F4 Adaptador Wompi** | api_transactions | checkout, eventos, consulta, conciliación; **solo sandbox** | F3 + credenciales sandbox nuevas | contrato con fake; E2E sandbox manual | pago sandbox aplicado vía webhook y consulta; firma rechazada → 401 | desregistrar adaptador |
| **F5 Portal propietario** | nuevo front o módulo web | consultar deuda, pagar, comprobantes | F4 | E2E | pago desde móvil reactiva en < 5 min | ocultar portal |
| **F6 POS observación** | front-back-server (entrega aparte) | enrolamiento, guard `entitled` en modo observación | F3 | unit/E2E POS | 0 bloqueos; métricas `would_block` | flag |
| **F7 Piloto** | ambos | 5–10 tiendas con cumplimiento activo | F5–F6 | monitoreo | 0 suspensiones inesperadas en 30 días | `enforcement=off` |
| **F8 Extensiones** | api_transactions | débito automático, prorrateo, reembolsos automáticos, réplicas | piloto | — | — | flags |

---

## 9. Pruebas de aceptación (reloj controlado)

| Caso | Esperado (Bogotá) |
|---|---|
| Dos cajas activan la tienda 2027-03-01 09:00 | Una prueba hasta 2027-03-16 09:00 (`14:00Z`). Reinstalar conserva la fecha |
| Paga anual 2027-03-10 durante la prueba | Un pago. Periodo 2027-03-16 09:00 → 2028-03-16 09:00. Sin segundo cargo |
| Prueba vence sin compra | `ALLOWED` en 08:59:59.999. `BLOCKED(TRIAL_EXPIRED)` a las 09:00. Saldo 0. Historial intacto |
| Primer pago mensual aprobado 2027-03-20 14:00 tras vencer | `ACTIVE`, cobertura hasta 2027-04-20 14:00 |
| Anual desde 2026-12-15 09:00 | Hasta 2027-12-15 09:00. Una obligación. 0 obligaciones intermedias |
| Renovación anual pagada 2027-12-01 | Hasta 2028-12-15 09:00. Evento duplicado → sin cambios |
| Anual sin renovar, gracia 0 | `SUSPENDED` en 2027-12-15 09:00. Checkout disponible |
| Mensual → anual a mitad de mes | Anual empieza en el siguiente corte si se paga. 0 obligaciones mensuales para ese periodo |
| Ancla 2027-01-31 mensual | 2027-02-28, 2027-03-31 |
| Personalizada 4 meses desde 2027-03-01 | Segundo periodo 2027-07-01 |
| Ancla 2028-02-29 anual | 2029-02-28, 2032-02-29 |

**Adicionales.**
- Concurrencia: 50 aprobaciones duplicadas en paralelo dan 1 aplicación. Pago y suspensión simultáneos terminan en `ACTIVE`. Dos workers no procesan la misma tarea.
- Aislamiento: el impago de A no cambia el permiso de B. Una instalación de A no puede leer ni pagar B (403).
- Caída del proveedor: un timeout deja `UNKNOWN` y no se permite un nuevo intento hasta conciliar.
- Recuperación: con el worker detenido 6 h, el permiso sigue cortando a tiempo y al reanudar se procesan las tareas pendientes.

**Métricas** (son objetivos, no resultados medidos):
- `duplicate_charge_total`: objetivo 0.
- `reconciliation_pending_age_p95`: < 30 min.
- `reactivation_latency_p95` (de la aprobación al permiso en la nube): < 60 s. De la aprobación a una terminal en línea: < 5 min.
- `unexpected_suspensions`: 0.

**Carga:** 10 000 suscripciones con el mismo `coverage_ends_at`. Objetivo: procesar todas en < 5 min con un worker y lotes de 200 en `db.t4g.micro`. No se ha medido; se medirá en F3.

---

## 10. Primeras tareas implementables (en orden)
1. F0: el propietario rota y revoca credenciales. En una rama `chore/remove-tracked-secrets`: `git rm --cached` de `.env*`, `tokenizedCardId.json`, `build/`, `dist/`, más `.env.example`.
2. `fix/runtime-baseline`: mover `express` a dependencies, Node 20 en Dockerfile y CI, `npm ci`, quitar `tsoa`, Jest con `testPathIgnorePatterns` para los tests legacy de red.
3. `shared/clock.ts`, `config/env.ts` (zod) y el arnés Testcontainers Postgres + Umzug.
4. `billing/domain/calendar.ts` con las pruebas de la §9 (ancla, 29-feb, intervalos).
5. `billing/domain/subscription.ts` + `entitlement.ts` (transiciones puras) con sus pruebas.
6. Migración inicial `billing_*` y repositorios.
7. Casos de uso `activate-trial`, `start-checkout`, `apply-verified-payment` con proveedor fake y firma local, más la prueba consumidora del POS.

## 11. Preguntas que cambian el diseño
1. **D1:** ante un pago tardío, ¿reanclamos en la fecha de aprobación (sin cobrar el tiempo suspendido) o conservamos el ancla original?
2. ¿Las llaves expuestas en `.env` eran de producción con dinero real? Si lo eran, la revisión de uso es urgente.
3. ¿La identidad del propietario será siempre la cuenta Google del `auth-broker-service`, o hace falta un login propio del portal?
4. ¿Ventana permitida para completar pedidos y cobros iniciados antes del corte (propuesta: 2 h) y límite sin conexión (propuesta: 7 días)?
5. ¿La suscripción requiere factura electrónica DIAN emitida por la empresa? Si la requiere, se añade un puerto de facturación a la obligación pagada.
