---
title: Configuración
description: Variables de entorno y límites de una instancia de Setareh.
---

Parte desde `backend/.env.example`; nunca publiques el archivo `.env` real.

## Shopify

| Variable | Requerida | Propósito |
| --- | --- | --- |
| `SHOPIFY_STORE_DOMAIN` | Sí | Dominio `*.myshopify.com` de la tienda del entorno (ver [Tiendas](#tiendas)). |
| `SHOPIFY_CLIENT_ID` | Sí | ID de la app de Shopify. |
| `SHOPIFY_CLIENT_SECRET` | Sí | Secreto de la app; nunca se registra ni se expone. |
| `SHOPIFY_APPS` | No | Apps de tiendas que no pueden usar la app por defecto, como JSON: `{"otra-tienda.myshopify.com": {"clientId": "…", "clientSecret": "…"}}`. Una app de distribución personalizada se instala en una sola tienda, así que cada tienda adicional puede traer la suya. |
| `SHOPIFY_API_VERSION` | No | Versión Admin API; el ejemplo define `2026-10`. |
| `SHOPIFY_CREDENTIALS_REF` | No | Etiqueta de auditoría para la fuente de credenciales. |
| `SHOPIFY_TIMEOUT_MS` | No | Plazo por llamada a la Admin API (por defecto `10000`). Las lecturas reintentan hasta dos veces ante `429`, `5xx`, timeout o `THROTTLED`; crear y completar drafts nunca se reintenta. |
| `SHOPIFY_AUTH_MODE` | No | `client_credentials` (por defecto) o `authorization_code`. Ver abajo. |
| `SETAREH_TOKEN_ENCRYPTION_KEY` | Para OAuth | 32 bytes aleatorios en base64; cifra con AES-256-GCM los tokens que Shopify entrega al instalar. |

### Modos de autenticación con Shopify

- `client_credentials` pide un token con el client ID y el secreto de la app.
  Shopify sólo lo permite cuando la app y la tienda pertenecen a la misma
  organización, por lo que sirve para la tienda propia de referencia.
- `authorization_code` usa el token que Shopify entrega cuando la tienda
  instala la app. Es el modo para tiendas de terceros: la tienda aprueba los
  permisos en Shopify y no comparte credenciales.

Las rutas de instalación se activan cuando existen `SHOPIFY_CLIENT_ID`,
`SHOPIFY_CLIENT_SECRET`, `SETAREH_TOKEN_ENCRYPTION_KEY` y `SETAREH_BASE_URL`,
aunque el modo siga en `client_credentials`. Así se puede instalar primero y
cambiar de modo después. Setareh solicita tokens offline que expiran: renueva
el token de acceso antes de su vencimiento y guarda el refresh token rotado.
Si el refresh token vence, la tienda debe volver a abrir la instalación.

En la configuración de la app en el Dev Dashboard de Shopify:

| Campo | Valor |
| --- | --- |
| App URL | `SETAREH_BASE_URL/shopify/install` |
| Allowed redirection URL | `SETAREH_BASE_URL/shopify/oauth/callback` |
| Webhook `app/uninstalled` | Lo registra Setareh por API al completar cada instalación; para la tienda propia, `npm run webhooks:ensure`. |

## Tiendas

Una instancia atiende varias tiendas. Cada una tiene un identificador
(`merchantId`), que es la parte de su dominio Shopify anterior a
`.myshopify.com`, y lleva sus propios datos: dirección Stellar que recibe sus
pagos, tope por orden, tope por día y estado.

Hay dos maneras de registrar una tienda:

- **Tienda del entorno.** La que nombra `SHOPIFY_STORE_DOMAIN`. Su dirección y
  sus topes salen de `STELLAR_MERCHANT_ADDRESS`, `SETAREH_MAX_QUOTE_USDC` y
  `SETAREH_MAX_DAY_USDC`.
- **Tiendas que instalan por OAuth.** Al aprobar la app en Shopify, la persona
  dueña llega a una página de configuración donde escribe su dirección Stellar
  y sus topes (ver [Conectar un comercio](/comercios/shopify/)). Nadie del
  equipo de Setareh los escribe, y el entorno no los sobrescribe después.

`npm run merchant -- list` muestra las tiendas registradas, su red y el estado
del cerrojo de pubnet; `limits`, `disable` y `enable` cambian topes o pausan una
tienda; `rename` cambia el nombre que ven los agentes, y `network` la mueve de
red (ver [Red por tienda y kill-switch](/operaciones/red-y-kill-switch/)). La
dirección de cobro no se puede cambiar desde ese comando, y la red no se puede
cambiar desde la página de configuración de la tienda. En la tienda del entorno,
un nombre puesto con `rename` prevalece sobre `SETAREH_MERCHANT_NAME` desde ese
momento.

Cada tienda tiene su red. Toda tienda empieza en `stellar:testnet`.

## Agentes

| Variable | Requerida | Propósito |
| --- | --- | --- |
| `SETAREH_AGENT_AUTH` | No | `required` (por defecto): toda ruta `/v1` exige una clave de agente. `off` sirve la API sin claves y es sólo para desarrollo local. |
| `SETAREH_AUTH_FAILURES_PER_HOUR` | No | Intentos sin clave válida que se toleran por dirección y hora antes de responder `429`; por defecto `30`. |

Una clave de agente identifica a un agente comprador y lo liga a una tienda.
La emite quien opera Setareh:

```powershell
npm.cmd run agent-key -- create --merchant <merchantId> --label "<quién la tiene>" [--days <1-366>]
npm.cmd run agent-key -- list
npm.cmd run agent-key -- rotate <id o prefijo> [--days <1-366>] [--grace-hours <0-168>]
npm.cmd run agent-key -- revoke <id o prefijo>
```

La clave se muestra una sola vez y se guarda como hash SHA-256: una copia de
la base de datos no permite usarla. Vence a los 90 días salvo que se indique
otro plazo con `--days`; una clave vencida responde `401`, igual que una
revocada, y `list` muestra `expiresAt` y `expired`. Las claves emitidas antes
del 10 de diciembre de 2026 no tenían vencimiento: lo reciben la primera vez
que el servicio arranca con esta versión, 90 días desde su creación y nunca
menos de 14 días desde ese arranque. No tiene relación con la wallet: abre la
API, no firma pagos.

`rotate` reemplaza una clave vigente: emite otra para la misma tienda y con la
misma etiqueta, y la muestra una sola vez. La anterior sigue sirviendo 24 horas
(`--grace-hours`, de 0 a 168) para que dé tiempo a entregar la nueva; con
`--grace-hours 0` se revoca en el acto, que es lo que corresponde si la clave
se filtró. La rotación nunca le alarga la vida a la clave anterior. Una clave
revocada o vencida no se rota: se crea otra con `create`.

## Setareh y quotes

| Variable | Requerida | Propósito |
| --- | --- | --- |
| `SETAREH_DATABASE_PATH` | No | Ruta SQLite local; por defecto `setareh.db`. |
| `SETAREH_BASE_URL` | Recomendada | URL absoluta que recibe la wallet para pagar el endpoint x402. |
| `SETAREH_HTTP_HOST` | No | Usa `127.0.0.1` localmente; no expongas `0.0.0.0` sin proxy HTTPS. |
| `SETAREH_MERCHANT_NAME` | No | Nombre visible de la tienda del entorno. |
| `SETAREH_USDC_PER_CLP` | Sí | USDC por peso chileno. Con tasa fija es la tasa de todo quote; con tasa en vivo es la referencia contra la que se compara lo que responde la fuente. |
| `SETAREH_FX_SOURCE` | No | Etiqueta de auditoría de la tasa fija. |
| `SETAREH_FX_MODE` | No | `fixed` (por defecto): la tasa es `SETAREH_USDC_PER_CLP`; sólo sirve para `stellar:testnet`. `live`: la tasa se lee de una fuente de mercado, con su hora. |
| `SETAREH_FX_SOURCES` | No | Fuentes de la tasa en vivo, en orden: `buda` (mejor oferta de compra del libro USDC-CLP de Buda.com) y `coingecko` (índice, respaldo). Por defecto `buda,coingecko`. |
| `SETAREH_FX_MAX_AGE_MINUTES` | No | Antigüedad máxima de la tasa para cotizar; por defecto y como máximo `15`. Se puede bajar, no subir. |
| `SETAREH_FX_REFRESH_SECONDS` | No | Cada cuánto se vuelve a leer la fuente; por defecto `60`. |
| `SETAREH_FX_MAX_DEVIATION` | No | Una tasa en vivo más lejos que esta fracción de `SETAREH_USDC_PER_CLP` se descarta como error de la fuente; por defecto `0.25` (25 %), medido igual hacia arriba y hacia abajo. |
| `SETAREH_FLAT_SHIPPING_CLP` | No | Costo fijo de despacho incorporado al draft. |
| `SETAREH_SHIPPING_TITLE` | No | Nombre del despacho en Shopify. |
| `SETAREH_MAX_QUOTE_USDC` | No | Tope por orden de la tienda del entorno; por defecto `30`. |
| `SETAREH_MAX_DAY_USDC` | No | Tope por día (UTC) de la tienda del entorno; por defecto, cinco veces el tope por orden. |
| `QUOTE_TTL_MINUTES` | No | Vida del quote; por defecto `10` minutos. |
| `SETAREH_QUOTES_PER_CLIENT_PER_HOUR` | No | Máximo de `POST /v1/quotes` por clave de agente y hora; por defecto `10`. |
| `SETAREH_QUOTES_PER_HOUR` | No | Máximo de `POST /v1/quotes` por tienda y hora; por defecto `60`. Cada quote crea un draft real en Shopify. |

Los límites se guardan en la base de datos: un reinicio del servicio no los
pone en cero.

El tope por día cuenta, desde las 00:00 UTC, lo ya pagado o en curso más los
quotes vigentes sin pagar. Un quote que lo superaría se rechaza con `402`
antes de crear nada en Shopify.

La tasa, su fuente, la hora en que se observó y el total USDC se congelan
dentro de cada quote. Si cambian artículos, cantidad, dirección, despacho o
presupuesto, descarta el quote y crea otro.

Con `SETAREH_FX_MODE=live`, cada quote se cotiza con la última tasa leída. En
cada lectura se consultan todas las fuentes: cotiza la primera de la lista que
responda bien, y si dos responden y difieren en más de 3 %, no cotiza ninguna.
Si ninguna sirve, vale la última tasa buena mientras tenga menos de 15 minutos,
y después no se cotiza: `POST /v1/quotes` responde `503` `fx_rate_unavailable`
sin crear nada en Shopify. La tasa de Buda es la mejor oferta de compra, es
decir, los pesos que la tienda recibiría por cada USDC si los vendiera en ese
momento; exige que el libro tenga compra y venta a no más de 3 % una de otra, y
nunca usa el precio de la última transacción. Las fuentes se leen como mucho
una vez por intervalo de refresco, y cada 10 segundos mientras ninguna sirva. Una
tienda en `stellar:pubnet` nunca se cotiza con la tasa fija, y `merchant
network … pubnet` se rechaza si el modo no es `live`. `GET /health` muestra en
`exchangeRate` el modo, la fuente y la antigüedad de la última tasa, y
`doctor -- --verify` falla si el modo es `live` y ninguna fuente responde.

## Stellar y x402

| Variable | Requerida | Propósito |
| --- | --- | --- |
| `STELLAR_NETWORK` | No | Debe ser `stellar:testnet` (o faltar). Es la red con que empieza toda tienda; pubnet nunca se activa para todo el proceso, sino por tienda. |
| `STELLAR_PAYMENT_ASSET` | Sí | Debe ser `USDC`. |
| `STELLAR_MERCHANT_ADDRESS` | Sí | Dirección pública Stellar receptora de la tienda del entorno; Setareh valida su formato. |
| `X402_FACILITATOR_URL` | No | Facilitador de testnet; por defecto `https://x402.org/facilitator`. |
| `STELLAR_RPC_URL` | No | RPC Soroban de testnet que verifica y concilia los pagos de testnet; por defecto el RPC público de testnet. |
| `STELLAR_HORIZON_URL` | No | Horizon de testnet, segundo lector de cada pago y verificación de cuentas de cobro; por defecto el público de testnet. |
| `PORT` | No | Puerto de la superficie HTTP, normalmente `4020`. |
| `SETAREH_TRANSPORT` | No | `stdio` para MCP local, `http` para un contenedor desplegado o `both` para desarrollo. Sin valor, infiere `stdio` sin `PORT` y `both` con `PORT`. |

### `stellar:pubnet` (apagado por defecto)

Ninguna tienda puede estar en pubnet sin estas variables. Ver
[Red por tienda y kill-switch](/operaciones/red-y-kill-switch/).

| Variable | Requerida para pubnet | Propósito |
| --- | --- | --- |
| `SETAREH_PUBNET` | Sí | Cerrojo de despliegue. Sólo el valor `allowed` lo abre; sin ella (o con otro valor) ninguna tienda cotiza ni cobra en pubnet. Quitarla y reiniciar es el kill-switch global. |
| `STELLAR_PUBNET_RPC_URL` | Sí | RPC Soroban de la red principal. Sin valor por defecto: SDF no opera uno público. Déjalo configurado aunque cierres el cerrojo, para verificar pagos que estaban en vuelo. |
| `STELLAR_PUBNET_HORIZON_URL` | No | Horizon de la red principal; por defecto `https://horizon.stellar.org`. |
| `X402_PUBNET_FACILITATOR_URL` | Sí | Facilitador que anuncie `exact` en `stellar:pubnet`. Sin valor por defecto: el de `x402.org` sólo anuncia testnet. |
| `X402_PUBNET_FACILITATOR_API_KEY` | Si el facilitador la exige | Se envía como `Authorization: Bearer` en `verify`, `settle` y `supported`. Es un secreto: va en el gestor del proveedor. |
| `SETAREH_OPERATOR` | No | Nombre que queda en el log de quien cambió la red de una tienda; por defecto, el usuario del sistema. |
| `SETAREH_PANEL_IDLE_MINUTES` | No | Minutos sin uso tras los que termina una sesión del [panel](/comercios/panel/). Por defecto `720`. |
| `SETAREH_PANEL_SESSION_HOURS` | No | Duración máxima de una sesión del panel, se use o no. Por defecto `168`. |
| `SETAREH_PANEL_STALE_CATALOG_DAYS` | No | Días sin actualizar el catálogo tras los que el panel muestra un aviso. Por defecto `14`. |
| `SETAREH_PANEL_LOGIN_ATTEMPTS_PER_HOUR` | No | Aperturas de enlaces de entrada al panel permitidas por dirección IP y hora. Por defecto `20`. |

En pubnet se aplica el menor entre el tope de la tienda y el tope duro de
**5 USDC por orden y 20 USDC por día**, fijado en el código.

## Contenedor HTTP

El repositorio incluye `backend/Dockerfile` para ejecutar la API HTTP sin
exponer el transporte MCP por stdio. Construye y arranca una instancia local
así:

```powershell
docker build -t setareh-backend ./backend
docker volume create setareh-data
docker run --rm --name setareh-api -p 4020:4020 `
  --env-file backend/.env `
  -e SETAREH_TRANSPORT=http `
  -e SETAREH_HTTP_HOST=0.0.0.0 `
  -e SETAREH_DATABASE_PATH=/data/setareh.db `
  -v setareh-data:/data setareh-backend
```

El volumen conserva los quotes y estados de conciliación. En un despliegue,
termina HTTPS antes del contenedor, configura `SETAREH_BASE_URL` con la URL
HTTPS pública y conserva `.env` y el volumen fuera de Git. No expongas el
puerto directamente a Internet ni pongas claves privadas de wallets en el
servidor.

## Wallet del agente

`backend/agent.env` es local al runtime que firma pagos:

| Variable | Propósito |
| --- | --- |
| `SETAREH_API_URL` | Base URL HTTP que llamará el cliente de demo. |
| `SETAREH_AGENT_KEY` | Clave de agente que entrega el equipo de Setareh; identifica al agente ante la API y define en qué tienda compra. No es la clave de la wallet. |
| `AGENT_STELLAR_PRIVATE_KEY` | Clave privada de la wallet; jamás llega a Setareh. |
| `AGENT_MAX_USDC` | Límite local que la wallet permite gastar. |
| `AGENT_NETWORK` | Única red en que la wallet firma. Sin valor: `stellar:testnet`. Sólo `stellar:pubnet` explícito la deja pagar con USDC real; sin eso rechaza un quote de pubnet antes de firmar. |
| `AGENT_STELLAR_RPC_URL` | RPC de la red principal; obligatorio para firmar en pubnet. |
| `AGENT_HORIZON_URL` | Horizon para `check_setup` y `verify_payment`; por defecto el público de la red de `AGENT_NETWORK`. |

El cliente de referencia rechaza una red, activo o importe que no cumpla estas
restricciones antes de firmar. Mantén `AGENT_MAX_USDC` igual o por debajo del
tope por orden de la tienda. Son dos topes distintos: el de la tienda limita
cuánto puede recibir; `AGENT_MAX_USDC` limita cuánto gasta este agente.
