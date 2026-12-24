---
title: Referencia MCP
description: Herramientas MCP disponibles para descubrir, cotizar y seguir una compra Setareh.
---

Setareh se expone como un servidor MCP por `stdio`. Configúralo de forma local:

```toml
[mcp_servers.setareh]
command = "npm.cmd"
args = ["run", "dev"]
cwd = "C:/ruta/a/setareh/backend"
```

En todas las herramientas `merchantId` es el identificador de la tienda (la
parte de su dominio Shopify anterior a `.myshopify.com`). Es opcional mientras
la instancia atienda una sola tienda. Este servidor corre junto a la base de
datos de quien opera Setareh y no usa claves de agente; los agentes
compradores usan la [API HTTP](/referencia/http-x402/) con su clave.

## `search_catalog`

Busca variantes activas en Shopify; no cobra, no reserva stock.

```json
{ "merchantId": "mi-tienda", "query": "tortuga", "limit": 10 }
```

Devuelve productos, variantes, SKU cuando existe y una evaluación de
disponibilidad. El precio viene en la moneda de la tienda (`price` y
`currency`) junto con `estimatedUsdc`, una estimación al tipo de cambio
vigente (`null` si en ese momento no hay tasa); el monto que se paga lo fija
el quote, que dice con qué tasa, de qué fuente y de qué hora. `limit` acepta de 1 a 25.

## `check_availability`

Vuelve a consultar Shopify antes de cotizar.

```json
{
  "merchantId": "mi-tienda",
  "variantId": "gid://shopify/ProductVariant/123",
  "quantity": 1
}
```

Los estados posibles son `READY_TO_SHIP`, `MADE_TO_ORDER` y `OUT_OF_STOCK`.
Para una pieza por encargo, informa el plazo antes de continuar; la consulta no
reserva inventario.

## `create_quote`

Crea un draft order, fija los importes y devuelve el `quoteId`.

```json
{
  "merchantId": "mi-tienda",
  "items": [{ "variantId": "gid://shopify/ProductVariant/123", "quantity": 1 }],
  "email": "cliente@example.com",
  "shippingAddress": {
    "firstName": "Ada",
    "lastName": "Lovelace",
    "address1": "Calle Ejemplo 123",
    "city": "Santiago",
    "country": "CL",
    "zip": "8320000"
  },
  "userConfirmed": true
}
```

Sólo úsala luego de que la persona haya confirmado que quiere cotizar esos
datos. La respuesta contiene total Shopify, total USDC, destinatario, tasa,
vencimiento, estado `quoted` y la red del quote: `payment.network` (la de la
tienda al cotizar, fija desde ese momento) y `payment.valueNotice`
(`"USDC de testnet, sin valor"` o `"USDC real"`).

## `pay_and_place_order`

Entrega el endpoint HTTP que debe pagar la wallet; no transmite una clave
privada a Setareh.

```json
{ "quoteId": "uuid-del-quote", "userConfirmed": true }
```

Antes de invocarla, muestra el resumen de la compra y obtén una confirmación
inequívoca. La respuesta repite la red del quote y su `valueNotice`. El endpoint
resultante devolverá un desafío `402` en esa red y sólo completará la orden
cuando el settlement sea válido. Un quote de una red que su tienda ya no acepta
(después del [kill-switch](/operaciones/red-y-kill-switch/)) responde
`quote_network_disabled` sin requisitos de pago. Revisa [Checkout para agentes](/agentes/checkout/).

## `get_order_status`

Consulta el estado con el `orderId` local/Shopify o con el `quoteId` cuando hay
revisión manual.

```json
{ "orderId": "uuid-del-quote-u-order" }
```

La respuesta entrega estado, datos mínimos de la orden Shopify y un resumen
seguro de pago. No expone el receipt crudo del facilitador.

## Servidor MCP del lado comprador

Las herramientas anteriores las sirve el backend del comercio y necesitan
sus credenciales de Shopify. Para un agente que **compra** desde otra máquina
hay un segundo servidor que habla con la API pública por HTTPS y firma los
pagos x402 con una wallet local. No necesita credenciales de Shopify y nunca
devuelve la clave secreta al agente.

