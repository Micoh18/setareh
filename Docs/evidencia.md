---
title: Evidencia pública de referencia
description: Trazas verificables del entorno de referencia y límites de lo que demuestran.
---

## Alcance de esta evidencia

Estas transacciones son liquidaciones internas de referencia ejecutadas en
`stellar:testnet` durante el desarrollo de Setareh. Permiten comprobar que el
flujo técnico produjo transacciones exitosas en Stellar. **No** acreditan un
piloto independiente, una venta comercial, fulfillment de una orden ni uso en
mainnet. Desde el sprint de noviembre hay además compras hechas por personas
ajenas al proyecto desde su propio computador, en testnet, sin dinero real y sin
despacho. El único pago en la red principal es un
[ensayo del equipo](#primer-pago-en-la-red-principal).

No se publican IDs de quotes, direcciones, datos de la tienda, compradores,
productos ni receipts crudos. Esa separación permite hacer verificable la
liquidación sin exponer información operativa o personal.

## Transacciones Stellar testnet

| Fecha (UTC) | Activo y monto | Transacción | Ledger |
| --- | --- | --- | --- |
| 2026-10-01 18:55:47 | USDC testnet · 4.5000000 | [`ff6177…f65001`](https://horizon-testnet.stellar.org/transactions/ff61775d6db907bd3a5ede8a69f8fdb882693c0bd39e185d34ccbfba78f65001) | 4,971,472 |
| 2026-10-01 23:18:47 | USDC testnet · 15.0000000 | [`3063f6…4842be`](https://horizon-testnet.stellar.org/transactions/3063f64132db89c90d2bbf1a8b96f7801ac0837c68b6a9f84f380a7b424842be) | 4,974,628 |
| 2026-10-26 01:10:12 | USDC testnet · 15.0000000 | [`0f1260…d7d41f`](https://horizon-testnet.stellar.org/transactions/0f12600a192ef219137a667dde25631bc42bd26569dab066c256b88036d7d41f) | 5,390,685 |
| 2026-10-27 00:56:32 | USDC testnet · 10.0000000 | [`2faf68…bed52f`](https://horizon-testnet.stellar.org/transactions/2faf68f8e2946d26153a3658281486063b18508ff629173554df539864bed52f) | 5,407,801 |
| 2026-11-05 02:18:00 | USDC testnet · 4.0000000 | [`641805…36c6eb`](https://horizon-testnet.stellar.org/transactions/6418057b75cbf85fa0058fe81a902e4cf018805958c06b128c9e1c4a9936c6eb) | 5,564,288 |
| 2026-11-06 21:07:16 | USDC testnet · 8.0000000 | [`917dbf…d007cec`](https://horizon-testnet.stellar.org/transactions/917dbf9b448f93bcfa8cd690979523731efbb4477a05f7f3bcc453163d007cec) | 5,595,119 |
| 2026-11-08 13:40:57 | USDC testnet · 4.0000000 | [`374e3b…606736`](https://horizon-testnet.stellar.org/transactions/374e3b35329bf6362eb4284fde4b0dd30bdf61b735bf9de053232fb4a1606736) | 5,624,323 |
| 2026-11-20 18:24:15 | USDC testnet · 4.0000000 | [`a777b8…6bf90e`](https://horizon-testnet.stellar.org/transactions/a777b8f12e3fd19beeacb5877ae4767e76b7cf6e35ddee891f351320e06bf90e) | 5,835,083 |
| 2026-11-22 19:08:11 | USDC testnet · 10.0000000 | [`5dbbf4…849d54`](https://horizon-testnet.stellar.org/transactions/5dbbf48b1e3a242f54a1086216f4f3190b0b9a2c7469943fe781e27bc1849d54) | 5,870,170 |
| 2026-11-25 00:52:57 | USDC testnet · 10.0000000 | [`24cc80…c78e9e`](https://horizon-testnet.stellar.org/transactions/24cc803a7ee352d414bf08b09a8861c414b01540e4dc45e768604305f2c78e9e) | 5,908,867 |
| 2026-11-25 03:36:03 | USDC testnet · 10.0000000 | [`68d70c…375bc1`](https://horizon-testnet.stellar.org/transactions/68d70c085ae8a563dfebff1673810143eaa699db947e080269aa110471375bc1) | 5,910,824 |
| 2026-12-02 23:50:42 | USDC testnet · 10.0000000 | [`60d2eb…2f9970`](https://horizon-testnet.stellar.org/transactions/60d2ebd2393e1c1c5b1a714bb0038b1db784f1caff455c1677a7995ac42f9970) | 6,046,359 |
| 2026-12-03 14:46:32 | USDC testnet · 10.0000000 | [`acc4d8…5bdbf9`](https://horizon-testnet.stellar.org/transactions/acc4d8e5b7a57eef1f4654858d708fdb6b06065bf8a8a0612b70b2862a5bdbf9) | 6,057,109 |
| 2026-12-09 00:07:00 | USDC testnet · 10.0000000 | [`faf37f…f70738`](https://horizon-testnet.stellar.org/transactions/faf37f3f2dfbbc72872b64a14471c2f9b953db7aea6294689a9e48e4c4f70738) | 6,150,234 |
| 2026-12-09 00:42:30 | USDC testnet · 10.0000000 | [`ccda6e…355e30`](https://horizon-testnet.stellar.org/transactions/ccda6ef335196816f658622fcb80cb0fbe326be0ba1020e43182ec2020355e30) | 6,150,660 |

Las de octubre 26 y 27 se ejecutaron contra el entorno publicado
(`api.setareh.site`) con el código de la semana 2, cada una seguida de un
reintento del mismo quote que fue rechazado con `409` sin segundo cobro ni
segunda orden; las órdenes Shopify resultantes son `#1003` y `#1004`. Las dos
de noviembre son las de la semana 3, pagadas por un agente a través del MCP
del lado comprador: la del día 5 contra el entorno publicado (orden `#1005`,
conciliada contra la red tras un `504` del facilitador) y la del día 6 contra
una instancia local conectada a la misma tienda y a la misma red (orden
`#1006`, seguida de un reintento rechazado con `409`). La del 8 de noviembre
es la compra de humo de la semana 4, hecha contra el entorno publicado justo
después de que la persona dueña de la tienda reinstalara la app desde su
propia sesión (orden `#1007`, conciliada contra la red tras otro `504` del
facilitador, seguida de un reintento rechazado con `409`). Las ocho
transacciones desde el 20 de noviembre son del sprint de noviembre y se
explican en [Sprint de noviembre](#sprint-de-noviembre). Todas
las trazas deben mostrar `successful: true` en Horizon. Stellar testnet puede
reiniciarse o borrar historial; esta página no debe interpretarse como
evidencia duradera de fondos reales.

## Artefactos públicos del MVP

- [Modelo de amenazas](/seguridad/): activos, límites, mitigaciones y riesgos
  residuales del flujo.
- [Runbook operativo](/runbook/): preparación, ejecución y recuperación.
- [CI del repositorio](https://github.com/Micoh18/setareh/actions/workflows/ci.yml): instala,
  audita dependencias de producción, verifica backend, revisa que `Docs/` no
  publique secretos y construye este portal.
- [`build-info.json`](/build-info.json): hash exacto del commit que produjo el
  sitio desplegado. Tras cada subida se debe comprobar que coincida con la
  revisión revisada en GitHub.

## Entorno de piloto y CI

Semana 1 del sprint: servicio desplegable, configuración por entorno, guía de
release y CI. Estado al 20 de octubre de 2026:

| Evidencia | Dónde comprobarla |
| --- | --- |
| URL del entorno HTTPS | `https://api.setareh.site/health` responde `{"ok":true,"service":"setareh","network":"stellar:testnet"}`; `http://` redirige con `301` |
| Guía de despliegue sin secretos | [Despliegue y release](/operaciones/despliegue/) |
| Configuración para agentes | [Usar el entorno publicado](/agentes/checkout/#usar-el-entorno-publicado) |
| CI por cambio | [Pull request #1](https://github.com/Micoh18/setareh/pull/1); ejecuciones en verde para `400fc93` ([run](https://github.com/Micoh18/setareh/actions/runs/39361385460)), `3b8e77a` ([run](https://github.com/Micoh18/setareh/actions/runs/39361595515)), `2082d9c` ([run](https://github.com/Micoh18/setareh/actions/runs/39445624748)), `c64e061` ([run](https://github.com/Micoh18/setareh/actions/runs/39468296438)) y `f92a28e` ([run](https://github.com/Micoh18/setareh/actions/runs/39477544196)); `main` cerró la semana en `27d9341` con CI en verde y sin advertencias ([run](https://github.com/Micoh18/setareh/actions/runs/39969922445)) |
| Pruebas automatizadas | 35 pruebas en `backend/src/*.test.ts`, incluidas OAuth (firma, dominio, cifrado, replay, renovación) y límite de peticiones |
| Instalación Shopify sin compartir secretos | La tienda de referencia instaló la app por OAuth el 20 de octubre de 2026; tokens cifrados y renovación automática verificados con el preflight dentro de la instancia |

Lo que esta evidencia no demuestra: ninguna compra de un evaluador externo,
ningún uso en mainnet y ninguna garantía de disponibilidad. El proveedor de
infraestructura y sus consolas no se publican.

## Matriz de fallos, logs y métricas

Semana 2 del sprint: pruebas automatizadas de fallos, logs estructurados con
correlación y métricas. Estado al 30 de octubre de 2026:

| Evidencia | Dónde comprobarla |
| --- | --- |
| Matriz de fallos automatizada | 13 escenarios con prueba en CI (concurrencia, reintentos, facilitador caído o con timeout, quote vencido durante el pago, Shopify caído tras el pago, stock agotado, reinicio del proceso, throttling, payload alterado); resumen en [Fichas por escenario](/operaciones/estados-y-recuperacion/#fichas-por-escenario) |
| Estados recuperables | `payment_unknown` para settlements sin respuesta definitiva, con conciliación contra la red ([`reconcile:payment`](/operaciones/estados-y-recuperacion/#conciliar-un-pago-incierto-payment_unknown)); `reconcile:stuck` para procesos interrumpidos |
| Logs redactados con correlación | Cada respuesta devuelve `X-Request-Id`; los logs son JSON con lista permitida y filtros de PII, claves y pagos firmados ([Seguridad](/seguridad/)); una prueba inyecta email, dirección, teléfono y un pago firmado y verifica que nada llegue a los logs ni a una respuesta `500` |
| Métricas | [Métricas](/operaciones/metricas/): embudo quote → pago → orden, excepciones, latencias y alertas derivadas de `quote_event` |
| Compra real repetida | Las dos transacciones de octubre 26 y 27 en la tabla superior, con reintento rechazado |
| CI por cambio | PRs [#6](https://github.com/Micoh18/setareh/pull/6), [#7](https://github.com/Micoh18/setareh/pull/7), [#8](https://github.com/Micoh18/setareh/pull/8), [#9](https://github.com/Micoh18/setareh/pull/9) y [#10](https://github.com/Micoh18/setareh/pull/10), todos con CI en verde; runs [40222068704](https://github.com/Micoh18/setareh/actions/runs/40222068704), [40415893237](https://github.com/Micoh18/setareh/actions/runs/40415893237), [40422247678](https://github.com/Micoh18/setareh/actions/runs/40422247678), [40425813855](https://github.com/Micoh18/setareh/actions/runs/40425813855), [40430038845](https://github.com/Micoh18/setareh/actions/runs/40430038845) |
| Pruebas automatizadas | 67 pruebas en `backend/src/*.test.ts` (35 en la semana 1) |
| Métricas del entorno publicado | `metrics` ejecutado el 30 de octubre de 2026 sobre el entorno publicado: embudo quote → pago → orden 1/1/1 desde que existe `quote_event`, 0 excepciones, latencia pago enviado → liquidado 3,5 s y liquidado → orden 2,4 s, sin alertas de quotes atascados ni en revisión |
| Documentación publicada en la semana | PRs [#11](https://github.com/Micoh18/setareh/pull/11), [#12](https://github.com/Micoh18/setareh/pull/12) y [#13](https://github.com/Micoh18/setareh/pull/13) con CI en verde; `main` cerró la semana en `f7d5bbd` ([run](https://github.com/Micoh18/setareh/actions/runs/40602795629)) |
| Demostración grabada | [Video de la semana 2](https://youtu.be/QTsrii0g9D4): una compra en la tienda real, pagada con USDC de testnet, con el código nuevo y el reintento rechazado |
| Auditoría de dependencias | `npm audit` sigue bloqueando el CI ante cualquier aviso, salvo una excepción acotada y con vencimiento (2026-11-30) para `GHSA-mrhx-c7xc-m3w5` en la copia de zod 3 que fija `@x402/core`, que no tiene versión corregida; la justificación está en `backend/scripts/audit-prod.mjs` |

Hallazgos corregidos durante la semana, todos encontrados al escribir estas
pruebas: un quote podía cobrarse dos veces ante pagos concurrentes; un pago
podía perderse si el quote vencía durante el settlement; un timeout del
facilitador se trataba como fallo definitivo; las respuestas `500` devolvían
texto interno; el estado `out_of_stock` nunca era observable; las llamadas a
Shopify no tenían plazo.

## Evaluadora independiente y MCP comprador

Semana 3 del sprint: kit para que una persona ajena al proyecto repita la
compra hablándole a un agente, y primera compra dirigida por esa persona.
Estado al 6 de noviembre de 2026:

| Evidencia | Dónde comprobarla |
| --- | --- |
| Guía para la persona evaluadora | [Reproducir el piloto](/agentes/reproducir-el-piloto/) (macOS) y [versión para Windows](/agentes/reproducir-el-piloto-windows/): tres programas que instalar, wallet propia en testnet y seis mensajes en español para el agente |
| MCP del lado comprador | [Servidor MCP del lado comprador](/referencia/mcp/#servidor-mcp-del-lado-comprador): el agente comprueba la wallet, busca, cotiza, paga con la wallet de quien lo usa, consulta el estado y verifica el hash en Horizon; las instrucciones del piloto van embebidas para que la persona no necesite nombrar herramientas |
| Compra de ensayo con el MCP | 5 de noviembre, contra el entorno publicado: testnet acababa de subir al Protocolo 30 y el facilitador público respondió `504` con la transacción ya enviada; el quote quedó en `payment_unknown`, se concilió contra la red con [`reconcile:payment`](/operaciones/estados-y-recuperacion/#conciliar-un-pago-incierto-payment_unknown) y salió la orden `#1005` con un solo cobro (transacción `641805…36c6eb` en la tabla superior). Dos quotes anteriores se cerraron sin cobro |
| Compra dirigida por la evaluadora | 6 de noviembre: Cristina, evaluadora independiente y sin formación técnica, dirigió la compra en la tienda Shopify de Artesmako hablándole al agente con sus propias palabras durante trece turnos, incluidas dos preguntas fuera de guion que el agente respondió sin inventar. Cotización de dos líneas, orden `#1006`, transacción `917dbf…d007cec` en la tabla superior |
| Reintento controlado | "Intentemos recomprar lo mismo" sobre el mismo quote: `409` antes de firmar, estado `created`, misma orden y mismo hash, saldo sin cambios |
| Cómo se hizo la prueba | Sesión compartida en el computador del fundador, con la wallet de pruebas del piloto; por un error puntual de configuración el agente apuntó a una instancia local conectada a la misma tienda y red, no a `api.setareh.site`. Cristina autorizó publicar su nombre, el resultado y su opinión, grabada en video el mismo día; Artesmako autorizó nombrar la tienda |
| Pruebas automatizadas | 69 pruebas en `backend/src/*.test.ts` (67 en la semana 2), incluidas dos del MCP comprador |
| CI por cambio | PRs [#14](https://github.com/Micoh18/setareh/pull/14), [#16](https://github.com/Micoh18/setareh/pull/16), [#17](https://github.com/Micoh18/setareh/pull/17), [#18](https://github.com/Micoh18/setareh/pull/18) y [#19](https://github.com/Micoh18/setareh/pull/19) con CI en verde; `main` cerró la semana en `7e2f14b` |
| Corrección desplegada | `@stellar/stellar-sdk` 17.4 y `@x402/*` 2.30 para decodificar el XDR del Protocolo 30 de testnet |

Hallazgos de la semana: un `504` del facilitador puede llegar con la
transacción ya enviada a la red, así que un `504` no significa "no se cobró";
el chequeo previo no detecta un cambio de protocolo de testnet porque sólo
consulta JSON; y la instalación previa (Node, Git, Claude Code, wallet,
faucet) sigue siendo el mayor obstáculo para una persona no técnica.

## Instalación aprobada por la persona dueña de la tienda

Semana 4 del sprint: la persona dueña de la tienda piloto revoca y vuelve a
aprobar la app desde su propia sesión de Shopify, sin compartir secretos, y el
servicio demuestra el ciclo completo con logs y preflight. Estado al 8 de
noviembre de 2026:

| Evidencia | Dónde comprobarla |
| --- | --- |
| Desinstalación por la persona dueña | 8 de noviembre, 13:17:52 UTC: Shopify envió el webhook `app/uninstalled`, el servicio lo verificó (`200` en 2 ms) y borró sus copias de los tokens; el preflight pasó a «not installed». Antes no había ningún quote en vuelo |
| Reinstalación desde su sesión | 13:24:16 UTC: callback OAuth verificado (firma, dominio, `state` de un solo uso), tokens nuevos cifrados y webhook de desinstalación recreado. El preflight `doctor -- --verify` volvió a `installed: true`, `active`, con catálogo y facilitador conectados a las 13:25:36 |
| Qué no se pidió | Contraseña, códigos de verificación, tokens, instalar programas, acceso remoto, claves de wallet ni datos de clientes. La [guía para comercios](/comercios/shopify/) lo deja por escrito |
| Lo que la persona dueña vio | La pantalla «Instalar app» de Shopify: un aviso de app no revisada y tres categorías en lenguaje llano (clientes, empleados y colaboradores, tienda), no los cinco scopes técnicos. Preguntó por ello; la guía se corrigió para explicar cada categoría |
| Compra de humo tras la reinstalación | Quote de 4 USDC contra `api.setareh.site`; el facilitador respondió `402` vacío con la transacción ya enviada (tercera vez en el piloto); el quote quedó en `payment_unknown` y se concilió con `reconcile:payment --tx`; orden `#1007`, transacción `374e3b…606736` en la tabla superior |
| Reintento controlado | Mismo quote: `409` antes de firmar, estado `created`, misma orden y mismo hash, saldo sin cambios |
| Confirmación de la persona dueña | Autoriza publicar el nombre de la tienda, su URL y el resultado de la sesión; la confirmación firmada de la sesión se incorporará cuando llegue |
| Documentación de seguridad | [Seguridad](/seguridad/): modelo de amenazas revisado, inventario de secretos y riesgos abiertos; [Logs y retención](/operaciones/logs-y-retencion/): qué se escribe, qué se redacta y por cuánto tiempo; [Desinstalar](/comercios/shopify/#desinstalar) |
| Auditoría de dependencias | Sin excepciones activas desde el 7 de noviembre: `@x402/*` 2.30 depende de zod 4 ([#21](https://github.com/Micoh18/setareh/pull/21)) |
| Retención de datos personales | `npm run purge` aplica la política declarada ([#23](https://github.com/Micoh18/setareh/pull/23)); pendiente de desplegar en el piloto |

Hallazgos de la semana: la pantalla de consentimiento de Shopify habla de
«datos sensibles de clientes» aunque el único acceso a clientes sea leer el
pedido recién creado, y la guía debe prepararlo; una dirección con provincia
`RM` hace fallar el borrador en Shopify y el servicio devolvió `500` en vez de
un error de validación; el chequeo previo del agente no avisa de saldo
insuficiente antes de intentar pagar; y el facilitador público volvió a no
responder con la transacción ya enviada, por lo que la conciliación manual
sigue siendo parte del flujo.

## Sprint de diciembre y enero

Tercer sprint, en curso. Estado al 30 de diciembre de 2026.

### Primer pago en la red principal

| | |
| --- | --- |
| Fecha | 29 de diciembre de 2026, 14:10:29 UTC |
| Orden | `#S1002`, en la tienda piloto, nativa |
| Monto | 4,4012363 USDC reales, por 4.500 CLP |
| Transacción | [`027906…5132c97`](https://horizon.stellar.org/transactions/02790679c3f459cffb8a45e48821233004270997cba88e4d1b87d08445132c97), ledger 66252386 |
| Verificación | Stellar RPC y Horizon |
| Tiempo | 17,7 segundos desde que el agente empezó a pagar hasta tener la orden |
| Segundo intento | Rechazado con `409` antes de firmar. Una sola orden y un solo cobro |

**Es un ensayo del equipo, no una venta.** Pagó una wallet nuestra, el producto
no se despachó y su precio se bajó de 10.000 a 4.500 CLP para poder comprarlo,
por el tope de 5 USDC. Al día siguiente la tienda devolvió el monto completo:
[`93e617…119752`](https://horizon.stellar.org/transactions/93e617e892763d051611274cea5d14cbf55a19f27bad36809aba17324e119752), ledger 66271661 (ver
[Devoluciones](/operaciones/devoluciones/)). El pago se hizo antes de la revisión externa de las
correcciones, por decisión del fundador, y con los topes sin subir.

### Lo que falta

- Compras reales de personas ajenas al equipo: 0 de las 6 comprometidas.
- Compras reales con producto entregado: 0 de 10.
- La revisión externa de las correcciones.

El tercer entregable cambió: Setareh no se envía a la App Store de Shopify. El
motivo está en [Dónde vive la tienda](/comercios/plataformas/#lo-que-respondió)
y lo que se hace en su lugar, en [Dar de alta una tienda](/comercios/alta/).

## Sprint de noviembre

Segundo sprint (16 de noviembre al 11 de diciembre de 2026). Todo es **tienda
real, pago en USDC de testnet**: no hubo ningún pago en la red principal.
Estado al 9 de diciembre de 2026. Los ocho hashes se consultaron ese día en
Horizon: los ocho responden `successful: true` con el monto y el ledger de la
[tabla de transacciones](#transacciones-stellar-testnet).

### Entregables, uno por uno

| Entregable | Qué se comprometió | Estado | Evidencia | Lo que no se logró |
| --- | --- | --- | --- | --- |
| D1 · Liquidación sin operador | Ninguna orden sin un hash verificado en Stellar RPC y en Horizon; conciliación automática de un pago dudoso en 5 minutos o menos; pruebas F14 a F17 en CI | Entregado el 20 de noviembre | [PR #28](https://github.com/Micoh18/setareh/pull/28); orden `#1009` (`a777b8…6bf90e`) con RPC y Horizon en el mismo ledger; [Estados y recuperación](/operaciones/estados-y-recuperacion/) | La conciliación automática sólo está demostrada con un `504` simulado en CI (prueba F14). En producción el facilitador respondió bien en todas las compras del sprint, así que no hay un registro real |
| D2 · Varias tiendas y agentes identificados | Seis pruebas de aislamiento en CI; dos tiendas activas; un hash y una orden por tienda | Entregado el 25 de noviembre | [PR #30](https://github.com/Micoh18/setareh/pull/30) y [#31](https://github.com/Micoh18/setareh/pull/31); tienda piloto, orden `#1011` (`24cc80…c78e9e`); segunda tienda, orden `#1001` (`68d70c…375bc1`), cada una pagada a su propia dirección | — |
| D3 · Instalador de un paso | Paquete en npm con versión fija; dos personas evaluadoras instalan en 10 minutos o menos desde su propia máquina, cada una con un hash y un reintento `409` | Entregado. Paquete publicado el 1 de diciembre; repeticiones el 8 de diciembre | [PR #34](https://github.com/Micoh18/setareh/pull/34); [paquete `setareh-agent`](https://www.npmjs.com/package/setareh-agent); [Repeticiones del instalador](#repeticiones-del-instalador) | Las dos tuvieron errores de `PATH` al empezar, y una llegó con 36 segundos de margen |
| D4 · Compra canaria en la red principal | Checklist público; informe público de un revisor ajeno; tres pagos en `stellar:pubnet` con tope, o un plan de corrección publicado; kill-switch probado y documentado antes | **Sin canario.** Checklist e informe publicados; veredicto del revisor: no aprobado; plan de corrección publicado | [Checklist](/seguridad/#checklist-de-revisión-del-flujo-de-pago); [informe y respuesta](/seguridad/revision-d4/); [plan de corrección](/seguridad/revision-d4/#plan-de-corrección); [Red y kill-switch](/operaciones/red-y-kill-switch/) | Ningún pago en la red principal. El kill-switch y los topes de 5 USDC por orden y 20 por día están probados con dobles de red, nunca contra `stellar:pubnet` |

### Compras del sprint

| Orden | Fecha | Quién compró | Qué muestra |
| --- | --- | --- | --- |
| `#1009` | 20 nov | Equipo, contra el servicio público | Primera orden creada por lo que dice la red: verificación en RPC y Horizon. Reintento `409` |
| `#1010` | 22 nov | Equipo, hablándole al agente | Compra completa por conversación. Reintento `409` |
| `#1011` | 25 nov | Equipo, con clave de agente | Tienda piloto con claves de agente activas; `401` al usar la clave en otra tienda. Reintento `409` |
| `#1001` (segunda tienda) | 25 nov | Equipo, con clave de agente | Segunda tienda, configurada por su dueña desde su propia sesión, cobrando en su propia dirección. Reintento `409` |
| `#1013` | 2 dic | Equipo | Instalación desde cero con el paquete publicado y una wallet nueva. Reintento `409` |
| `#1014` | 3 dic | Revisor externo | Compra de prueba hecha durante la revisión del flujo de pago. Reintento `409` |
| `#1015` | 8 dic (00:07 UTC del 9) | Persona evaluadora 1 | Repetición cronometrada desde su propio computador. Reintento `409` |
| `#1016` | 8 dic (00:42 UTC del 9) | Persona evaluadora 2 | Repetición cronometrada desde su propio computador. Reintento `409` |

### Repeticiones del instalador

Dos personas ajenas al proyecto instalaron el agente comprador y compraron
desde su propio computador el 8 de diciembre de 2026, cada una con su propia
wallet de prueba, creada por el instalador en su máquina. El equipo miró por
videollamada y tomó el tiempo.

**Qué mide el reloj:** arranca al pulsar Enter en `npx … setareh-agent init` y
se detiene cuando el agente responde que todo está listo. Node.js, Git y
Claude Code se pidieron instalados de antemano y no entran en el tiempo; la
compra y el reintento tampoco.

| | Persona evaluadora 1 | Persona evaluadora 2 |
| --- | --- | --- |
| Sistema | Windows, Node 24 | Windows, Node 24 |
| Versión del agente | `0.3.2` | `0.3.2` |
| Instalación | **9 min 24 s** | **7 min 32 s** |
| Orden | `#1015`, 10 USDC de testnet | `#1016`, 10 USDC de testnet |
| Transacción | [`faf37f…f70738`](https://horizon-testnet.stellar.org/transactions/faf37f3f2dfbbc72872b64a14471c2f9b953db7aea6294689a9e48e4c4f70738) | [`ccda6e…355e30`](https://horizon-testnet.stellar.org/transactions/ccda6ef335196816f658622fcb80cb0fbe326be0ba1020e43182ec2020355e30) |
| Quién pagó, según la red | 10 USDC desde su wallet a la dirección de la tienda | 10 USDC desde su wallet a la dirección de la tienda |
| Verificación del servicio | RPC y Horizon en el mismo ledger | RPC y Horizon en el mismo ledger |
| Reintento de la misma cotización | `409` antes de firmar; misma orden y mismo hash | `409` antes de firmar; misma orden y mismo hash |

Las dos confirmaron por escrito que no implementan Setareh ni administran las
tiendas del piloto. Una declaró un interés: quiere sumar su propia tienda a
Setareh más adelante.

Límites de esta evidencia: los tiempos los tomó el equipo con reloj durante
la llamada y no hay una hoja con el detalle paso a paso; no se publican
capturas de pantalla; y la orden en el administrador de Shopify no se
adjunta.

**Lo que falló, con sus palabras resumidas:**

- **El programa no reconocía el `PATH`.** Las dos tuvieron errores al empezar
  y una se apoyó en Claude para resolverlo, con el reloj corriendo. El
  instalador registraba el agente como `cmd /c npx …`, que depende del `PATH`
  cada vez que Claude Code lo arranca.
- **Un error de conexión al pagar.** A la persona evaluadora 2 la llamada de
  pago le devolvió sólo `fetch failed`, aunque el pago se había liquidado y
  la orden `#1016` estaba creada. El agente consultó el estado y no volvió a
  pagar, pero ella pensó que había fallado. La causa del corte no está
  identificada.
- **La cuenta que muestra Horizon no es la del comprador.** La transacción
  sale de la cuenta del facilitador, que la envía y paga la comisión; los
  USDC salen de la wallet de quien compra. Confundió a una de las dos.
- **Demasiado texto técnico.** Una pidió "un resumen simple de si se pagó y
  el número de orden".

**Qué se corrigió después, el 9 de diciembre** ([PR #39](https://github.com/Micoh18/setareh/pull/39)
y [#40](https://github.com/Micoh18/setareh/pull/40), agente `0.3.4`): el
agente se registra con rutas absolutas y arranca sin depender del `PATH`; un
pago con la conexión cortada responde que el cobro pudo haber ocurrido y que
no hay que pagar de nuevo; el agente da primero un resumen simple; la guía y
el agente explican la cuenta del facilitador; la clave de agente ya no se ve
al pegarla; las órdenes de testnet llevan la etiqueta `setareh-prueba` y la
nota "PRUEBA · NO DESPACHAR". **Ninguna de estas correcciones está probada
todavía con una persona externa**: las repeticiones se hicieron con `0.3.2`.

### Lo que no se cumplió o queda abierto

- No hubo canario en la red principal: el revisor externo no aprobó el flujo
  de pago. Queda el [plan de corrección](/seguridad/revision-d4/#plan-de-corrección)
  y una [segunda revisión corta](/seguridad/revision-p2/), pendiente.
- La demo en vivo en un evento del capítulo no se había realizado al 9 de
  diciembre.
- La conciliación automática de un pago dudoso no se ha visto en producción.
- La instalación sigue exigiendo tres programas y una cuenta de pago de
  Claude; es la barrera más alta para quien quiere probar.
- Una tienda, después de activarse, no tiene dónde ver sus ventas por este
  canal, sus topes ni pausarse sola.

### Pruebas y código

139 pruebas automatizadas en `backend/src/*.test.ts` al 9 de diciembre (70 al
cierre de octubre). La CI corre en cada PR; los del sprint van del
[#28](https://github.com/Micoh18/setareh/pull/28) al [#40](https://github.com/Micoh18/setareh/pull/40).

## Reporte final del sprint de octubre

Cierre del sprint Instawards (19 de octubre a 13 de noviembre de 2026). Cada
fila enlaza la evidencia pública que la sostiene; lo que no está demostrado se
dice tal cual.

**Objetivo aprobado.** Convertir el prototipo en un piloto externo,
reproducible y auditable de comercio agentic sobre Stellar: servicio MCP/x402
por HTTPS con CI, pruebas de fallos, logs y métricas redactados, modelo de
amenazas y repetición por una persona evaluadora autorizada con USDC en
`stellar:testnet`.

**Resultado en una frase.** El servicio está publicado por HTTPS con CI; siete
compras en testnet prueban que un reintento nunca duplica cobro ni orden; una
evaluadora ajena al proyecto dirigió una compra; la persona dueña de la tienda
revocó y volvió a aprobar la app desde su propia sesión sin compartir
secretos; el modelo de amenazas, el inventario de secretos, la política de
logs y la guía de desinstalación están publicados. Tres veces el facilitador
público no respondió con la transacción ya enviada y las tres veces el
servicio se detuvo y se concilió contra la red sin adivinar: ese es el riesgo
abierto principal.

### Hitos del sprint

| Hito | Entregable | Estado | Evidencia |
| --- | --- | --- | --- |
| 1 · Servicio reproducible con CI | HTTPS, configuración por entorno, guía de release, CI | Entregado, semana 1 (19 al 23 de octubre) | [Entorno de piloto y CI](#entorno-de-piloto-y-ci), [Despliegue](/operaciones/despliegue/) |
| 2 · Piloto auditable | Matriz de fallos F1 a F13, logs con `correlationId`, métricas, herramientas `reconcile:*` | Entregado, semana 2 (26 al 30 de octubre) | [Matriz de fallos, logs y métricas](#matriz-de-fallos-logs-y-métricas), [Estados y recuperación](/operaciones/estados-y-recuperacion/) |
| 3 · Reproducción por un tercero | Guía para la persona evaluadora, MCP comprador, guía de instalación, preflight, modelo de amenazas, política de secretos y logs, reporte de repetición | Entregado, semanas 3 y 4 (2 al 13 de noviembre) | [Evaluadora independiente y MCP comprador](#evaluadora-independiente-y-mcp-comprador), [Instalación aprobada por la persona dueña de la tienda](#instalación-aprobada-por-la-persona-dueña-de-la-tienda), [Seguridad](/seguridad/) |

### Criterios de éxito, uno por uno

| Criterio aprobado | Cumplido | Cómo se demuestra | Matices |
| --- | --- | --- | --- |
| Servicio HTTPS reproducible con CI | Sí | Semana 1; CI en cada PR desde el [#1](https://github.com/Micoh18/setareh/pull/1) | Un solo proveedor y una sola región; sin alta disponibilidad |
| Reintentos y fallos no producen doble cobro ni doble orden | Sí | Matriz F1 a F13 (70 pruebas automatizadas); órdenes `#1003` a `#1007`, cada una con un reintento rechazado con `409` | — |
| Logs y métricas redactados, con correlación | Sí | Semana 2; [Logs y retención](/operaciones/logs-y-retencion/) | Los datos personales de los quotes se purgan con `npm run purge`, todavía manual, no programado |
| Una persona evaluadora autorizada obtiene una orden por quote y el reintento no duplica | Sí, con límites | Orden `#1006` y reintento `409`, dirigidos por Cristina el 6 de noviembre | Sesión compartida en el computador del fundador y con su wallet; la repetición desde su propia máquina queda fuera del sprint |
| La persona dueña aprueba los scopes sin compartir secretos | Sí | Ciclo revocar y reinstalar desde su sesión el 8 de noviembre, con logs y preflight | El equipo de Setareh también tiene acceso de administración a la tienda; la aprobación la hizo ella desde su sesión. Autorizó por escrito publicar nombre, URL y resultado; la confirmación firmada de la sesión se incorporará cuando llegue |
| Una persona evaluadora puede repetir el flujo con la guía | Parcial | [Reproducir el piloto](/agentes/reproducir-el-piloto/) y MCP comprador; prueba de Cristina | La instalación previa cuesta unos 45 minutos a una persona no técnica |
| Limitaciones y riesgos abiertos declarados | Sí | [Riesgos abiertos](/seguridad/#riesgos-abiertos-2026-11-24) | — |

### Limitaciones y riesgos abiertos, sin suavizar

Son los mismos que declara la página de [Seguridad](/seguridad/#riesgos-abiertos-2026-11-24):
el facilitador x402 público no tiene SLA y puede liquidar y responder `504`;
no hay autoconciliación programada de `payment_unknown`; la purga de datos
personales es manual; no hay gestor de secretos ni rotación automatizada; el
rate limit vive en memoria y no hay autenticación de agentes; el preflight no
detecta cambios de XDR; el árbol de dependencias lleva dos copias del SDK de
Stellar; y la instalación para personas no técnicas sigue siendo larga. El
incidente del facilitador se declara aquí como riesgo abierto; reportarlo al
operador del facilitador queda como paso siguiente, fuera del sprint, igual que
un facilitador propio.

### Qué sigue, fuera de este sprint

- Verificar el hash en la red antes de completar el borrador de orden, para
  no depender de la respuesta del facilitador.
- Autoconciliación de `payment_unknown` y purga de datos personales
  programadas.
- Instalador único para personas evaluadoras no técnicas, sin que Setareh
  custodie la wallet.
- Multi-tenant, autenticación de agentes y mainnet, que requieren una revisión
  de seguridad independiente.

### Índice de evidencia

| Semana | Sección de esta página | Código |
| --- | --- | --- |
| 1 (19 al 23 de octubre) | [Entorno de piloto y CI](#entorno-de-piloto-y-ci) | PRs [#1](https://github.com/Micoh18/setareh/pull/1) a [#3](https://github.com/Micoh18/setareh/pull/3), releases v1 a v8 |
| 2 (26 al 30 de octubre) | [Matriz de fallos, logs y métricas](#matriz-de-fallos-logs-y-métricas) | PRs [#6](https://github.com/Micoh18/setareh/pull/6) a [#13](https://github.com/Micoh18/setareh/pull/13), releases v9 a v12 |
| 3 (2 al 6 de noviembre) | [Evaluadora independiente y MCP comprador](#evaluadora-independiente-y-mcp-comprador) | PRs [#14](https://github.com/Micoh18/setareh/pull/14) a [#20](https://github.com/Micoh18/setareh/pull/20) |
| 4 (9 al 13 de noviembre) | [Instalación aprobada por la persona dueña de la tienda](#instalación-aprobada-por-la-persona-dueña-de-la-tienda) | PRs [#21](https://github.com/Micoh18/setareh/pull/21) a [#24](https://github.com/Micoh18/setareh/pull/24) y el PR de cierre |
| Transacciones | [Transacciones Stellar testnet](#transacciones-stellar-testnet) (siete, del 1 de octubre al 8 de noviembre) | — |
| Repositorio | — | [github.com/Micoh18/setareh](https://github.com/Micoh18/setareh), licencia MIT |

## Criterio para declarar un piloto externo

La guía [Reproducir el piloto](/agentes/reproducir-el-piloto/) (macOS; hay [versión para Windows](/agentes/reproducir-el-piloto-windows/)) describe el
procedimiento que seguirá la persona evaluadora: compra con su propia wallet
testnet y reintento controlado del mismo quote.

Un piloto con un comercio de un tercero se publicará como tal sólo cuando se
puedan reunir y redactar de forma segura estos elementos: confirmación escrita
del comercio, confirmación independiente del evaluador, fecha y alcance del
sprint, hash de una transacción de prueba, resultado de la orden y reporte de
incidencias. Hasta entonces, las transacciones anteriores siguen siendo
evidencia técnica interna, no una validación comercial independiente.

La sesión del 6 de noviembre de 2026 cumple parte de ese criterio: una persona
ajena al proyecto dirigió la compra y el reintento, con autorización suya y
del comercio para publicarlo. No cumple el resto: la wallet y el computador
eran del fundador, y la confirmación fue verbal, con un video como respaldo,
no escrita. Una repetición desde la máquina y con la wallet de la persona
evaluadora, con su confirmación por escrito, es lo que completaría el criterio.
