---
title: Seguridad, límites y modelo de amenazas
description: Controles implementados, límites del MVP, amenazas tratadas y riesgos que siguen abiertos.
---

## Controles implementados

- La clave privada de la wallet compradora permanece en el runtime del agente.
- La configuración acepta sólo `stellar:testnet` y `USDC` para el MVP.
- Un quote congela importe Shopify, importe USDC, tasa y vencimiento, y desde
  el 2026-12-10 también la dirección de cobro con que se cotizó (ver P3 y P13
  en [Cambios posteriores al commit revisado](#cambios-posteriores-al-commit-revisado)).
- La tasa CLP/USDC de un quote lleva su fuente y la hora en que se observó.
  Con `SETAREH_FX_MODE=live` sale de una fuente de mercado y una tasa de más
  de 15 minutos no cotiza nada; una tienda en `stellar:pubnet` nunca se cotiza
  con la tasa fija de la configuración.
- Antes de completar Shopify, el backend compara los requisitos liquidados con
  red, activo, destinatario y monto exactos del quote.
- Cada agente comprador se identifica con una clave ligada a una sola tienda.
  La tienda sale de la clave, nunca de lo que envía la petición: nombrar otra
  tienda, o tocar un quote o una orden ajenos, responde `401`. Las claves se
  guardan como hash SHA-256 y no aparecen en los logs.
- Cada tienda tiene su propia dirección de cobro y sus propios topes por orden
  y por día. El desafío de pago de un quote nombra la dirección de su tienda, y
  la verificación en la red exige esa misma dirección.
- La dirección de cobro de una tienda que instala por OAuth sólo se fija o se
  cambia desde su página de configuración, a la que se llega después del
  consentimiento en Shopify, con un enlace de un solo uso.
- Un quote tiene una fila de pago y una orden; la creación de orden se reclama
  atómicamente para evitar duplicados ante reintentos.
- La evidencia persistida expone un resumen y hash de transacción, no el
  receipt crudo del facilitador a través de `get_order_status`.
- Los logs son JSON estructurado y redactado: sólo se escriben campos
  operativos de una lista permitida (`quoteId`, estado, ruta, latencia, hash
  Stellar) y todo texto se filtra contra emails, seeds Stellar, tokens Shopify,
  credenciales y blobs codificados como pagos firmados. Las variables de las
  llamadas a Shopify y los argumentos de las tools MCP nunca se registran.
  Detalle y retención en [Logs y retención](/operaciones/logs-y-retencion/).
- Cada request HTTP y cada tool MCP lleva un `correlationId` (el `X-Request-Id`
  del cliente si es un token opaco, o un UUID generado) que se devuelve en la
  respuesta y acompaña cada línea de log y cada cambio de estado del quote,
  auditado en la tabla `quote_event`.
- Las respuestas `500` no devuelven el texto interno del error, que puede
  provenir de Shopify o del facilitador; el detalle queda sólo en el log
  redactado bajo el `correlationId`.
- El CI revisa `Docs/` contra patrones conocidos de tokens Shopify, seeds Stellar
  y asignaciones de secretos antes de compilar el portal. Es una barrera contra
  errores comunes, no un sustituto de la revisión humana o de un gestor de
  secretos.

## Modelo de amenazas del MVP

### Activos y límites de confianza

| Activo o decisión | Quién lo controla | Límite que Setareh debe respetar |
| --- | --- | --- |
| Clave y política de gasto de la wallet | Persona/agente | La clave no llega al backend; la wallet decide si firma. |
| Catálogo, stock, precio y fulfillment | Comercio/Shopify | Shopify sigue siendo la fuente de verdad hasta crear la orden. |
| Quote, estado de pago e idempotencia | Setareh | Se persisten para impedir que un reintento cree dos órdenes. |
| Dirección de cobro y topes de cada tienda | Comercio | Los escribe quien administra la tienda; Setareh los aplica y no los sobrescribe. |
| Claves de agente | Operador de Setareh las emite; cada agente guarda la suya | Abren la API de una tienda; no firman pagos ni dan acceso a ninguna wallet. |
| Autorización/settlement x402 | Wallet y facilitador | Setareh verifica requisitos del pago antes de crear la orden. |
| Secretos Shopify y operación | Comercio/operador | Nunca se publican en docs, logs ni respuestas MCP. |
| Tokens OAuth de cada tienda | Setareh | Se guardan cifrados con AES-256-GCM ligados a la tienda y se borran al desinstalar. |

### Amenazas, controles y riesgo residual

Revisado el 2026-11-08 con lo observado en el piloto (semanas 1 a 3 de la
[evidencia](/evidencia/)) y el 2026-11-24 al pasar a varias tiendas y agentes
identificados. Cada control está cubierto por una prueba automática o por un
incidente real documentado.

| Amenaza | Control actual | Riesgo que permanece |
| --- | --- | --- |
| Agente intenta pagar más, con otro activo/red/destino o tras expirar el quote | El backend compara red, activo, destinatario, monto y vencimiento contra el quote congelado; tope por quote en el servidor; límite local en el cliente. | Los límites del lado agente los configura quien lo opera; el servidor sigue rechazando montos distintos al quote. |
| Reintento concurrente crea dos órdenes o dos cargos | Una fila de pago y una orden por quote; reclamación atómica del settlement y de la creación de orden; `409` para un quote ya pagado. | Casos de infraestructura no probados pasan a conciliación, no se asumen como éxito. |
| El facilitador no responde o responde `504` **después de haber enviado la transacción** | El quote queda en `payment_unknown`, bloqueado para nuevos pagos. Desde el 2026-11-20 un proceso interno lo concilia contra la red cada 30 segundos sin operador: si encuentra la transferencia, la verifica en Stellar RPC y en Horizon y crea la orden; si la autorización firmada expiró sin transferencia, lo cierra como impago; si en cinco minutos no hay decisión, lo deja en `manual_review`. `reconcile:payment` sigue existiendo para el caso manual (con `--tx` si el RPC ya no tiene el historial). Ocurrió el 2026-11-05 y el 2026-11-08. | El facilitador público no tiene SLA; un pago que la red no muestra en cinco minutos termina igualmente con una persona. |
| Facilitador o RPC suplantados afirman un settlement que no ocurrió | Ninguna orden se crea por la respuesta del facilitador sola: el hash se consulta en Stellar RPC **y** en Horizon, y ambos deben mostrar una transferencia USDC del monto exacto al comercio en el mismo ledger. Un hash de otra red se rechaza en el acto; un hash con otro monto, fallido o que una de las dos fuentes contradice deja el quote en `manual_review`; un hash que ninguna fuente ve todavía espera hasta cinco minutos y después se escala. | Si RPC y Horizon fueran suplantados a la vez (o la URL de ambos en el servidor), la verificación no lo detectaría. Las URLs son configuración del servidor. No se comprueba quién pagó ni que la transacción sea posterior al quote: una transferencia del monto exacto a la tienda que Setareh nunca registró podría presentarse como pago. Un hash que ya liquidó otro quote se rechaza desde el 2026-12-03 (P2 del checklist). |
| Shopify no responde o limita las llamadas | Cada llamada tiene un plazo; las lecturas reintentan con backoff acotado y `Retry-After`; crear y completar drafts no se reintenta nunca. | Un timeout al completar el draft deja el quote en `manual_review` hasta conciliar con `reconcile:order`. |
| Shopify falla después de un settlement válido | Se conserva evidencia y el estado pasa a `manual_review`; el runbook impide reintentar el pago a ciegas. | No hay reembolso automático: la devolución la envía la tienda a mano ([Devoluciones](/operaciones/devoluciones/)), y Setareh no puede obligarla. |
| Se filtran claves, datos personales o receipts | Lista permitida y filtros en los logs; respuestas `500` genéricas; `get_order_status` entrega un resumen; CI revisa los docs; [política de logs y retención](/operaciones/logs-y-retencion/). | La purga automática de correo y dirección espera 30 días (quote vencido) o 90 (orden creada) y no toca quotes en revisión; snapshots del proveedor contienen la base; sin gestor de secretos ni DLP. |
| Instalación OAuth falsificada, repetida o con permisos insuficientes | El callback exige firma HMAC de Shopify, dominio `*.myshopify.com` anclado al configurado y un `state` de un solo uso que vence en 10 minutos; se verifican los scopes concedidos; los tokens se guardan cifrados. | Quien controle el entorno del servidor puede descifrar los tokens. |
| Suplantación ante la persona dueña: alguien le envía un enlace de otra app haciéndose pasar por Setareh | El enlace legítimo lleva a la pantalla de permisos de Shopify con la app registrada y los scopes publicados; la [guía](/comercios/shopify/) dice qué no se pide nunca. | Setareh no puede impedir que quien administra la tienda apruebe otra app; el control es la guía y el canal privado. |
| Desinstalación no propagada | El webhook `app/uninstalled` firmado borra los tokens; Shopify ya los revocó, así que cualquier llamada falla igual. | Si la suscripción al webhook se pierde, el registro local queda activo con tokens inútiles hasta que una llamada falle o un operador lo revoque. |
| Endpoint público recibe abuso (drafts reales, stock agotado) | Toda ruta de compra exige una clave de agente; la creación de quotes está limitada por clave y por tienda por hora (`429` con `Retry-After`), y el límite se guarda en la base de datos, así que un reinicio no lo pone en cero; los intentos sin clave válida se frenan por dirección; el despliegue termina HTTPS. | Una sola instancia; sin WAF. |
| Una clave de agente se filtra | Sólo abre la API de una tienda y no mueve fondos; se revoca con un comando y deja de servir en el acto; los topes de la tienda acotan lo que puede cotizar; cada quote guarda qué clave lo creó. | Hasta la revocación, quien la tenga puede crear drafts y consumir el límite de esa clave. |
| Un agente de una tienda cotiza, paga o lee en otra | La tienda se deduce de la clave; quotes y órdenes ajenos responden `401` antes de entregar un desafío de pago o llamar al facilitador. Cubierto por dos pruebas automáticas con dos tiendas. | Una ruta nueva que omita la comprobación; las actuales están cubiertas. |
| Alguien redirige los cobros de una tienda a otra cuenta | La dirección sólo se cambia en la página de configuración, tras el consentimiento en Shopify y con un enlace de un solo uso que vence en 2 horas; la cuenta debe existir y tener trustline a USDC; el entorno del servidor no la sobrescribe; el cambio queda registrado. | Quien controle la sesión de Shopify de la tienda puede cambiarla. La página no confirma la dirección por un segundo canal. |
| La persona dueña pega su clave secreta en la página de configuración | La página sólo acepta una dirección pública válida, y ante un error no devuelve en pantalla lo que se pegó. | La clave ya salió de su computador hacia el servidor en esa petición; debe darse por expuesta y reemplazarse. |
| Una tienda vende más de lo que quiso exponer (error de precio, agente en bucle) | Topes propios por orden y por día (UTC), comprobados antes de crear nada en Shopify y otra vez con el total real; un exceso responde `402` sin requisitos de pago. | Dentro del tope, cada orden es válida; no hay reembolso automático. |
| El agente altera datos de la persona compradora sin avisar | Las instrucciones del MCP comprador exigen mostrar el quote completo antes de pedir confirmación y avisar de cualquier corrección. | Depende del modelo que ejecute el agente; no hay validación estructural de que lo mostrado sea lo enviado. |
| La red cambia de protocolo y el cliente o el servidor dejan de decodificar | SDK de Stellar fijado en una versión mínima y requisito en la guía; ocurrió con el Protocolo 30 el 2026-11-05. Desde el 2026-11-20 el arranque, `doctor -- --verify` y `/health` comparan la versión de protocolo que anuncian RPC y Horizon con la que esta versión probó (30) y avisan si la red va por delante. | El aviso no bloquea pagos: es la señal para hacer una compra de humo antes de aceptar cobros. |
| La tasa de cambio está vieja o una fuente responde un número absurdo, y un producto se cotiza muy por debajo o muy por encima de su precio | Con tasa en vivo, el quote se rechaza si la tasa tiene más de 15 minutos; se leen dos fuentes y, si difieren en más de 3 %, ninguna cotiza; un libro de órdenes sin compra o sin venta, o con más de 3 % entre ambas, no se usa; una respuesta a más de 25 % de la referencia configurada se descarta; el quote guarda tasa, fuente y hora. Cubierto por `fx.test.ts`. | Si sólo responde una fuente, cotiza sin segunda opinión, acotada sólo por la banda de 25 %; son servicios públicos sin SLA; la tasa puede tener hasta 25 minutos al pagar. Con tasa fija (testnet) nada de esto aplica. |
| Dependencias vulnerables en producción | La CI falla ante cualquier aviso de `npm audit` no aceptado; las excepciones llevan paquete, ruta y fecha de vencimiento. Desde el 2026-11-07 no hay excepciones activas. | El árbol incluye dos copias del SDK de Stellar (la principal y una anidada en la librería x402), que hay que vigilar en cada cambio de protocolo. |

## Secretos: qué existe y quién lo custodia

| Secreto | Custodio | Dónde vive | Si se expone |
| --- | --- | --- | --- |
| Secreto de la app Shopify (`SHOPIFY_CLIENT_SECRET`) | Operador de Setareh | Gestor de secretos del despliegue; nunca en Git. | Se regenera en Shopify y se redespliega; las instalaciones existentes siguen válidas. |
| Clave de cifrado de tokens (`SETAREH_TOKEN_ENCRYPTION_KEY`) | Operador de Setareh | Gestor de secretos del despliegue. | Se rota y las tiendas reinstalan; sin la base de datos la clave sola no sirve. |
| Tokens OAuth de cada tienda | Setareh, derivados de la aprobación de quien administra la tienda | Base de datos, cifrados; duran 1 hora y se renuevan solos. | La tienda desinstala la app desde Shopify y quedan revocados. |
| Clave de agente (`SETAREH_AGENT_KEY`) | Quien opera el agente; la emite el operador de Setareh | `agent.env` en la máquina del agente; en el servidor sólo su hash. | Se revoca con un comando y se emite otra. No da acceso a fondos. |
| Clave de la wallet compradora (`AGENT_STELLAR_PRIVATE_KEY`) | Quien opera el agente | `agent.env` en la máquina del agente; nunca llega al servidor. | Se vacía la wallet a una nueva. |
| Clave de la wallet receptora del comercio | Comercio | Fuera de Setareh; Setareh sólo conoce la dirección pública. | Fuera de Setareh. |

Configuración sensible que no es secreta pero cambia el comportamiento (tasa,
dominio de la tienda del entorno, URL del facilitador) vive en la
configuración del despliegue. La dirección receptora y los topes de cada
tienda viven en la base de datos, los fija la propia tienda y `doctor` informa
si están definidos sin mostrar la dirección. Importe, tasa y destinatario
quedan congelados en cada quote.

Lo que Setareh no tiene ni pide: contraseña, MFA ni códigos de recuperación de
la tienda; tokens entregados por chat o correo; claves de ninguna wallet;
datos de clientes de la tienda más allá de la dirección y el correo que la
persona compradora entrega para su propia orden.

## Checklist de revisión del flujo de pago

Esta lista es para quien revisa el flujo de pago desde fuera del proyecto. Cada
ítem es una afirmación que puede ser falsa, con el código que la implementa, la
prueba que la demuestra, cómo reproducirla y lo que no cubre. No repite el
modelo de amenazas de arriba: lo concreta en cosas comprobables. El informe se
escribe en la [plantilla de revisión](/seguridad/revision-d4/).

- **Commit revisado:** [`7b3dd67`](https://github.com/Micoh18/setareh/tree/7b3dd678372671d7aa13cd8ade5850c421317d3f)
  (`main` del 2026-11-30). Todos los enlaces a código apuntan a ese commit.
- **Red:** las dos tiendas del piloto están en `stellar:testnet`. El soporte
  de `stellar:pubnet` y su kill-switch existen en el código, apagados (P7 y
  P16); ninguna tienda ha estado en pubnet y no se ha hecho ningún pago en
  mainnet.
- **Pruebas:** desde `backend/`, con Node 22 o superior: `npm ci && npm test`
  (132 pruebas, todas en verde en el commit revisado). Una prueba sola:
  `node ./node_modules/tsx/dist/cli.mjs --test --test-name-pattern="<nombre>" src/<archivo>.test.ts`.
  Las pruebas no tocan la red: usan dobles de Stellar RPC, Horizon, el
  facilitador y Shopify ([`chain-double.test-support.ts`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/chain-double.test-support.ts)).
- **Contra el servicio público** (`https://api.setareh.site`, tienda
  Art.esmako, USDC de testnet sin valor): hace falta una clave de agente, que
  el operador emite para la revisión, y una wallet de testnet con USDC. La guía
  [Reproducir el piloto](/agentes/reproducir-el-piloto/) explica cómo
  prepararla; `npm run demo:pay -- <quoteId>` paga un quote sin agente.

Estado de cada ítem en el commit revisado: **se cumple**, **se cumple con
límites** (el límite está escrito en el ítem) o **no se cumple**.

| # | Área | Estado |
| --- | --- | --- |
| P1 | Verificación en RPC y Horizon antes de completar | Se cumple con límites |
| P2 | Un hash liquida un solo quote | **No se cumple** en el commit revisado; corregido el 2026-12-03, después de la revisión |
| P3 | Lo liquidado coincide con el quote (red, activo, destino, monto) | Se cumple con límites |
| P4 | Hash de otra red, inexistente, con otro monto o visto por una sola fuente (F15–F17) | Se cumple con límites |
| P5 | Idempotencia por quote, incluido el reintento concurrente | Se cumple con límites |
| P6 | Topes por orden y por día antes de crear el draft | Se cumple con límites |
| P7 | Kill-switch de pubnet | Se cumple con límites; nunca ejecutado contra pubnet |
| P8 | Detener una tienda (`merchant disable`) | Se cumple con límites; sin prueba de la parte de pago en el commit revisado |
| P9 | `payment_unknown` y worker de conciliación (F14) | Se cumple con límites |
| P10 | Secretos: cuáles hay, dónde viven, cuáles nunca toca el servicio | Se cumple con límites |
| P11 | Logs redactados y retención de datos personales | Se cumple con límites |
| P12 | Aislamiento entre tiendas por clave de agente | Se cumple con límites |
| P13 | Cada quote se paga a la dirección de su tienda | Se cumple con límites |
| P14 | Errores `500` sin texto interno | Se cumple; sin prueba automática |
| P15 | Preflight de protocolo | Se cumple con límites |
| P16 | Red por tienda y por quote; pubnet apagado, con tres cerrojos y topes duros | Se cumple con límites; nunca ejecutado contra pubnet |

### Cambios posteriores al commit revisado

Las fichas de abajo describen el commit revisado, `7b3dd67`, y se dejan como
estaban para que el informe se pueda leer contra lo que el revisor vio. Lo que
cambió después está aquí. **Nada de esta tabla ha pasado por una revisión
externa**, salvo que la fila lo diga.

Desde el 29 de diciembre de 2026 hay una tienda en la red principal, con los
topes de 5 USDC por orden y 20 por día. Ese día se probó el kill-switch sobre
ella y se hizo [un pago de ensayo con USDC real](/evidencia/#primer-pago-en-la-red-principal).
Donde las fichas dicen que nunca hubo una tienda ni un pago en pubnet, describen
el commit revisado.

| Ítem | Qué cambió | Prueba (`backend/src`) | Qué sigue sin cubrir |
| --- | --- | --- | --- |
| P1 | La verificación exige además que la transferencia venga de quien firmó el pago y que haya cerrado después de crearse el quote (con 120 s de tolerancia de reloj). 2026-12-10 | `settlement-worker.test.ts`: las dos "P1: …". Corrido también contra los dos pagos reales de testnet del 8 de diciembre: se verifican; con otro pagador o con un quote posterior, las dos fuentes los rechazan | La conciliación por búsqueda de eventos aplica la misma regla a cada candidato. Si el pagador no se puede leer de la autorización firmada, esa comprobación se omite. Un facilitador que suplantara a la vez RPC y Horizon sigue fuera de alcance |
| P2 | Un hash que ya liquidó un quote no liquida otro (2026-12-03). Desde el 2026-12-18 la base de datos también lo impide: índice único sobre el hash en minúsculas. Si una base ya tuviera un hash repetido, el servicio arranca igual, lo registra como error y `doctor -- --verify` falla hasta que se resuelvan esas filas | `payment-safety.test.ts`: "a transaction hash that already settled one quote cannot settle a second one". `db.test.ts`: las cuatro "P2, second barrier: …" | El índice no tiene revisión externa. La corrección del 3 de diciembre sigue pendiente de la [segunda revisión](/seguridad/revision-p2/) |
| P3 y P13 | El quote guarda la dirección de cobro con que se cotizó; el `402`, la verificación y el worker usan esa. Si la tienda cambia su dirección, el quote sin pagar se rechaza con `409` `quote_recipient_changed`. 2026-12-10 | `isolation.test.ts`: "P3/P13: …" | Los quotes anteriores al cambio no tienen dirección guardada y usan la actual de su tienda. Un quote rechazado por cambio de dirección sigue contando para el tope diario hasta que vence (10 minutos) |
| P6 | El tope diario se vuelve a evaluar al pagar. Un quote rechazado porque el total de Shopify supera un tope ya no deja su borrador en la tienda. 2026-12-10 | `isolation.test.ts`: "P6: …" | El borrado del borrador es de mejor esfuerzo: si Shopify falla al borrarlo, queda y se registra en el log. El tope cuenta cada quote en el día UTC en que se creó, también al pagar: alrededor de la medianoche UTC pueden pagarse en pocos minutos el final del tope de un día y el comienzo del siguiente |
| P8 | Prueba de que un quote sin pagar de una tienda detenida no se puede pagar. 2026-12-10 | `isolation.test.ts`: "P8: …" | Sin prueba de que un pago en vuelo termina |
| P9 | El worker pasa a `manual_review` con una transición condicionada, no con una escritura directa: un quote que cambió de estado mientras tanto no se pisa. 2026-12-10 | Las pruebas F14b y F15 siguen en verde | Sin prueba propia de la carrera |
| P12 | Las claves de agente nuevas vencen a los 90 días (`--days`, de 1 a 366). Una clave vencida responde `401` como una revocada (2026-12-10). Desde el 2026-12-18 también vencen las anteriores: al migrar la base reciben 90 días desde su creación, y nunca menos de 14 días desde la migración. `agent-key rotate` emite una clave nueva para la misma tienda y la misma persona; la anterior sigue sirviendo 24 horas por defecto (`--grace-hours`, de 0 a 168; con 0 se revoca en el acto) y la rotación nunca le alarga la vida | `isolation.test.ts`: "P12: …". `agent-keys.test.ts`: las cinco "P12: …" | La rotación la hace el operador a mano y la clave nueva viaja por un canal privado fuera de Setareh. Nada avisa a quien tiene una clave de que está por vencer |
| P15 | El chequeo de protocolo se repite cada 10 minutos y marca `consistent: false` cuando RPC y Horizon informan versiones distintas; `doctor` lo advierte. 2026-12-10 | `settlement-worker.test.ts`: "protocol preflight …" | Entre dos chequeos pueden pasar hasta 10 minutos. Es un aviso: no bloquea pagos |
| Tasa de cambio (no es un ítem del informe) | El quote ya no se cotiza con un número escrito en la configuración cuando `SETAREH_FX_MODE=live`: la tasa CLP/USDC se lee de dos fuentes de mercado, y el quote guarda la tasa, la fuente y la hora en que se observó. Con una tasa de más de 15 minutos no se cotiza (`503` `fx_rate_unavailable`, sin crear nada en Shopify; si la tasa vence mientras Shopify responde, el borrador se borra). Tampoco se cotiza si las dos fuentes difieren en más de 3 %, ni con un libro de órdenes sin compra o sin venta, o con más de 3 % entre ambas. Nunca se usa el precio de la última transacción, que no tiene hora. Una tienda en `stellar:pubnet` nunca se cotiza con la tasa fija (`503` `fx_rate_not_live`) y no se puede mover a pubnet sin tasa en vivo. 2026-12-18 | `fx.test.ts` (18 pruebas). `pubnet.test.ts`: "exchange rate: …" | La tasa se fija al cotizar y el quote vive 10 minutos: al pagar puede tener hasta 25. Las fuentes son dos servicios públicos sin SLA; si las dos fallan más de 15 minutos, o no coinciden, no se cotiza. Si sólo responde una, cotiza sola, sin segunda opinión: lo único que la acota entonces es la banda de 25 % alrededor de la referencia configurada, así que esa referencia hay que mantenerla. Una revisión independiente del cambio, hecha por un segundo agente sin acceso a las conclusiones del autor, encontró siete problemas en la primera versión; están corregidos y con prueba. Las tiendas de testnet siguen con la tasa fija mientras el despliegue no cambie de modo |

### Cada observación del informe, el commit que la cierra y su prueba

Una fila por observación del [informe del 3 de diciembre](/seguridad/revision-d4/).
Las pruebas están en `backend/src` y corren en la CI de cada commit de `main`;
una sola se corre con
`node ./node_modules/tsx/dist/cli.mjs --test --test-name-pattern="<nombre>" src/<archivo>.test.ts`.
"Cerrada" quiere decir corregida en el código y con su prueba. **Ninguna de
estas correcciones ha pasado por una revisión externa**; mientras no la tengan,
los topes de la red principal no suben.

| Observación del informe | Commit | Prueba | Estado |
| --- | --- | --- | --- |
| P2: un mismo hash podía liquidar dos quotes | [`d7e31d7`](https://github.com/Micoh18/setareh/commit/d7e31d7) (comprobación en el código), [`c3f3539`](https://github.com/Micoh18/setareh/commit/c3f353915b26a1967cdbf92a9f6caf6823dc9595) y [`d4cdd44`](https://github.com/Micoh18/setareh/commit/d4cdd44afe68dac49e783902443d42c9130b7f08) (índice único en la base) | `payment-safety.test.ts`: "a transaction hash that already settled one quote cannot settle a second one". `db.test.ts`: "P2, second barrier: the database itself refuses one Stellar transaction on two payments, whatever its letter case" y "P2, second barrier: a database that already holds a repeated hash still starts, reports it, and gets the index once the rows are resolved", más otras dos "P2, second barrier: …" | Cerrada |
| P1 y P2: no se comprobaba quién pagó ni que la transacción fuera posterior al quote | [`e171151`](https://github.com/Micoh18/setareh/commit/e171151) | `settlement-worker.test.ts`: "P1: a transfer of the right amount to the store that someone else paid is not this quote's payment" y "P1: a transfer that closed before the quote existed is not this quote's payment" | Cerrada |
| P3 y P13: el destinatario no quedaba fijo en el quote | [`3a4b5ef`](https://github.com/Micoh18/setareh/commit/3a4b5ef) | `isolation.test.ts`: "P3/P13: a quote keeps the payout address it was priced with; if the store changes it, the unpaid quote is refused" | Cerrada |
| P6: el tope diario no se volvía a evaluar al pagar; borrador huérfano si el total real superaba el tope | [`1b93f15`](https://github.com/Micoh18/setareh/commit/1b93f15) y [`3b63297`](https://github.com/Micoh18/setareh/commit/3b63297) (medianoche UTC) | `isolation.test.ts`: "P6: the daily cap is checked again at payment, and a quote refused on Shopify's total leaves no draft" y "P6: at payment a quote counts on the UTC day it was created, so one made before midnight is not refused after it" | Cerrada |
| P8: sin prueba de que una tienda detenida no cobra un quote ya creado | [`91bd88f`](https://github.com/Micoh18/setareh/commit/91bd88f) | `isolation.test.ts`: "P8: a store disabled after quoting cannot be paid (409), nothing settles and the other store keeps selling" | Cerrada. Sigue sin prueba de que un pago en vuelo termina |
| P9: el paso a `manual_review` no era una transición | [`1b93f15`](https://github.com/Micoh18/setareh/commit/1b93f15) | Sin prueba propia de la carrera; las pruebas F14b y F15 de `settlement-worker.test.ts` cubren el camino | Corregida, sin prueba propia |
| P12: las claves de agente no vencían ni rotaban | [`5e92c09`](https://github.com/Micoh18/setareh/commit/5e92c09) (las nuevas vencen) y [`c3f3539`](https://github.com/Micoh18/setareh/commit/c3f353915b26a1967cdbf92a9f6caf6823dc9595) (vencen todas; rotación) | `isolation.test.ts`: "P12: a new agent key expires; …". `agent-keys.test.ts`: "P12: keys issued before expiry existed get one when the database is migrated, and only once", "P12: rotating a key issues a new one for the same store and holder; the old one works through the overlap and no longer" y las otras tres "P12: …" | Cerrada |
| P15: `/health` mostraba un preflight guardado desde el arranque | [`5e92c09`](https://github.com/Micoh18/setareh/commit/5e92c09) | `settlement-worker.test.ts`: "protocol preflight reports both readers and flags a network newer than the tested version" | Cerrada |
| `npm run audit:prod` fallaba por `ws` | [`ae43836`](https://github.com/Micoh18/setareh/commit/ae43836) | El paso "Auditar dependencias de producción" de la CI | Cerrada |
| El checklist estaba desactualizado en el commit revisado | [PR #35](https://github.com/Micoh18/setareh/pull/35) | No aplica | Cerrada |
| Fallo intermitente de la primera corrida de `npm test` | Ninguno | No aplica | **Abierta.** No se ha reproducido en la prueba que señaló el revisor |
| P7 y P16: nunca ejecutados contra la red principal | No es un cambio de código | [Acta del kill-switch](/operaciones/red-y-kill-switch/#acta-del-29-de-diciembre-de-2026) y [pago de ensayo](/evidencia/#primer-pago-en-la-red-principal) | Ejecutados el 2026-12-29 por el equipo, antes de la revisión externa. Sin probar: el kill-switch con una compra en curso |

Fuera del informe, y también necesario para subir los topes: la tasa de cambio
con fuente y hora ([`c3f3539`](https://github.com/Micoh18/setareh/commit/c3f353915b26a1967cdbf92a9f6caf6823dc9595) y [`d4cdd44`](https://github.com/Micoh18/setareh/commit/d4cdd44afe68dac49e783902443d42c9130b7f08); `fx.test.ts`, 18 pruebas, y `pubnet.test.ts`:
"exchange rate: a pubnet store is never quoted with the configured rate, and a
store is not moved to pubnet without a live one"). El procedimiento de
devolución está escrito ([Devoluciones](/operaciones/devoluciones/); el comando
que lo prepara, `refund-plan`, tiene cuatro pruebas en `refund-plan.test.ts`),
y se ejecutó una vez en la red principal, el 30 de diciembre de 2026.

### P1 · Verificación en RPC y Horizon antes de completar

- **Afirmación.** Ninguna orden de Shopify se completa hasta que Stellar RPC y
  Horizon, consultados por separado, encuentran la misma transacción exitosa,
  en el mismo ledger, con una transferencia del contrato USDC de la red del
  quote, del monto exacto del quote a la dirección de su tienda. Si una fuente lo
  contradice (monto, destino, transacción fallida, ledgers distintos) el quote
  pasa a `manual_review`; si una fuente no lo ve aún o no responde, queda
  pendiente.
- **Código.** [`verifySettlement`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/settlement-verification.ts#L30)
  combina [`lookupTransaction`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/stellar-settlement.ts#L78)
  (eventos SEP-41 de la transacción en RPC) y
  [`lookupTransactionOnHorizon`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/stellar-horizon.ts#L71)
  (`asset_balance_changes` de sus operaciones). La puerta está en
  [`placePaidOrder`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L358):
  sin `verified_at` no se reclama la creación de la orden.
- **Pruebas.** `settlement-worker.test.ts`: "verifySettlement: verified only
  when RPC and Horizon agree; a contradiction wins over a missing record;
  errors are pending", "Horizon lookup matches the asset by its contract
  address and the amount in units", "the happy path verifies on both readers
  inside the request and creates the order".
- **Reproducir.** `--test-name-pattern="verifySettlement|Horizon lookup|happy path"`
  en `src/settlement-worker.test.ts`. En testnet: tras una compra,
  `GET /v1/orders/<quoteId>` devuelve `payment.verification` con `verdict`,
  `ledger` y lo que dijo cada fuente; el hash se puede contrastar en cualquier
  explorador de testnet.
- **Qué no cubre.** No se comprueba quién pagó ni que la transacción sea
  posterior al quote: cualquier transferencia del monto exacto a la tienda
  sirve (ver P2). Si RPC y Horizon fueran suplantados a la vez, o sus URLs de
  configuración apuntaran a un servidor hostil, la verificación no lo detecta.
  No hay prueba con un activo distinto de USDC del lado de RPC; el de Horizon
  sí la tiene.

### P2 · Un hash liquida un solo quote

- **Afirmación.** Una transacción de Stellar sólo puede liquidar un quote.
- **Estado en el commit revisado: no se cumple en el camino normal de pago.**
  La regla existía sólo en la conciliación: [`recordReconciledSettlement`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L330)
  y [`reconcileUnknownPayment`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/payment-reconciliation.ts#L34)
  rechazan un hash que ya pertenece a otro quote. El camino normal,
  [`recordSettlement`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L344),
  guardaba el hash que informa el facilitador sin esa comprobación, y la columna
  `payment.stellar_transaction_hash` no es única
  ([esquema](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/db.ts#L129)).
  Como P1 no exige pagador ni que la transacción sea posterior al quote, un
  facilitador que repitiera el hash de un pago anterior de la misma tienda y el
  mismo monto completaba un segundo pedido sin un segundo pago. Se reprodujo con
  los dobles de red el 2026-11-30, y el revisor lo reprodujo por su cuenta el
  2026-12-03: dos quotes de 10 USDC, un solo hash, dos órdenes completadas.
- **Corregido después de la revisión (2026-12-03).** Desde el commit
  [`d7e31d7`](https://github.com/Micoh18/setareh/commit/d7e31d7898e551ae97686ff6c5eed56ecb9d85d0),
  [`recordSettlement`](https://github.com/Micoh18/setareh/blob/d7e31d7898e551ae97686ff6c5eed56ecb9d85d0/backend/src/commerce.ts#L344)
  hace la misma comprobación que la conciliación antes de guardar el pago
  ([`getQuoteIdByTransaction`](https://github.com/Micoh18/setareh/blob/d7e31d7898e551ae97686ff6c5eed56ecb9d85d0/backend/src/db.ts#L549),
  que compara el hash sin distinguir mayúsculas). Un hash que ya liquidó otro
  quote no se registra: el quote queda en `manual_review`, sin pago guardado y
  sin orden. Es la corrección que propuso el revisor. Este cambio es posterior
  al commit revisado y no ha pasado por una revisión externa.
- **Pruebas.** En el commit revisado, sin prueba automática del camino normal;
  la conciliación sí la tenía: `payment-unknown.test.ts`, "reconciliation
  refuses to pick between two matching transfers or reuse another quote's" y "a
  reconciled settlement completes the order once; an unpaid verdict frees
  nothing to charge". Desde la corrección: [`payment-safety.test.ts`](https://github.com/Micoh18/setareh/blob/d7e31d7898e551ae97686ff6c5eed56ecb9d85d0/backend/src/payment-safety.test.ts#L139),
  "a transaction hash that already settled one quote cannot settle a second
  one", que paga dos quotes por HTTP con un facilitador que repite el hash.
- **Reproducir.** En el commit revisado,
  `grep -n getQuoteIdByTransaction backend/src/*.ts`: fuera de `db.ts` sólo
  aparece en la conciliación, no en `recordSettlement`. En `main`,
  `--test-name-pattern="already settled one quote"` en
  `src/payment-safety.test.ts`.
- **Qué no cubre.** Exige un facilitador defectuoso o malicioso: un comprador
  no puede hacerlo solo. La corrección cierra el hash repetido entre quotes que
  Setareh registró. Sigue abierto lo que P1 no comprueba: quién pagó y que la
  transacción sea posterior al quote. Una transferencia del monto exacto a la
  tienda que nunca pasó por Setareh podría presentarse una vez como pago de un
  quote. La columna del hash sigue sin restricción de unicidad en la base; la
  regla vive en el código.

### P3 · Lo liquidado coincide con el quote

- **Afirmación.** Antes de registrar un pago, los requisitos que el facilitador
  dice haber liquidado (red, activo, destinatario, monto en unidades) son
  exactamente los del quote; si no, no se registra pago y el quote pasa a
  `manual_review`.
- **Código.** [`assertSettlementMatchesQuote`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L476),
  llamado desde `recordSettlement`; si falla,
  [`onAfterSettle`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L283)
  deja el quote en `manual_review` (`payment.unrecorded` en el log).
- **Pruebas.** `db.test.ts`: "rejects a settled payload whose Stellar
  requirements differ from its quote"; `payment-safety.test.ts`: "a settlement
  that cannot be recorded parks the quote in manual review without ordering".
- **Reproducir.** `--test-name-pattern="rejects a settled payload"` en
  `src/db.test.ts` y `--test-name-pattern="cannot be recorded"` en
  `src/payment-safety.test.ts`.
- **Qué no cubre.** Compara lo que el propio facilitador declara; la prueba
  real es P1. El destinatario no queda congelado en el quote: es la dirección
  **actual** de la tienda, leída al pagar y otra vez al verificar
  ([`recipientFor`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L118);
  la tabla `quote` no guarda destinatario). Si la tienda cambia su dirección
  entre el pago y la verificación, un pago correcto termina en `manual_review`
  (falla hacia el lado seguro, pero falla).

### P4 · Hash de otra red, inexistente, con otro monto o visto por una sola fuente

- **Afirmación.** (F16) Si el facilitador informa un settlement en una red
  distinta de la del quote, en cualquiera de los dos sentidos, se responde
  `409` en el acto, no se registra pago y el quote pasa a
  `manual_review`. (F15) Un hash que ninguna fuente ve no crea orden y a los
  cinco minutos se escala. (F15b) Un hash que sólo una fuente ve no crea orden.
  (F17) Un hash con otro monto se rechaza de inmediato.
- **Código.** Red: [`onAfterSettle`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L291)
  y [`rejectSettlementNetwork`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L206).
  El resto: P1 y [`verifyAndPlace`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/settlement-worker.ts#L111).
- **Pruebas.** `settlement-worker.test.ts`: "F15: the facilitator answers OK
  with a hash the network never shows; no order is created and the quote is
  held after the deadline", "F15b: a hash that only one reader sees never
  completes the order until both agree", "F16: a hash from another network is
  refused on the spot: no payment is recorded and the quote goes to manual
  review", "F17: a hash whose transfer carries another amount is contradicted
  by both readers; the quote is held immediately".
- **Reproducir.** `--test-name-pattern="^F1[4-7]" src/settlement-worker.test.ts`
  (6 pruebas, incluye las dos F14 de P9).
- **Qué no cubre.** F16 depende de que el facilitador declare la red. Si la
  omite o declara testnet con un hash de mainnet, el rechazo no es inmediato:
  el RPC y el Horizon de testnet no lo encuentran, y el quote cae en el caso
  F15 (`manual_review` a los cinco minutos, sin orden).

### P5 · Idempotencia por quote, incluido el reintento concurrente

- **Afirmación.** Un quote se liquida una vez y crea una orden. Un reintento
  tras el pago responde `409` sin llamar al facilitador; dos pagos simultáneos
  del mismo quote terminan en un settlement y un `409`; dos intentos de crear
  la orden crean una.
- **Código.** Reclamación atómica del settlement
  ([`claimPaymentSubmission`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/db.ts#L495),
  `UPDATE … WHERE status = 'payment_required' AND expires_at > ?`) desde
  [`onBeforeSettle`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L273),
  que aborta el settlement si pierde. Reclamación de la orden
  ([`claimShopifyOrderCreation`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/db.ts#L554)).
  `payment.quote_id` y `orders.quote_id` son `UNIQUE`. Guarda previa en memoria
  ([`paying`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L347)).
- **Pruebas.** `isolation.test.ts`: "I5: retrying a paid quote is refused (409)
  with one settlement and one order", "I6: two simultaneous payments of the
  same quote settle once; the other gets 409". `payment-safety.test.ts`: "two
  requests that both pass the route guard can claim settlement only once", "a
  lost settlement claim stops the facilitator call instead of being logged and
  ignored", "a paid retry after success neither settles nor orders again".
  `db.test.ts`: "claims Shopify completion once when paid-order retries
  overlap". `agent-mcp.test.ts`: "the buyer-side MCP exposes the evaluator
  tools, relays the request id and reports a repeated payment as rejected
  before signing".
- **Reproducir.** `--test-name-pattern="^I[56]:" src/isolation.test.ts` y
  `src/payment-safety.test.ts` entero. En testnet: pagar un quote y repetir
  `npm run demo:pay -- <quoteId>`; la segunda vez responde `409` antes de
  firmar y `GET /v1/orders/<quoteId>` muestra la misma orden y el mismo hash.
- **Qué no cubre.** La garantía es de una sola instancia con una sola base
  SQLite; el conjunto `paying` vive en memoria. Con varias instancias sobre la
  misma base seguiría valiendo la reclamación en la base, no la guarda en
  memoria. No impide que un mismo hash liquide dos quotes distintos (P2).

### P6 · Topes por orden y por día antes de crear el draft

- **Afirmación.** Un quote que supera el tope por orden de su tienda, o que
  haría superar su tope del día (UTC), responde `402` sin requisitos de pago y
  sin crear un draft en Shopify. El tope diario cuenta lo pagado, lo que está
  en vuelo y los quotes sin pagar que aún pueden pagarse.
- **Código.** [`assertWithinLimits`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L126),
  llamado en [`createQuote`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L242)
  con el precio del catálogo antes del draft y otra vez con el total de
  Shopify; [`committedUsdc`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/db.ts#L338).
  El tope por orden se vuelve a comprobar al pagar
  ([`getPayableQuote`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L263)).
- **Pruebas.** `isolation.test.ts`: "I3: an order above the store's per-order
  cap is refused before quoting (402)", "I4: orders beyond the store's per-day
  cap are refused (402), per store and per UTC day".
- **Reproducir.** `--test-name-pattern="^I[34]:" src/isolation.test.ts`. En
  testnet: `GET /v1/merchants/<merchantId>` muestra los topes; un quote por
  encima responde `402` con `order_limit_exceeded` o `daily_limit_exceeded`.
- **Qué no cubre.** Los topes están en USDC calculados con la tasa configurada
  del despliegue, no con una tasa de mercado. La segunda comprobación ocurre
  después de crear el draft: si dos quotes simultáneos caben en la primera y
  no en la segunda, el rechazado deja un draft huérfano en Shopify (no se
  cobra nada; no hay prueba de concurrencia de topes). Un quote creado antes
  de medianoche UTC cuenta en el día en que se creó aunque se pague después.

### P7 · Kill-switch de pubnet

- **Afirmación.** `npm run merchant -- network <merchantId> testnet` devuelve
  una tienda a testnet con un comando, sin confirmación, sin reinicio y sin
  consultar la red antes del cambio. Desde ese instante: ningún quote nuevo de
  esa tienda sale en `stellar:pubnet`; sus quotes de pubnet aún sin pagar
  responden `409` con `quote_network_disabled`, sin requisitos de pago; los
  pagos de pubnet ya en vuelo (incluidos los `payment_unknown`) se terminan de
  verificar en pubnet y crean una sola orden, y su reintento responde `409`.
  Hay además un cierre global: arrancar el servicio sin `SETAREH_PUBNET=allowed`
  deja a toda tienda de pubnet sin cotizar ni cobrar, sin tocar la base de datos.
- **Código.** [`switchMerchantNetwork`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/merchant-network.ts#L97)
  (la rama a testnet cambia la fila antes de cualquier otra cosa), llamado desde
  [`merchant.ts`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/merchant.ts#L71).
  Quotes nuevos: [`sellingMerchant`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L79)
  y [`networkOpen`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/networks.ts#L86).
  Quotes sin pagar: [`assertQuoteNetworkOpen`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L96),
  que se comprueba al pedir los requisitos de pago
  ([`getPayableQuote`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L263))
  y otra vez al reclamar la liquidación
  ([`markPaymentSubmitted`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L283)).
  Cierre global: [`loadConfig`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/config.ts#L142).
- **Pruebas.** `pubnet.test.ts`: "kill-switch: new quotes go to testnet at
  once, an unpaid pubnet quote can no longer be paid, a pubnet payment in
  flight finishes on pubnet with one order", "kill-switch and worker: a pubnet
  payment_unknown is reconciled and verified on pubnet after the store moved
  back to testnet", "global kill-switch: closing the deployment lock (a restart
  without SETAREH_PUBNET) stops pubnet for every store without touching the
  database", "kill-switch with a payout address that does not exist on testnet:
  the store goes back to testnet and is disabled, not left quoting into it".
- **Reproducir.** `--test-name-pattern="kill-switch" src/pubnet.test.ts`. En el
  servicio público sólo se puede comprobar el estado apagado: `GET /health`
  muestra `stellar:pubnet` con `lock: "closed"` y la red de cada tienda. El
  procedimiento del operador está en
  [Red por tienda y kill-switch](/operaciones/red-y-kill-switch/).
- **Qué no cubre.** No se ha ejecutado nunca contra pubnet: todas las pruebas
  usan dobles de red, y ninguna tienda ha estado en pubnet. El cierre por
  tienda es inmediato, pero el cierre global exige reiniciar el servicio. El
  comando necesita acceso de operador a la instancia; no hay un botón para la
  tienda. Un pago que la persona compradora ya firmó y el facilitador ya
  liquidó no se revierte: se verifica y se entrega. Si la dirección de cobro no
  puede recibir USDC de testnet, la tienda vuelve a testnet y queda `disabled`
  hasta que su dueña corrija la dirección; si Horizon de testnet no responde en
  ese momento, esa comprobación se omite y el comando lo avisa.

### P8 · Detener una tienda (`merchant disable`)

- **Afirmación.** `npm run merchant -- disable <merchantId>` detiene en el acto
  los quotes nuevos de esa tienda y los pagos de sus quotes aún sin pagar;
  los pagos ya en vuelo terminan y crean su orden. Desinstalar la app en
  Shopify hace lo mismo.
- **Código.** [`merchant.ts`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/merchant.ts#L64);
  [`sellingMerchant`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L79)
  (cotizar y pagar exigen tienda activa); `placePaidOrder` usa la tienda sin
  exigir que esté activa.
- **Pruebas.** `shopify-oauth.test.ts`: "HTTP install, callback and uninstall
  webhook routes" comprueba que la tienda desinstalada queda `disabled`.
  Desde el 2026-12-10, `isolation.test.ts`: "P8: a store disabled after
  quoting cannot be paid (409), nothing settles and the other store keeps
  selling" comprueba que un quote sin pagar de una tienda detenida responde
  `409` `merchant_not_enabled`, sin llamar al facilitador y sin orden. Sigue
  sin prueba automática de que un pago en vuelo termina.
- **Reproducir.** Leer `sellingMerchant` y `getPayableQuote`. En una copia
  local: crear un quote, `npm run merchant -- disable <merchantId>` y pagarlo;
  responde `409` `merchant_not_enabled`.
- **Qué no cubre.** No cambia de red; es un apagado de la tienda, no el
  kill-switch de la adenda. No hay apagado global con un solo comando; se
  deshabilita tienda por tienda.

### P9 · `payment_unknown` y worker de conciliación

- **Afirmación.** Si el facilitador no da una respuesta definitiva, el quote
  queda en `payment_unknown` y no acepta otro pago. Un proceso interno lo
  revisa cada 30 segundos contra la red: si encuentra la transferencia, la
  verifica en RPC y Horizon (P1) y crea la orden; si la autorización firmada
  venció sin transferencia, lo cierra como `payment_failed`; si hay más de una
  transferencia candidata o datos inconsistentes, `manual_review`; si en cinco
  minutos no hay decisión, `manual_review`. Un quote en `payment_submitted` o
  `creating_shopify_order` por más de cinco minutos (proceso reiniciado) se
  retoma solo.
- **Código.** [`runSettlementTick`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/settlement-worker.ts#L42),
  [`reconcileUnknown`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/settlement-worker.ts#L81),
  [`reconcileUnknownPayment`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/payment-reconciliation.ts#L34).
  Plazos en [`config.ts`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/config.ts#L154)
  (`SETAREH_SETTLEMENT_MAX_UNKNOWN_MS`, 5 min; intervalo 30 s).
- **Pruebas.** `settlement-worker.test.ts`: "F14: the facilitator settles
  on-chain but answers 504; the worker completes the order from the network
  alone, within the deadline", "F14b: a payment_unknown quote whose
  authorization expired with no transfer is closed as payment_failed, and a
  stuck one past the deadline is escalated", "the worker resumes interrupted
  settlements and orders, and purges personal data on its schedule".
  `payment-unknown.test.ts` (10 pruebas, entre ellas "a facilitator that fails
  without a definite answer holds the quote as payment_unknown",
  "reconciliation declares a quote unpaid only after the buyer's authorization
  expired", "reconciliation sends inconsistent or unverifiable cases to an
  operator"). `operations.test.ts`: las dos pruebas "F11".
- **Reproducir.** `src/payment-unknown.test.ts` entero y
  `--test-name-pattern="^F14|worker resumes" src/settlement-worker.test.ts`.
  Cómo actúa una persona después: [Estados y recuperación](/operaciones/estados-y-recuperacion/).
- **Qué no cubre.** El worker sólo corre cuando el servicio sirve HTTP (el
  despliegue público lo hace; un MCP local por stdio no). Los cinco minutos se
  cuentan desde el último cambio de estado y se cumplen en la siguiente pasada
  (hasta 30 s más). Un quote ya en `manual_review` deja de vigilarse: si la
  transferencia aparece después, la concilia una persona con
  `reconcile:payment`. El plazo de la autorización firmada lo decide la wallet
  compradora, no el servidor.

### P10 · Secretos

- **Afirmación.** El servicio no tiene ni recibe ninguna clave privada de
  Stellar: ni la de la wallet compradora ni la de la tienda. Los secretos que
  sí guarda son el de cada app de Shopify y la clave de cifrado de tokens
  (entorno del despliegue), los tokens OAuth de cada tienda (base de datos,
  cifrados con AES-256-GCM ligados a la tienda) y el hash SHA-256 de cada
  clave de agente.
- **Código.** Las únicas lecturas de `AGENT_STELLAR_PRIVATE_KEY` están en el
  lado comprador ([`agent-wallet.ts`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/agent-wallet.ts),
  `agent-mcp.ts`, `demo-agent.ts`); el servidor (`index.ts`, `http.ts`,
  `commerce.ts`) no la importa. Claves de agente:
  [`hashAgentKey`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/agent-keys.ts#L14).
  Tabla completa en [Secretos](#secretos-qué-existe-y-quién-lo-custodia).
- **Pruebas.** `isolation.test.ts`: "agent keys are stored as hashes and never
  written to the log". `shopify-oauth.test.ts`: "token cipher round-trips and
  binds ciphertext to its shop", "completes an install once and stores only
  encrypted tokens". `security.test.ts`: "the agent payment CLI redacts its
  wallet secret when a request fails". `db.test.ts`: "migrates a pre-existing
  merchant table without persisting Shopify secrets".
- **Reproducir.** `grep -ln "AGENT_STELLAR_PRIVATE_KEY\|fromSecret" backend/src/*.ts`
  lista sólo los tres archivos del lado comprador. Las pruebas:
  `src/security.test.ts` y
  `--test-name-pattern="token cipher|encrypted tokens" src/shopify-oauth.test.ts`.
- **Qué no cubre.** No hay gestor de secretos ni rotación automática; la clave
  de cifrado vive en el entorno del servidor junto a la base. Las claves de
  agente no vencen. Los snapshots del volumen contienen la base con tokens
  cifrados.

### P11 · Logs y retención

- **Afirmación.** Cada línea de log es JSON con campos de una lista permitida;
  todo texto se filtra contra correos, seeds Stellar, tokens Shopify,
  credenciales `Bearer`/`Basic`, claves de agente completas y blobs largos
  (pagos firmados, XDR). Correo y dirección de envío se borran solos a los 30
  días de vencido un quote sin orden y a los 90 de creada la orden, junto con
  el receipt crudo del facilitador en el segundo caso.
- **Código.** [`ALLOWED_FIELDS`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/log.ts#L31)
  y [`SCRUBBERS`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/log.ts#L41);
  [`purgePersonalData`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/db.ts#L637),
  ejecutado una vez al día por el worker (`SETAREH_RETENTION_AUTO`, activo por
  defecto) o con `npm run purge -- --apply`.
- **Pruebas.** `log.test.ts`: "scrub masks emails, Stellar secrets, Shopify
  tokens, credentials and encoded blobs", "log keeps only allowlisted fields
  and tags lines with the active correlation ID", "a full paid purchase logs
  every step under its request ID without buyer data or payment secrets".
  `db.test.ts`: "purges buyer email, address and raw receipt only after the
  retention window, never for quotes an operator still needs".
- **Reproducir.** `src/log.test.ts` entero y `--test-name-pattern="purges buyer"
  src/db.test.ts`. Política completa en [Logs y retención](/operaciones/logs-y-retencion/).
- **Qué no cubre.** El filtro es por patrones: un secreto con otro formato que
  llegue dentro del campo `message` sólo se trunca a 300 caracteres. Las
  direcciones públicas Stellar sí se registran. La retención del stream de
  logs es la del proveedor. Los quotes en `manual_review` o `payment_unknown`
  no se purgan hasta que una persona los cierre.

### P12 · Aislamiento entre tiendas por clave de agente

- **Afirmación.** Toda ruta `/v1` exige una clave de agente; la tienda sale de
  la clave. Nombrar otra tienda, o leer o pagar un quote u orden de otra
  tienda, responde `401` antes de entregar un desafío de pago o llamar al
  facilitador. La creación de quotes está limitada por clave y por tienda por
  hora, con el contador en la base.
- **Código.** [Middleware `/v1`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L217),
  [`merchantOf`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L230),
  [`assertOwns`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L238),
  [`throttleQuotes`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L244),
  [`authenticateAgentKey`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/agent-keys.ts#L30).
- **Pruebas.** `isolation.test.ts`: "I1: a key of one store cannot quote in
  another (401)", "I2: a key of one store cannot pay another store's quote
  (401), and each quote pays its own store", "the quote rate limit is per agent
  and survives a restart of the service", "repeated requests without a valid
  key are throttled per address".
- **Reproducir.** `--test-name-pattern="^I[12]:|rate limit|throttled per address"
  src/isolation.test.ts`. En testnet: `curl -i https://api.setareh.site/v1/catalog`
  sin cabecera `Authorization` responde `401`.
- **Qué no cubre.** `SETAREH_AGENT_AUTH=off` desactiva toda la autenticación
  de `/v1` y sólo deja un `warn` en el log al arrancar; nada impide arrancar
  así en una dirección pública; `/health` dice `agentAuth`. Las claves no vencen ni rotan; se revocan a
  mano. Una ruta nueva que olvide `assertOwns` no estaría cubierta.

### P13 · Cada quote se paga a la dirección de su tienda

- **Afirmación.** El desafío `402` de un quote nombra como `payTo` la dirección
  de cobro de su tienda, y la verificación exige esa misma dirección. La
  dirección sólo la fija la tienda en su página de configuración; el entorno
  del servidor no la sobrescribe.
- **Código.** [`recipientFor`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L118),
  usado en las [rutas x402](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L327)
  y en [`expectedSettlement`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L162).
- **Pruebas.** `isolation.test.ts`: "I2: a key of one store cannot pay another
  store's quote (401), and each quote pays its own store", "a store that set
  its own payout address is never overwritten by the environment".
  `merchant-setup.test.ts`: "a second store installs with its own app, sets
  its payout address and caps, and only then sells", "the payout account check
  asks Horizon whether the account exists and trusts USDC".
- **Reproducir.** `--test-name-pattern="^I2:|never overwritten" src/isolation.test.ts`.
- **Qué no cubre.** La dirección no se congela en el quote (ver P3). Quien
  controle la sesión de Shopify de la tienda puede cambiarla; no hay
  confirmación por un segundo canal.

### P14 · Errores `500` sin texto interno

- **Afirmación.** Una respuesta `500` nunca devuelve el texto del error
  interno, que puede venir de Shopify o del facilitador; el detalle queda en
  el log redactado bajo el `correlationId`.
- **Código.** [Manejador de errores](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/http.ts#L393).
- **Pruebas.** Sin prueba automática.
- **Reproducir.** Leer las líneas 355 a 360 del manejador.
- **Qué no cubre.** Los errores `4xx` sí devuelven su mensaje. Se clasifican
  por expresión regular sobre el texto del error, así que un error interno
  cuyo texto contenga, por ejemplo, "limit" o "not found" sale como `409` o
  `404` con ese texto.

### P15 · Preflight de protocolo

- **Afirmación.** Al arrancar, en `doctor -- --verify` y en `/health`, el
  servicio compara la versión de protocolo que anuncian RPC y Horizon con la
  que esta versión probó (30) y avisa si la red va por delante.
- **Código.** [`checkProtocol`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/stellar-preflight.ts#L26).
- **Pruebas.** `settlement-worker.test.ts`: "protocol preflight reports both
  readers and flags a network newer than the tested version".
- **Reproducir.** `curl https://api.setareh.site/health`.
- **Qué no cubre.** Es un aviso: no bloquea cotizaciones ni pagos.

### P16 · La red es de cada tienda y de cada quote; pubnet apagado, con tres cerrojos y topes duros

- **Afirmación.** Cada quote guarda la red de su tienda al cotizar, y los
  requisitos del `402`, la verificación en RPC y Horizon, el worker y la
  conciliación usan la red del quote, no la del proceso. `stellar:pubnet` sólo
  funciona con tres cerrojos abiertos a la vez: (1) el despliegue lo permite
  (`SETAREH_PUBNET=allowed`, más RPC y facilitador de pubnet configurados);
  (2) el operador movió esa tienda con
  `npm run merchant -- network <merchantId> pubnet --confirm <merchantId>`, que
  se niega si la cuenta de cobro no existe en pubnet o no tiene trustline al
  USDC de pubnet, o si el RPC, Horizon o el facilitador de pubnet no responden
  como red pública; (3) el monto cabe bajo los topes duros de 5 USDC por orden y
  20 USDC por día, que se aplican como el menor entre ellos y los de la tienda.
  La página de configuración de la tienda no puede cambiar la red. El agente
  comprador de referencia firma sólo en testnet salvo que su `agent.env` diga
  `AGENT_NETWORK=stellar:pubnet`.
- **Código.** Red del quote: columna `quote.network`
  ([migración](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/db.ts#L201)),
  leída con [`asNetwork`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/commerce.ts#L30).
  Cerrojo: [`networkOpen`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/networks.ts#L86)
  y [`loadConfig`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/config.ts#L142).
  Activación: [`switchMerchantNetwork`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/merchant-network.ts#L97).
  Topes duros: [`PUBNET_HARD_CAPS`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/networks.ts#L29)
  y [`effectiveCaps`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/networks.ts#L49).
  Agente: [`payQuote`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/agent-wallet.ts#L199).
  `STELLAR_NETWORK` con otro valor que `stellar:testnet` sigue impidiendo el
  arranque ([`loadConfig`](https://github.com/Micoh18/setareh/blob/7b3dd678372671d7aa13cd8ade5850c421317d3f/backend/src/config.ts#L101)):
  pubnet no se elige para todo el proceso.
- **Pruebas.** `pubnet.test.ts`: "lock closed: a store left on pubnet in the
  database does not quote and says so in an error log; activation is refused",
  "hard caps: a pubnet store with its own 200/1500 caps is held to 5 USDC per
  order and 20 per day, refused with a 402 and no draft", "a store's own cap
  below the hard cap still wins on pubnet", "activation: refused without
  --confirm, without a pubnet account, without a pubnet trustline or with
  pubnet not answering; accepted and logged otherwise", "crossed networks: a
  facilitator reporting the other network never settles a quote, in either
  direction", "crossed networks: a hash valid on testnet does not complete a
  pubnet quote, and a pubnet hash does not complete a testnet quote", "two
  stores, one on each network, do not affect each other: own 402 network, payTo
  and asset, own daily amount", "a store's testnet quotes never count against
  its pubnet day", "the setup page cannot change the network and checks the
  payout account on the store's own network", "migration: a database with the
  current schema starts and every existing quote is a testnet quote".
  `agent-network.test.ts`: "agent: refuses to sign a pubnet quote unless
  agent.env says AGENT_NETWORK=stellar:pubnet, and never echoes the secret".
- **Reproducir.** `node ./node_modules/tsx/dist/cli.mjs --test src/pubnet.test.ts src/agent-network.test.ts`.
  En el servicio público: `GET /health` muestra `stellar:pubnet` con
  `lock: "closed"`, `configured: false` y los topes duros; las dos tiendas
  están en `stellar:testnet`.
- **Qué no cubre.** Nada de esto se ha probado contra la red pública: las
  pruebas usan dobles y no se ha hecho ningún pago en mainnet. El facilitador
  público que el servicio usa en testnet no anuncia `stellar:pubnet`, así que
  pubnet exige otro facilitador, con su propia clave, que todavía no está
  elegido ni configurado; tampoco hay un RPC público de pubnet operado por la
  Stellar Development Foundation, de modo que el RPC será de un tercero sin
  acuerdo de servicio. Subir los topes duros es un cambio de código, no una
  protección criptográfica: quien pueda desplegar puede cambiarlos. Sigue sin
  prueba automática el rechazo de `STELLAR_NETWORK` al arrancar. Los límites de
  P2 y P6 (hash repetido, concurrencia de topes) valen igual en pubnet, donde
  el dinero es real.

## Riesgos abiertos (2026-11-24)

1. Facilitador x402 público sin SLA que puede liquidar y responder `504`. La
   orden ya no depende de su respuesta (se completa por lo que dicen RPC y
   Horizon), pero sigue siendo el único camino para enviar la transacción.
2. Sin gestor de secretos ni rotación automatizada; la clave de cifrado vive
   en el entorno del servidor.
3. Dos copias del SDK de Stellar en el árbol de dependencias.
4. Instalar el entorno del agente sigue costando unos 45 minutos a una persona
   no técnica. No es un riesgo de seguridad, pero sí de adopción.
5. Si Stellar RPC y Horizon fueran suplantados a la vez, la verificación doble
   no lo detectaría; ambas URLs son configuración del servidor.
6. Las claves de agente las emite y las reparte una persona por un canal
   privado; no vencen solas ni rotan.
7. Quien controle la sesión de Shopify de una tienda puede cambiar su
   dirección de cobro; no hay confirmación por un segundo canal.
8. El camino normal de pago no comprueba quién pagó ni que la transacción
   sea posterior al quote (P1 y P2 del checklist). Añadido el 2026-11-30. La
   parte más grave, que un mismo hash liquidara dos quotes de la misma tienda
   y el mismo monto, se corrigió el 2026-12-03; esa corrección no ha pasado
   por una revisión externa.
9. El destinatario de un quote no se congela al cotizar (P3 del checklist).
   Añadido el 2026-11-30.

Cambios del 2026-12-10, ninguno revisado todavía por alguien externo: el
riesgo 9 queda cerrado (el quote guarda su dirección de cobro). Del riesgo 8
queda cerrado lo que faltaba (pagador y posterioridad al quote), con un
límite: si el pagador no se puede leer de la autorización firmada, esa
comprobación se omite. Del riesgo 6, las claves nuevas vencen a los 90 días;
siguen repartiéndose a mano y las anteriores no vencen. Detalle en
[Cambios posteriores al commit revisado](#cambios-posteriores-al-commit-revisado).

Cerrado el 2026-11-24 (entregable D2): el riesgo 3 de la lista del 2026-11-20,
"rate limit en memoria y sin autenticación de agentes". Los riesgos 4, 5 y 6
de esa lista pasan a ser los 3, 4 y 5 de esta.

Cerrados el 2026-11-20 (sprint de noviembre, entregable D1): la
autoconciliación de `payment_unknown` sin operador, la purga automática de
datos personales y el preflight de protocolo. Los riesgos 2, 4, 5 y 7 de la
lista del 2026-11-08 pasan a ser los 1, 2, 3 y 4 de esta.

## Datos que nunca deben aparecer en este sitio

- `SHOPIFY_CLIENT_SECRET`, tokens de acceso o archivos `.env` reales.
- `AGENT_STELLAR_PRIVATE_KEY` o cualquier seed de wallet.
- Correos, direcciones, IDs de pedidos de clientes o receipts completos.
- Logs sin depuración ni valores de configuración que permitan reproducir un
  entorno privado.

Usa `.private-docs/` para notas internas; Git lo ignora. El portal público se
genera únicamente desde `Docs/`.

## Límites del MVP

Setareh no es todavía un servicio de producción. Identifica a los agentes con
claves emitidas a mano y separa las tiendas por clave, pero no incluye cuentas
de usuario, autoservicio de claves, rate limiting más allá de la creación de quotes y de los intentos sin clave, gestión de secretos, webhooks de
Shopify distintos de la desinstalación, monitoreo centralizado, reembolsos automáticos ni
políticas avanzadas por colección o zona.

El soporte de `stellar:pubnet` (mainnet) existe en el código, apagado: exige
abrir un cerrojo de despliegue, activar cada tienda con un comando confirmado, y
aplica topes duros de 5 USDC por orden y 20 USDC por día. Ninguna tienda está
activa en pubnet y no se ha hecho ningún pago en mainnet. Ver
[Red por tienda y kill-switch](/operaciones/red-y-kill-switch/).

No publiques el HTTP local directamente. Una exposición productiva requiere,
como mínimo, HTTPS, control de acceso, WAF/rate limiting, almacenamiento de
secretos, cifrado apropiado, auditoría, backups, alertas y una revisión
independiente de seguridad.

## Ante un evento irregular

Si un pago aparece liquidado pero la orden no está `created`, no repitas el
pago. Conserva el `quoteId`, consulta estado y sigue el proceso de
[recuperación](/operaciones/estados-y-recuperacion/). Si hay sospecha de
exposición de una clave, revócala o reemplázala en el proveedor correspondiente
y documenta el incidente sólo en canales privados.