Se distribuye como el paquete `setareh-agent`, con versión fija:

```sh
npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.6/setareh-agent-0.3.6.tgz init
```

La versión más reciente (`0.3.6`) se instala por ahora desde el
[Release de GitHub](https://github.com/Micoh18/setareh/releases/tag/agent-v0.3.6).
En npm sigue la `0.3.4`; la `0.3.6` se publicará ahí más adelante. Si algún
mensaje del agente sugiere `npx -y setareh-agent@…`, usa la dirección de esta
página en su lugar.

`init` genera la wallet testnet en la máquina (la clave secreta queda en
`~/.setareh/agent.env`, o en el archivo que indique `SETAREH_AGENT_ENV_FILE`,
y nunca se imprime), valida la clave de agente contra el servicio, fondea la
cuenta con Friendbot, crea la trustline a USDC, cambia XLM de prueba por USDC
en el DEX de testnet (o, si no hay ruta, muestra la dirección para el faucet
de Circle y espera) y registra el servidor en Claude Code a nivel de usuario, con la ruta
absoluta de Node y del paquete (sin depender del `PATH` al arrancar).
Es idempotente: una segunda corrida reutiliza la wallet y deja un solo
registro. `check` corre el mismo chequeo que la herramienta `check_setup`, con
código de salida distinto de cero si algo falla. Para otro cliente MCP por
`stdio`:

```toml
[mcp_servers.setareh]
command = "npx"
args = ["-y", "https://github.com/Micoh18/setareh/releases/download/agent-v0.3.6/setareh-agent-0.3.6.tgz", "mcp"]
```

En Windows nativo, `command = "cmd"` y `args = ["/c", "npx", "-y",
"https://github.com/Micoh18/setareh/releases/download/agent-v0.3.6/setareh-agent-0.3.6.tgz", "mcp"]`. El código es `backend/src/agent-mcp.ts`; quien
clona el repositorio lo tiene también declarado en `.mcp.json`, con la wallet
de `backend/agent.env`.

| Herramienta | Qué hace |
| --- | --- |
| `check_setup` | Verifica Node, `agent.env`, la API y la wallet (cuenta, XLM, trustline y saldo USDC) en la red configurada, sin firmar nada. Con `AGENT_NETWORK=stellar:pubnet` lo dice ("USDC real") y exige `AGENT_STELLAR_RPC_URL` |
| `search_catalog`, `check_availability` | Igual que las del comercio, vía `GET /v1/catalog` y `GET /v1/availability/:variantId` |
| `create_quote` | `POST /v1/quotes` con un `X-Request-Id` propio (`requestId` opcional) que vuelve en la respuesta |
| `pay_and_place_order` | Paga de verdad: pide el `402`, verifica red, activo y `AGENT_MAX_USDC`, firma y crea la orden. Firma sólo en la red de `agent.env` (testnet salvo `AGENT_NETWORK=stellar:pubnet`): un quote de otra red devuelve `refused_locally` sin firmar, con un `meaning` que explica que pubnet es USDC real. Un quote ya pagado devuelve `rejected_before_payment` con `409` sin firmar, más un campo `meaning` en español que explica el rechazo |
| `get_order_status` | `GET /v1/orders/:quoteId` |
| `verify_payment` | Consulta pública del hash en el Horizon de la red de la wallet (testnet por defecto) |

El servidor declara además `instructions` MCP: un guion del piloto que el
cliente entrega al modelo al conectar. Ahí vive la traducción de lo que dice
una persona no técnica ("¿está todo listo?", "págala otra vez") a la
herramienta correcta, la regla de reintentar con el mismo `quoteId` sin crear
otro quote, y los nombres de los siete archivos de evidencia, que se guardan
en `./evidencia` dentro de la carpeta de trabajo junto con la versión del
agente (campo `agentVersion` de `check_setup`). Por eso la guía
[Reproducir el piloto](/agentes/reproducir-el-piloto/) habla en español
corriente y no nombra herramientas.
