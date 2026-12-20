---
title: Revisión del flujo de pago
description: Informe de la revisión externa del flujo de pago de Setareh, ítem por ítem contra el checklist publicado.
---

**Estado: informe recibido el 2026-12-03. Veredicto: no aprobado.** La tienda
piloto se queda en `stellar:testnet`; no hay canario en `stellar:pubnet`.

Los resultados, las observaciones y el veredicto de esta página son del
revisor, copiados sin cambios de su
[informe en el issue #36](https://github.com/Micoh18/setareh/issues/36#issuecomment-7383657094).
El equipo de Setareh sólo escribe en la última sección, "Respuesta del equipo".

## Datos de la revisión

| Campo | Valor |
| --- | --- |
| Revisor | Andrés (capítulo Stellar Chile, ajeno al proyecto) |
| Fecha de solicitud | 2026-12-01 |
| Fecha de respuesta pedida | 2026-12-04 |
| Commit revisado | [`7b3dd67`](https://github.com/Micoh18/setareh/tree/7b3dd678372671d7aa13cd8ade5850c421317d3f) |
| Checklist | [Checklist de revisión del flujo de pago](/seguridad/#checklist-de-revisión-del-flujo-de-pago) |
| Fecha del informe | 2026-12-03 |
| Veredicto | **No aprobado** |
| Tiempo dedicado | Unos 40 minutos (código, docs, pruebas, auditoría, compra de testnet) |
| Cómo se hizo | Agente de código (OpenCode) con 5 bloques de revisión en paralelo, más revisión propia sobre P10, P11, P12 y P14; la compra de testnet se hizo con las herramientas MCP del comprador y con la confirmación de la persona |
| Pruebas | 132 pasan, 0 fallan · `npm run check`: ok · `npm run audit:prod`: falla |
| Compra en testnet | Orden #1014 · quote `3c8c300c-8216-49a5-a7ab-79f76ab430af` · hash [`acc4d8e5…5bdbf9`](https://horizon-testnet.stellar.org/transactions/acc4d8e5b7a57eef1f4654858d708fdb6b06065bf8a8a0612b70b2862a5bdbf9) · reintento: `409` |

## Alcance

Dentro: el camino de un pago desde el desafío `402` hasta la orden en Shopify,
la verificación en Stellar RPC y Horizon, la idempotencia, los topes por orden
y por día, el manejo de `payment_unknown`, el aislamiento entre tiendas, los
secretos y los logs, tal como están en el commit revisado.

Fuera: la wallet y el agente de la persona compradora, la seguridad de Shopify
y del facilitador x402, y la infraestructura del proveedor de despliegue.

El código de `stellar:pubnet` y del kill-switch (ítems P7 y P16) ya está en el
commit revisado y entra en el alcance. Está apagado: ninguna tienda ha estado
en pubnet y no se ha hecho ningún pago en mainnet, así que esos dos ítems se
revisan sobre el código y sus pruebas, no sobre un pago real.

Quien revisa puede ampliar o reducir este alcance; si lo hace, lo dice aquí.

## Resultado por ítem

Resultado: **conforme**, **conforme con observaciones**, **no conforme** o
**no revisado**. La columna "Estado declarado" es lo que el equipo afirma en
el checklist; el resultado es del revisor.

| # | Área | Estado declarado | Resultado | Observación |
| --- | --- | --- | --- | --- |
| P1 | Verificación en RPC y Horizon antes de completar | Se cumple con límites | Conforme con observaciones | Verificado: `verifySettlement` exige RPC+Horizon, mismo ledger, USDC del monto exacto (tests en verde). Limitación aceptada: no exige pagador ni posterioridad al quote (vinculado con P2). En pubnet los topes 5/20 USDC reducen el daño posible. |
| P2 | Un hash liquida un solo quote | No se cumple | **No conforme** | **Reproducido en local con los dobles de red**: dos quotes de 10 USDC, un solo hash informado por el facilitador, dos órdenes creadas. El camino normal (`recordSettlement`, `commerce.ts:344-351`) no comprueba que el hash no pertenezca a otro quote; sólo la conciliación lo hace (`recordReconciledSettlement`, `commerce.ts:330-337`). Corrección mínima propuesta: reusar `getQuoteIdByTransaction` en `recordSettlement` antes de escribir. Bloquea cualquier pago en mainnet. |
| P3 | Lo liquidado coincide con el quote | Se cumple con límites | Conforme con observaciones | `assertSettlementMatchesQuote` compara red, activo, destinatario y monto antes de registrar; fallo → `manual_review` sin orden (tests en verde). Limitación aceptada: compara lo declarado; la tx real la fijan RPC+Horizon (P1). Destinatario no congelado. |
| P4 | Hash de otra red, inexistente, con otro monto o visto por una sola fuente | Se cumple con límites | Conforme con observaciones | F15/F15b/F16/F17 en verde; hash de otra red o con otro monto rechazados en el acto. F16 depende de que el facilitador declare la red. |
| P5 | Idempotencia por quote y reintento concurrente | Se cumple con límites | Conforme con observaciones | Claims atómicos y UNIQUE por quote; `409` antes de firmar (`db.ts`, `http.ts`, `agent-mcp.ts`). Notas: guarda en memoria del `paying` sólo de una instancia; y no cubre lo que P2 deja abierto. |
| P6 | Topes por orden y por día antes del draft | Se cumple con límites | Conforme con observaciones | Topes por orden y por día en `assertWithinLimits`/`createQuote` y revalidación al pagar; tests I3/I4 en verde. Notas: si el total real de Shopify supera al estimate, queda draft huérfano (sin concurrencia probada); el tope diario no se reevalúa al pagar. En el chequeo público no se logró un `402` por tope (la prueba con 3 unidades fue por stock; 2 unidades, 20 USDC, se cotizaron sin error). |
| P7 | Kill-switch de pubnet | Se cumple con límites; nunca ejecutado contra pubnet | Conforme con observaciones | Código y tests de kill-switch presentes en `7b3dd67`; 4 tests en verde (`pubnet.test.ts`). Nunca ejecutado contra pubnet real. Docs desactualizadas (ver fuera del checklist). |
| P8 | Detener una tienda (`merchant disable`) | Se cumple con límites | Conforme con observaciones | `merchant disable` bloquea quotes/pagos nuevos; en vuelo terminan. Sin prueba automática de "quote deshabilitada no paga" ni de desinstalación + pago en vuelo. |
| P9 | `payment_unknown` y worker de conciliación | Se cumple con límites | Conforme con observaciones | Worker `payment_unknown` con tests en verde; plazos 30 s / 5 min. Observación: escalar a `manual_review` no vía transición sino `markManualReview` (`settlement-worker.ts:85-88`). |
| P10 | Secretos | Se cumple con límites | Conforme con observaciones | Claves de agente: hash SHA-256 en BD (`agent-keys.ts`), prefijo en logs (`log.ts:31-51`), test en verde. Primera corrida de `npm test` falló en este test (intermitente, no identificado); re-corrida completa 132/132 y test aislado en verde. |
| P11 | Logs y retención | Se cumple con límites | Conforme con observaciones | Logs: campos allowlist + scrubbers (`log.ts:31-51`); retención `purgePersonalData` (`db.ts:585`); tests en verde. |
| P12 | Aislamiento entre tiendas por clave de agente | Se cumple con límites | Conforme con observaciones | `/v1` exige agente (`http.ts:217-227`), tienda desde la clave (`http.ts:230-241`), rate limit DB (`http.ts:243-249`). `SETAREH_AGENT_AUTH=off` sólo para local (`config.ts:91-93`). Claves no expiran. |
| P13 | Cada quote se paga a la dirección de su tienda | Se cumple con límites | Conforme con observaciones | `402` y verificación usan `recipientFor` (dirección de la tienda del quote); no se congela en el quote; tests en verde. |
| P14 | Errores `500` sin texto interno | Se cumple; sin prueba automática | Conforme | 500 sin texto interno (`http.ts:393-405`); mensaje genérico; clasificación por regex. Declarado por el equipo como "conforme; sin prueba automática"; sin prueba automática añadida en esta revisión. |
| P15 | Preflight de protocolo | Se cumple con límites | Conforme con observaciones | Al arrancar, `doctor -- --verify` y `/health` publican preflight (`stellar-preflight.ts:26-35`, `http.ts:196`). Limitación: `/health` expone snapshot cacheado (`checkedAt` se mantuvo `2026-11-30T18:12:48Z` en dos llamadas distintas hoy), y `checkProtocol` no marca versiones contradictorias RPC vs Horizon (`stellar-preflight.ts:32-33`). |
| P16 | Red por tienda y por quote; pubnet apagado, con tres cerrojos y topes duros | Se cumple con límites; nunca ejecutado contra pubnet | Conforme con observaciones | Sólo `stellar:testnet` (`config.ts:97-102`); pubnet por tienda con 3 cerrojos y topes duros 5/20 USDC (`networks.ts:29-54`, `merchant-network.ts:132-148`); tests en verde (`pubnet.test.ts` 15/15). Nunca ejecutado contra pubnet real. Docs desactualizadas (ver fuera del checklist). |

## Hallazgos fuera del checklist

1. **[Media]** `Docs/seguridad.md:122-126, 327-333, 519-529`: el checklist y
   las fichas P7 y P16 están desactualizados para el commit revisado
   (`7b3dd67` ya tiene kill-switch, red por tienda y topes; el checklist apunta
   a `4dbcb50` y a 97 pruebas, y P7 y P16 dicen «en implementación»).
   Sugerencia: regenerar las fichas contra `7b3dd67` antes de publicar el
   informe.
2. **[Alta]** `backend/scripts/audit-prod.mjs:6-9` y
   `backend/package-lock.json`: `npm run audit:prod` falla por un aviso no
   aceptado en `ws` (GHSA-37g9-w4hg-h9qr, vía @x402 → viem → ws), sin excepción
   cubierta. Sugerencia: resolverlo o fijar la versión antes de cualquier
   despliegue productivo.

## Veredicto

**No aprobado.** Condiciones del revisor antes de un pago en mainnet:

- Cerrar P2 (pertenencia del hash, con su prueba) y tenerlo revisado antes del
  canario.
- Que `npm run audit:prod` quede en verde.
- Regenerar las fichas P7 y P16 del checklist contra el commit revisado.
- `doctor -- --verify` con el cerrojo de pubnet abierto y `ok: true`; humo de
  canario (compra de 1 a 2 USDC reales con `valueNotice: "USDC real"`; quote
  sobre el tope con `402` y sin draft); kill-switch sobre la tienda canaria
  según el runbook; `SETAREH_OPERATOR` definido.

Lo que el revisor no pudo comprobar:

- Un pago real en pubnet con USDC real.
- `doctor -- --verify` contra servicios reales.
- Si el despliegue público corresponde a `7b3dd67`.
- La causa exacta del fallo intermitente de su primer `npm test`.
- El subpaso del tope público con `402 order_limit_exceeded`.

## Respuesta del equipo

Escrita por el equipo de Setareh el 2026-12-03. Gracias a Andrés por el tiempo
y por reproducir P2 en vez de darlo por bueno.

| Observación | Respuesta |
| --- | --- |
| P2: un hash podía liquidar dos quotes | **Corregida** en [`d7e31d7`](https://github.com/Micoh18/setareh/commit/d7e31d7898e551ae97686ff6c5eed56ecb9d85d0) con la corrección que propuso: `recordSettlement` rechaza un hash que ya pertenece a otro quote y el quote queda en `manual_review`, sin orden. Lleva una prueba que paga dos quotes con un facilitador que repite el hash. La corrección es posterior al commit revisado y nadie externo la ha revisado todavía; el [ítem P2](/seguridad/#p2--un-hash-liquida-un-solo-quote) lo dice así |
| `npm run audit:prod` falla por `ws` | **Corregida** en [`ae43836`](https://github.com/Micoh18/setareh/commit/ae43836) (`ws` fijado en 8.23.0). El aviso apareció en nuestra auditoría el 1 de diciembre, después de fijar el commit de la revisión |
| Checklist desactualizado en `7b3dd67` | **Corregida** en `main` desde el [PR #35](https://github.com/Micoh18/setareh/pull/35), que se mergeó después de `7b3dd67`. El error fue nuestro: fijamos la revisión a un commit que no contenía su propio checklist actualizado. La próxima revisión se fija a un commit que sí lo tenga |
| Fallo intermitente del primer `npm test` (prueba de P10) | **En discusión.** No lo hemos reproducido en esa prueba. Sí reprodujimos uno parecido en otra (`merchant-cli.test.ts`): con la suite completa en paralelo, un subproceso pasó su límite de 30 segundos. Ese límite se subió; la causa del de P10 sigue sin identificar |
| P1 y P2: no se comprueba quién pagó ni que la transacción sea posterior al quote | **Corregida** el 2026-12-10: la verificación exige el pagador que firmó y que la transferencia sea posterior al quote. Sin revisión externa todavía. Antes: aceptada como riesgo en testnet. Con P2 corregido quedaba un caso: una transferencia del monto exacto a la tienda que nunca pasó por Setareh. Exige un facilitador malicioso. Está en los [riesgos abiertos](/seguridad/#riesgos-abiertos-2026-11-24) |
| P3 y P13: el destinatario no se congela en el quote | **Corregida** el 2026-12-10: el quote guarda su dirección de cobro. Sin revisión externa todavía |
| P6: el tope diario no se vuelve a evaluar al pagar; draft huérfano si el total real supera el estimado | **Corregida** el 2026-12-10: el tope diario se reevalúa al pagar y el borrador se borra. Sin revisión externa todavía |
| P8: sin prueba automática de que una tienda deshabilitada no paga un quote ya creado | **Corregida** el 2026-12-10: prueba "P8" en `isolation.test.ts`. Sigue sin prueba de que un pago en vuelo termina |
| P9: el escalamiento a `manual_review` no pasa por una transición | **Corregida** el 2026-12-10 |
| P12: las claves de agente no vencen | **Corregida** el 2026-12-10 para las claves nuevas (90 días) y el 2026-12-18 para las anteriores, que reciben vencimiento al migrar la base; desde esa fecha una clave se puede rotar con un comando. Sin revisión externa todavía |
| P15: `/health` muestra un preflight guardado desde el arranque y no marca versiones distintas entre RPC y Horizon | **Corregida** el 2026-12-10: el chequeo se repite cada 10 minutos y marca versiones distintas |
| P7 y P16: nunca ejecutados contra pubnet | De acuerdo. No se ejecutan mientras el veredicto sea "no aprobado" |

Con este veredicto no hay canario en `stellar:pubnet`. Para pedirlo de nuevo
hace falta que alguien externo revise la corrección de P2 sobre un commit que
la contenga.

## Plan de corrección

Publicado el 2026-12-09 y ajustado el 2026-12-10. La primera versión marcaba
como condición para la red principal varias observaciones que el revisor
aceptó como riesgo. Esta versión separa lo que él puso como condición de lo
que el equipo se compromete a cerrar después. Si una fecha se mueve, se anota
aquí con el motivo.

### Antes del primer pago en la red principal

Son las condiciones del veredicto, más una prueba que el equipo decidió no
dejar abierta.

| # | Condición | Estado |
| --- | --- | --- |
| 1 | P2 corregido, con su prueba | Hecho el 2026-12-03 ([PR #38](https://github.com/Micoh18/setareh/pull/38)) |
| 2 | P2 revisado por alguien externo | **Pendiente.** [Segunda revisión](/seguridad/revision-p2/), pedida a más tardar el 2026-12-18 |
| 3 | `npm run audit:prod` en verde | Hecho el 2026-12-02 |
| 4 | Fichas P7 y P16 al día | Hecho el 2026-11-30 ([PR #35](https://github.com/Micoh18/setareh/pull/35)) |
| 5 | P8: prueba de que una tienda detenida no paga una cotización ya creada | Hecho el 2026-12-10. No era condición del revisor |
| 6 | Ensayo en la red principal: `doctor -- --verify` con el cerrojo abierto, `SETAREH_OPERATOR` definido, una cotización sobre el tope que responde `402` sin crear borrador, una compra de 1 a 2 USDC reales y el kill-switch probado sobre la tienda | Pendiente. Sólo después de un veredicto favorable en el punto 2 |

Después del punto 6 vienen los tres pagos del canario, con tope de 5 USDC por
orden y 20 por día.

### Lo que el revisor dejó como observación

El revisor no puso estos puntos como condición. Se corrigieron el 2026-12-10
para llegar al canario con menos riesgos abiertos. **Ninguno ha pasado por una
revisión externa.** El detalle de cada uno, con su prueba y lo que no cubre,
está en [Cambios posteriores al commit revisado](/seguridad/#cambios-posteriores-al-commit-revisado).

| # | Qué | Estado |
| --- | --- | --- |
| 7 | P1: la transferencia verificada viene de quien firmó y es posterior al quote | Hecho el 2026-12-10 |
| 8 | P3 y P13: la dirección de cobro queda fija en el quote | Hecho el 2026-12-10 |
| 9 | P6: el tope diario se evalúa otra vez al pagar; sin borrador huérfano | Hecho el 2026-12-10 |
| 10 | P9: paso a `manual_review` por transición | Hecho el 2026-12-10 |
| 11 | P15: chequeo de protocolo repetido y aviso si RPC y Horizon difieren | Hecho el 2026-12-10 |
| 12 | P12: claves de agente con vencimiento | Hecho el 2026-12-10 para las claves nuevas y el 2026-12-18 para las anteriores, con rotación por comando |
| 13 | Fallo intermitente de la primera corrida de `npm test`: identificar la causa o declarar que no se reprodujo en 20 corridas seguidas | Pendiente, 2027-01-29 |
| 14 | P2: índice único sobre el hash de transacción en la base, como segunda barrera | Hecho el 2026-12-18 |

La tabla con el commit que cierra cada observación y el nombre de su prueba
está en [Cada observación del informe, el commit que la cierra y su prueba](/seguridad/#cada-observación-del-informe-el-commit-que-la-cierra-y-su-prueba).

No se suben los topes de 5 y 20 USDC sin que alguien externo haya revisado los
puntos 7 a 9, 12 y 14, y la tasa de cambio con fuente y hora (2026-12-18), que
no es una observación del informe pero decide cuánto se cobra.

Mientras los puntos 2 y 6 no estén cerrados, las dos tiendas se quedan en
`stellar:testnet` y el cerrojo de la red principal sigue cerrado.
