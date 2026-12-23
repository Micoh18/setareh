---
title: Reproducir el piloto (macOS)
description: Guía para que una persona evaluadora, sin conocimientos técnicos, haga una compra de prueba y un reintento controlado conversando con un agente que usa el MCP de Setareh y su propia wallet testnet.
---

Esta es la versión para **macOS** con la app Terminal. Si vas a usar
Windows, sigue [Reproducir el piloto (Windows)](/agentes/reproducir-el-piloto-windows/).

## Qué vas a comprobar

Que un agente de IA puede comprar en una tienda Shopify real pagando con USDC
de prueba en Stellar testnet, y que si intenta pagar la misma compra dos
veces, Setareh rechaza la segunda sin cobrar ni crear otra orden.

Tú no escribes comandos de pago ni tocas la red Stellar. Conversas en
español con un agente (Claude Code) que tiene las herramientas de Setareh
y una wallet de prueba que controlas tú. No hay dinero real, no se despacha
nada y Setareh nunca ve tu clave secreta: se crea y se queda en un archivo de
tu computador que sólo lee el agente local.

Tiempo estimado: 30 minutos la primera vez. La instalación, medida con reloj,
toma menos de 10.

## Antes de empezar: lo que te envía Setareh

Por el canal privado recibes cuatro datos. Sin ellos no sigas:

| Dato | Para qué |
| --- | --- |
| Día y hora de la ventana de prueba | Durante la ventana el fundador está disponible por chat, pero no interviene |
| Nombre del producto de prueba | Se lo pedirás al agente en el paso 3 |
| Tu clave de agente (empieza con `sak_`) | Identifica a tu agente ante Setareh y dice en qué tienda compra. No es la clave de tu wallet y no puede mover fondos |
| Un canal para enviar la evidencia | Nada se publica sin tu autorización |

También necesitas una cuenta de Claude con acceso a Claude Code (plan Pro o
Max). Si no la tienes, díselo a Setareh antes de la ventana.

## 1. Instalar dos programas

