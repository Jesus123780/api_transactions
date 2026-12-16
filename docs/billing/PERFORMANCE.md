# Rendimiento (mediciones reales)

**Fuente:** `test/bench/billing-bench.ts`; los datos crudos están en `perf/bench-results.json`.

**Entorno**
- Máquina: Apple M4, 10 núcleos, 16 GB, Node 24.24.0.
- Base de datos: PostgreSQL 17.12 local y desechable, con la configuración por defecto (fsync y synchronous_commit activos).
- Aplicación: pool de 20 conexiones; 32 clientes concurrentes.
- API real por HTTP en 127.0.0.1; proveedor simulado, sin latencia de red.

**Datos sintéticos** (SQL masivo; fuera de lo medido): por tienda, un dueño, una instalación, una prueba vencida y una suscripción mensual con su libro completo (obligación, transacción, intento, aplicación y recibo), 3 tareas históricas y 3 filas de auditoría. El 10 % de las suscripciones venció en la última hora: es el trabajo pendiente del scheduler.

Todas las cifras son de esta máquina y ninguna está extrapolada. En producción hay que sumar la latencia de red hacia PostgreSQL (≈0,5–2 ms por sentencia en la misma región).

## Resultados (ms)

| Suscripciones | 1.000 | 10.000 | 100.000 |
|---|---|---|---|
| Tamaño de la base de datos | 16 MB | 61 MB | 463 MB |
| Permiso HTTP secuencial, p50 / p95 / p99 | 0,71 / 1,00 / 1,36 | 0,62 / 0,73 / 1,13 | 0,85 / 1,28 / 1,69 |
| Permiso HTTP concurrente (32), p50 / p95 / p99 | 16,7 / 19,5 / 23,5 | 16,4 / 18,0 / 19,3 | 17,6 / 21,4 / 25,9 |
| Permisos por segundo (32 concurrentes) | 1.876 | 1.932 | 1.773 |
| Vencimientos procesados (4 workers) | 100 en 0,13 s | 1.000 en 0,77 s | 10.000 en 6,65 s |
| Vencimientos por segundo | 777 | 1.301 | 1.503 |
| Checkout concurrente, p50 / p95 / p99 | 22,0 / 30,0 / 31,1 | 22,4 / 26,6 / 30,8 | 21,5 / 27,6 / 30,4 |
| Aplicación de pago concurrente, p50 / p95 / p99 | 53,9 / 71,8 / 84,9 | 61,1 / 66,3 / 83,9 | 60,3 / 66,2 / 78,6 |
| Pagos aplicados por segundo | 548 | 594 | 587 |
| Entregas duplicadas (2× cada pago), p95 | 16,1 | 16,5 | 16,0 |
| Aplicación exactamente una vez | sí (89 + 1) | sí (900) | sí (900) |
| Deadlocks / sesiones esperando bloqueo (máx.) | 0 / 0 | 0 / 0 | 0 / 0 |
| Pool en concurrencia: conexiones en uso / clientes en espera (máx.) | 20 / 53 | 20 / 52 | 20 / 49 |
| RSS / heap máximos del proceso | 356 / 142 MB | 429 / 213 MB | 331 / 150 MB |

## Lectura de los resultados
- **Latencia y escala.** La latencia del permiso apenas cambia de 1.000 a 100.000: todas las lecturas son por clave e índice. Con 32 clientes concurrentes, la latencia la marca la cola del pool (20 conexiones, hasta 53 clientes esperando), no la base de datos. Para subir el throughput, aumentar `DATABASE_POOL_MAX` o añadir réplicas de la API.
- **Sentencias por operación.** Un permiso usa 9 sentencias SQL, con lectura de configuración y del plan en cada llamada. Una aplicación de pago usa 37, en una sola transacción, todas por clave. Cachear la configuración durante unos segundos ahorraría 1 sentencia por permiso; hoy no hace falta.
- **Workers.** Cada worker procesa su lote en serie: 200 tareas tardan ≈0,55 s en el p95. El rendimiento crece con el número de workers gracias a `SKIP LOCKED`. Con 100.000 tiendas que vencen el mismo instante (peor caso, todas mensuales y ancladas igual), 4 workers tardarían ≈66 s. Esto es una estimación a partir de la tasa medida, no una medición.
- **Memoria.** Las cifras de memoria incluyen el compilador de ts-node del propio benchmark. La API compilada usa menos.

## Planes de ejecución (EXPLAIN ANALYZE, 100.000)
| Consulta | Plan | ms |
|---|---|---|
| Instalación por id | Index Scan `installations_installation_id_key` | 0,022 |
| Tienda | Index Scan `stores_pkey` | 0,008 |
| Prueba | Index Scan `trials_pkey` | 0,008 |
| Suscripción por tienda | Index Scan `subscriptions_store_id_key` | 0,007 |
| Reclamo de tareas (`FOR UPDATE SKIP LOCKED`) | Index Scan `due_tasks_pending_run_idx` | 0,831 |
| Intento por referencia | Index Scan `payment_attempts_reference_uq` | 0,008 |
| Recibos por tienda | Index Scan `payment_receipts_store_idx` | 0,006 |
| Configuración, planes y precios | Seq Scan (tablas de pocas filas: catálogo y configuración) | ≤ 0,006 |

**Corrección aplicada.** El reclamo de tareas hacía un `Incremental Sort` y tardaba 2,27 ms con 100.000 suscripciones. Se sustituyó el índice parcial `(run_at)` por `(run_at, id)` en la migración `20261214000001`, que coincide con el orden del reclamo: el sort desaparece y el tiempo baja a 0,83–0,90 ms.

## No medido
- Wompi real (red y latencia del proveedor).
- PostgreSQL gestionado (TLS, red).
- Varias réplicas de la API.
- Carga sostenida durante horas (VACUUM, crecimiento de `audit_log` y `due_tasks` terminadas).