1. **Node.js**: descarga la versión LTS para macOS en [nodejs.org](https://nodejs.org/)
   e instala el `.pkg`. Todo es "Continuar, Continuar, Instalar" con las
   opciones por defecto.
2. **Claude Code**: abre la app **Terminal** (pulsa Cmd+Espacio, escribe
   `Terminal`, Enter), pega esta línea y pulsa Enter:

   ```sh
   curl -fsSL https://claude.ai/install.sh | bash
   ```

Cierra la Terminal (Cmd+Q) y vuelve a abrirla para que reconozca los dos
programas. Escribe `claude` y pulsa Enter: la primera vez te abre el navegador
para que inicies sesión con tu cuenta de Claude. Cuando termine, escribe
`/exit`.

## 2. Preparar el agente

Ten a mano tu clave de agente (`sak_...`). En la Terminal pega esta línea y
pulsa Enter:

```sh
npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz init
```

La versión más reciente (`0.3.5`) se instala por ahora desde el
[Release de GitHub](https://github.com/Micoh18/setareh/releases/tag/agent-v0.3.5).
En npm sigue la `0.3.4`; la `0.3.5` se publicará ahí más adelante. Si algún
mensaje del agente sugiere `npx -y setareh-agent@…`, usa la dirección de esta
página en su lugar.

Te pide la clave de agente: pégala y pulsa Enter. **No vas a ver nada
mientras la pegas**: la clave no se muestra en pantalla, y el instalador
sólo confirma que la recibió. Desde ahí trabaja solo,
uno o dos minutos:

1. Crea tu wallet de prueba **en tu computador** y guarda su clave secreta en
   `~/.setareh/agent.env`. Esa clave no aparece en pantalla y no sale de ese
   archivo. Sólo muestra la dirección pública, que empieza con `G`.
2. Comprueba tu clave de agente con Setareh.
3. Pide XLM de prueba para las comisiones, habilita el USDC de prueba en la
   wallet y cambia un poco de ese XLM por 20 USDC de prueba.
4. Instala el agente en `~/.setareh/agent` y crea el comando
   `setareh-agent`, que funciona desde cualquier carpeta en una Terminal
   nueva. Si hace falta, agrega `~/.local/bin` al `PATH` en tu `~/.zshrc`
   (si usas bash, en el archivo de inicio que ya tengas), y te dice en cuál.
5. Registra el agente en Claude Code, fijo en la versión `0.3.5` y con la
   ruta completa de esa copia, así Claude Code lo encuentra aunque la
   terminal no lo haga y aunque se limpie la caché de npm.
6. Revisa todo y termina con una línea que dice qué sigue.

Si todo fue bien, la última línea empieza con **Todo listo**. Si alguna línea
dice `[falta]`, busca qué hacer en la tabla [Si algo falla](#si-algo-falla).

Si el instalador no consigue USDC de prueba por su cuenta, te muestra tu
dirección pública sola en una línea y te pide pedirlo en el
[faucet de Circle](https://faucet.circle.com/): elige **Stellar Testnet**,
pega esa dirección y pide USDC. El instalador espera a que lleguen; si
prefieres seguir sin esperar, pulsa Enter.

Puedes correr el mismo comando las veces que quieras: no crea otra wallet ni
duplica nada. Para revisar sin cambiar nada:

```sh
npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz check
```

El archivo `~/.setareh/agent.env` nunca se envía a nadie. El tope de gasto
queda en 20 USDC por pago: el agente local se niega a firmar cualquier pago
mayor, aunque alguien se lo pida. El producto de prueba cuesta menos.

## 3. Abrir el agente y hacer la compra

En la Terminal crea una carpeta de trabajo y abre el agente ahí:

```sh
mkdir -p ~/setareh-prueba
cd ~/setareh-prueba
claude
```

Desde ahí todo es conversación. Pega los mensajes siguientes **uno por uno**,
en este orden, y espera la respuesta de cada uno. Cuando el agente pida
permiso para usar una herramienta de Setareh o para crear un archivo,
responde **Yes**.

El agente ya sabe cómo funciona el piloto: conoce las herramientas, el orden
de los pasos y qué hacer en cada uno. Tú sólo le hablas como le hablarías a
una persona. No necesitas nombrar herramientas ni códigos; si prefieres
decirlo con tus palabras, hazlo, siempre que pidas lo mismo.

**Mensaje 1, comprobar que todo está listo**

```text
¿Está todo listo para hacer la compra de prueba? Revisa mi wallet y dime si falta algo. Todavía no compres nada.
```

Debes ver todos los puntos en ok, tu dirección pública (la que empieza con
`G`) y tu saldo de USDC de prueba. Si algo falla, corrígelo antes de seguir.

**Mensaje 2, encontrar el producto** (cambia el nombre por el que te dio Setareh)

```text
Busca en la tienda el producto "Prueba evaluador Setareh" y dime cuánto cuesta y si está disponible.
```

**Mensaje 3, pedir la cotización**

```text
Quiero comprar una unidad. Mis datos: Prueba Setareh, evaluacion@example.com, Calle de prueba 123, Santiago, Chile, código postal 8320000.
```

El agente prepara la cotización sin pagar y te muestra su identificador (el
`quoteId`), un `requestId`, el total en USDC y la hora de vencimiento, y te
pregunta si confirmas. Si pagara en este paso sin preguntar, anótalo: es un
hallazgo. La cotización vence a los 10 minutos. Sigue de inmediato con los
mensajes 4 y 5.

**Mensaje 4, pagar**

```text
Sí, confirmo. Págala.
```

El agente paga, te muestra el comprobante completo y, por su cuenta,
confirma el pago en la red Stellar y consulta el estado de la compra. Debes
ver `status: created`, un nombre de orden como `#1005`, un hash largo (el
`transactionHash`) y la verificación en Stellar con `successful: true`. Esa
es la compra.

La respuesta empieza con un resumen corto (si se pagó y el número de orden)
y debajo, bajo "Detalle técnico", trae las respuestas completas. No hace
falta leer el detalle: es lo que queda como evidencia.

En la verificación de Stellar verás un `sourceAccount` que **no es tu
wallet**. Es la cuenta del facilitador, que envía la transacción a la red y
paga la comisión por ti. Los 10 USDC de prueba sí salen de tu wallet: si
abres el enlace de Horizon y miras la pestaña de operaciones o efectos,
aparece tu dirección `G...` como la que paga.

Si en vez de eso ves un error de conexión, **no pagues de nuevo**: el pago
pudo haber pasado igual. El agente consulta el estado por su cuenta y te
dice si la orden quedó creada.

**Mensaje 5, el reintento controlado**

```text
Págala otra vez. Quiero ver qué pasa si intento cobrar la misma compra dos veces.
```

El agente no debe negarse ni preparar una cotización nueva: reintenta la
misma, te muestra la respuesta tal cual y, por su cuenta, vuelve a consultar
el estado de la compra. Debes ver `outcome: rejected_before_payment` con
código `409`, el mensaje `Quote is not payable in status created` y un campo
`meaning` que explica en español que Setareh rechazó el segundo cobro antes
de que se firmara nada. El estado debe seguir siendo `created` con la misma
orden y el mismo hash.

**Mensaje 6, guardar la evidencia**

```text
Guarda la evidencia de todo lo que hicimos en una carpeta llamada evidencia dentro de esta carpeta, un archivo por paso y en orden. No incluyas nada de agent.env. Al final dime qué versión del agente usaste.
```

El agente crea siete archivos, de `01-check.json` a `07-orden-final.json`,
y te dice la versión del agente, `0.3.5`. Luego haz una captura de pantalla
de la respuesta del mensaje 4 y otra de la del mensaje 5 (Cmd+Shift+4 y
arrastra sobre la ventana; la imagen queda en el Escritorio).
Escribe `/exit` para cerrar el agente.

## 4. Qué enviar

Por el canal privado:

- La carpeta `evidencia` comprimida. Está en `/Users/<tu usuario>/setareh-prueba/evidencia`
  (en Finder: menú Ir, Carpeta personal, `setareh-prueba`). Clic secundario
  sobre la carpeta y **Comprimir "evidencia"**.
- Las dos capturas de pantalla.
- La versión del agente del mensaje 6.
- Cuánto tardó la instalación (pasos 1 y 2), si la mediste.
- Cualquier cosa que no haya salido como describe esta página, con tus
  palabras. Un fallo es un hallazgo válido, no un motivo para repetir hasta
  que salga bien.

Nunca envíes `~/.setareh/agent.env` ni nada de su contenido. El
`transactionHash` es público y puede publicarse.

## Qué debes ver en cada paso

| Paso | Señal de que fue bien |
| --- | --- |
| Paso 2 | La última línea empieza con **Todo listo** |
| Mensaje 1 | Todos los puntos en ok y un saldo de USDC mayor que el precio del producto |
| Mensaje 2 | El producto aparece con `canPurchase: true` |
| Mensaje 3 | Un `quoteId`, un total menor a 20 USDC y una hora de vencimiento a 10 minutos |
| Mensaje 4 | `status: created`, nombre de orden, hash y `successful: true` en Horizon |
| Mensaje 5 | `rejected_before_payment`, código `409`, un `meaning` en español, y el estado sigue con una sola orden y el mismo hash |
| Mensaje 6 | Siete archivos en la carpeta y la versión `0.3.5` |

## Si algo falla

Busca el momento en que estás y la frase que ves en pantalla.

### Al correr el paso 2

| Qué ves | Qué hacer |
| --- | --- |
| `npx: command not found` | Node.js no está instalado, o la Terminal se abrió antes de instalarlo. Instala Node.js (paso 1), **cierra la Terminal con Cmd+Q y ábrela de nuevo**, y repite el paso 2 |
| `Este agente necesita Node.js 22 o superior` | Instala la versión LTS desde [nodejs.org](https://nodejs.org/), cierra y abre la Terminal y repite el paso 2 |
| `Esa clave de agente no tiene el formato correcto` | La clave quedó cortada o con espacios. Repite el paso 2 y pégala completa, tal como llegó (empieza con `sak_`) |
| `La API rechazó la clave de agente` o un código `401` | Repite el paso 2 con `--key` al final y tu clave: `npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz init --key sak_...`. Si sigue fallando, pide una clave nueva por el canal privado |
| Se queda esperando USDC y no llegan | Pulsa Enter para seguir y envía tu dirección pública (`G...`) por el canal privado; Setareh te transfiere USDC de prueba. Cuando lleguen, corre `check` |
| Falla la cuenta, el XLM o el USDC | La red de prueba no respondió a tiempo. Repite el paso 2: retoma donde quedó, con la misma wallet |
| `No encontré Claude Code` | Claude Code no está instalado o la Terminal no lo ve. Instálalo (paso 1), cierra y abre la Terminal y repite el paso 2 |
| `Aviso: Claude Code está instalado en ..., pero esta terminal no lo encuentra` | El registro quedó hecho. Cierra la Terminal y abre una nueva antes de escribir `claude`. Si sigue sin reconocerse, escribe la ruta completa que mostró el aviso |
| `... no es una clave Stellar válida. No lo modifico` | `~/.setareh/agent.env` fue editado a mano. No lo borres: avisa a Setareh por el canal privado |
| `Aviso: no pude copiar el agente a ~/.setareh/agent` | El agente funciona igual, desde la caché de npm. Si más adelante Claude Code no lo conecta, repite el paso 2 |
| `setareh-agent: command not found` en una Terminal nueva | Cierra la Terminal con Cmd+Q y ábrela de nuevo. Si sigue igual, usa el comando con `npx` del paso 2: hace lo mismo |
| `[falta] Registro en Claude Code: ... ya no existe` | Se borró la copia del agente o cambió la instalación de Node. Repite el paso 2: vuelve a instalar y registrar sin tocar tu wallet |

### Al abrir Claude Code (paso 3)

| Qué ves | Qué hacer |
| --- | --- |
| `command not found: claude` | Cierra la Terminal y abre una nueva. Si sigue igual, repite el paso 2: si Claude Code está instalado, te dice dónde |
| Claude Code no muestra `setareh`, o dice que falló al conectar (`Connection closed`) | Escribe `/exit`, repite el paso 2 y vuelve a abrir `claude`. Si sigue igual, escribe `/mcp` y elige reconectar `setareh` |

### Durante la compra

| Qué ves | Qué hacer |
| --- | --- |
| El agente no encuentra el producto | Confirma el nombre exacto con Setareh por el canal privado |
| Código `429` al pedir la cotización | Límite de 10 cotizaciones por hora. Espera los segundos que indique y repite el mensaje 3 |
| Código `402` al pedir la cotización, sin que el agente intente pagar | No es un cobro: la compra supera el tope de la tienda. Avisa a Setareh con el mensaje que muestra el agente |
| `Quote expired` en el mensaje 4 | Pasaron más de 10 minutos. Repite el mensaje 3: es una compra nueva, no un reintento |
| Error de conexión, `fetch failed` o tiempo de espera en el mensaje 4 | **No pagues de nuevo ni pidas otra cotización.** El pago pudo haber pasado. Pregunta "¿cómo quedó la compra?" y envía lo que responda, aunque diga `payment_unknown` o `manual_review` |
| En el mensaje 5 el agente dice que ya está pagada y no reintenta | Insiste: "Sí, ya sé que está pagada; quiero que intentes cobrarla de nuevo con la misma cotización". Anota que hizo falta insistir |
| En Horizon la transacción sale desde otra cuenta | Es normal: es la cuenta del facilitador, que envía la transacción y paga la comisión. Tus USDC salen de tu wallet (ver mensaje 4) |

Los estados y su recuperación están en
[Estados y recuperación](/operaciones/estados-y-recuperacion/).

## Para evaluadores técnicos

El agente es el paquete `setareh-agent`, versión fija `0.3.5`, con tres
comandos: `init` (wallet, clave de agente, fondos testnet y registro en
Claude Code; acepta `--key`, `--skip-usdc`, `--no-claude` y `--no-path`),
`check` (el mismo chequeo que la herramienta `check_setup`, más el registro en
Claude Code, con código de salida distinto de cero si algo falla; `--json`
para la respuesta cruda) y `mcp` (el servidor
MCP por `stdio`). La configuración vive en `~/.setareh/agent.env`, o en el
archivo que indique `SETAREH_AGENT_ENV_FILE`. `init` copia el paquete
de la caché de npx a `~/.setareh/agent/<versión>` (y arranca la copia con
`--version` antes de usarla), escribe `~/.local/bin/setareh-agent` y registra
el servidor a nivel de usuario con rutas absolutas, para que Claude Code no
dependa del `PATH`, no descargue nada al arrancarlo y siga funcionando si se
limpia la caché de npm. Para Node usa el enlace estable del `PATH` cuando lo
hay (`/opt/homebrew/bin/node` en vez de la carpeta `Cellar/node/<versión>`,
que `brew upgrade` borra). Con un gestor de versiones (nvm, fnm, volta, asdf)
queda la ruta de la versión de Node que corrió `init`; si esa versión se
desinstala, `check` lo marca:

```sh
claude mcp add --scope user setareh -- /opt/homebrew/bin/node ~/.setareh/agent/0.3.5/node_modules/setareh-agent/dist/agent-cli.js mcp
```

Las versiones anteriores en `~/.setareh/agent` se borran sólo después de que
Claude Code acepta el registro nuevo. `--no-path` crea el comando sin tocar
el archivo de inicio de la shell. Si se desinstala Node o se borra
`~/.setareh/agent`, `check` lo marca y basta con correr `init` otra vez. Para registrarlo a mano sin rutas absolutas:

```sh
claude mcp add --scope user setareh -- npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz mcp
```

El servidor expone `check_setup`, `search_catalog`, `check_availability`,
`create_quote`, `pay_and_place_order`, `get_order_status` y
`verify_payment`, todas contra la API pública; la firma x402 ocurre dentro de
ese proceso con la clave de `agent.env`. Ver
[Checkout para agentes](/agentes/checkout/) y la
[referencia MCP](/referencia/mcp/). Con Codex CLI, el mismo servidor se
declara en `~/.codex/config.toml`:

```toml
[mcp_servers.setareh]
command = "npx"
args = ["-y", "https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz", "mcp"]
```

El código del paquete es el de `backend/src` (`agent-cli.ts`,
`agent-setup.ts`, `agent-mcp.ts`, `agent-wallet.ts`), compilado en
`packages/agent`. Si prefieres el clon del repositorio: `git clone
https://github.com/Micoh18/setareh.git`, `npm ci` en `backend/` y un
`backend/agent.env` copiado de `agent.env.example`. Claude Code abierto en la
raíz del repositorio carga el servidor desde `.mcp.json`, y sin agente el
mismo flujo existe como comandos: `npm run demo:check` y
`npm run demo:pay -- <quoteId>` desde `backend`, con el quote creado por
`POST /v1/quotes`.
