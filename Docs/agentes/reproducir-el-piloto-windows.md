---
title: Reproducir el piloto (Windows)
description: Guía para que una persona evaluadora, sin conocimientos técnicos, haga una compra de prueba y un reintento controlado conversando con un agente que usa el MCP de Setareh y su propia wallet testnet.
---

Esta es la versión para **Windows 10 u 11** con PowerShell. Si vas a usar un
Mac, sigue [Reproducir el piloto (macOS)](/agentes/reproducir-el-piloto/).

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

## 1. Instalar tres programas

Todo es "Siguiente, Siguiente, Finalizar" con las opciones por defecto.

1. **Node.js**: descarga la versión LTS en [nodejs.org](https://nodejs.org/)
   e instálala.
2. **Git**: descarga e instala desde [git-scm.com](https://git-scm.com/download/win).
   Claude Code lo usa en Windows; no vas a descargar nada con él.
3. **Claude Code**: abre PowerShell (tecla Windows, escribe `PowerShell`,
   Enter), pega esta línea y pulsa Enter:

   ```powershell
   irm https://claude.ai/install.ps1 | iex
   ```

Cierra PowerShell y vuelve a abrirlo para que reconozca los tres programas. Escribe `claude` y pulsa Enter: la primera vez te abre el navegador
para que inicies sesión con tu cuenta de Claude. Cuando termine, escribe
`/exit`.

## 2. Preparar el agente

Ten a mano tu clave de agente (`sak_...`). En PowerShell pega esta línea y
pulsa Enter (es `npx.cmd`, no `npx`):

```powershell
npx.cmd -y setareh-agent@0.3.4 init
```

Te pide la clave de agente: pégala y pulsa Enter. **No vas a ver nada
mientras la pegas**: la clave no se muestra en pantalla, y el instalador
sólo confirma que la recibió. Desde ahí trabaja solo,
uno o dos minutos:

1. Crea tu wallet de prueba **en tu computador** y guarda su clave secreta en
   `C:\Users\<tu usuario>\.setareh\agent.env`. Esa clave no aparece en pantalla y no sale de ese
   archivo. Sólo muestra la dirección pública, que empieza con `G`.
2. Comprueba tu clave de agente con Setareh.
3. Pide XLM de prueba para las comisiones, habilita el USDC de prueba en la
   wallet y cambia un poco de ese XLM por 20 USDC de prueba.
4. Registra el agente en Claude Code, fijo en la versión `0.3.4` y con la
   ruta completa del agente, así Claude Code lo encuentra aunque la terminal
   no lo haga.
5. Revisa todo y termina con una línea que dice qué sigue.

Si todo fue bien, la última línea empieza con **Todo listo**. Si alguna línea
dice `[falta]`, busca qué hacer en la tabla [Si algo falla](#si-algo-falla).

Si el instalador no consigue USDC de prueba por su cuenta, te muestra tu
dirección pública sola en una línea y te pide pedirlo en el
[faucet de Circle](https://faucet.circle.com/): elige **Stellar Testnet**,
pega esa dirección y pide USDC. El instalador espera a que lleguen; si
prefieres seguir sin esperar, pulsa Enter.

Puedes correr el mismo comando las veces que quieras: no crea otra wallet ni
duplica nada. Para revisar sin cambiar nada:

```powershell
npx.cmd -y setareh-agent@0.3.4 check
```

El archivo `.setareh\agent.env` nunca se envía a nadie. El tope de gasto
queda en 20 USDC por pago: el agente local se niega a firmar cualquier pago
mayor, aunque alguien se lo pida. El producto de prueba cuesta menos.

## 3. Abrir el agente y hacer la compra

En PowerShell crea una carpeta de trabajo y abre el agente ahí:

```powershell
mkdir -Force ~\setareh-prueba
cd ~\setareh-prueba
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
y te dice la versión del agente, `0.3.4`. Luego haz una captura de pantalla
de la respuesta del mensaje 4 y otra de la del mensaje 5 (tecla
Windows+Shift+S).
Escribe `/exit` para cerrar el agente.

## 4. Qué enviar

Por el canal privado:

- La carpeta `evidencia` comprimida. Está en `C:\Users\<tu usuario>\setareh-prueba\evidencia`.
  Clic derecho sobre la carpeta, **Enviar a**, **Carpeta comprimida**.
- Las dos capturas de pantalla.
- La versión del agente del mensaje 6.
- Cuánto tardó la instalación (pasos 1 y 2), si la mediste.
- Cualquier cosa que no haya salido como describe esta página, con tus
  palabras. Un fallo es un hallazgo válido, no un motivo para repetir hasta
  que salga bien.

Nunca envíes `.setareh\agent.env` ni nada de su contenido. El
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
| Mensaje 6 | Siete archivos en la carpeta y la versión `0.3.4` |

## Si algo falla

Busca el momento en que estás y la frase que ves en pantalla.

### Al correr el paso 2

| Qué ves | Qué hacer |
| --- | --- |
| `El término 'npx.cmd' no se reconoce` | Node.js no está instalado, o PowerShell se abrió antes de instalarlo. Instala Node.js (paso 1), **cierra PowerShell y ábrelo de nuevo**, y repite el paso 2 |
| `la ejecución de scripts está deshabilitada en este sistema` | Escribiste `npx` en vez de `npx.cmd`. Repite el comando tal como aparece en el paso 2 |
| `Este agente necesita Node.js 22 o superior` | Instala la versión LTS desde [nodejs.org](https://nodejs.org/), cierra y abre PowerShell y repite el paso 2 |
| `Esa clave de agente no tiene el formato correcto` | La clave quedó cortada o con espacios. Repite el paso 2 y pégala completa, tal como llegó (empieza con `sak_`) |
| `La API rechazó la clave de agente` o un código `401` | Repite el paso 2 con `--key` al final y tu clave: `npx.cmd -y setareh-agent@0.3.4 init --key sak_...`. Si sigue fallando, pide una clave nueva por el canal privado |
| Se queda esperando USDC y no llegan | Pulsa Enter para seguir y envía tu dirección pública (`G...`) por el canal privado; Setareh te transfiere USDC de prueba. Cuando lleguen, corre `check` |
| Falla la cuenta, el XLM o el USDC | La red de prueba no respondió a tiempo. Repite el paso 2: retoma donde quedó, con la misma wallet |
| `No encontré Claude Code` | Claude Code no está instalado o PowerShell no lo ve. Instálalo (paso 1), cierra y abre PowerShell y repite el paso 2 |
| `Aviso: Claude Code está instalado en ..., pero esta terminal no lo encuentra` | El registro quedó hecho. Cierra PowerShell y abre uno nuevo antes de escribir `claude`. Si sigue sin reconocerse, escribe la ruta completa que mostró el aviso, entre comillas, precedida de `&` |
| `... no es una clave Stellar válida. No lo modifico` | `.setareh\agent.env` fue editado a mano. No lo borres: avisa a Setareh por el canal privado |

### Al abrir Claude Code (paso 3)

| Qué ves | Qué hacer |
| --- | --- |
| `claude` no se reconoce como comando | Cierra PowerShell y abre uno nuevo. Si sigue igual, repite el paso 2: si Claude Code está instalado, te dice dónde |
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

El agente es el paquete npm `setareh-agent`, versión fija `0.3.4`, con tres
comandos: `init` (wallet, clave de agente, fondos testnet y registro en
Claude Code; acepta `--key`, `--skip-usdc` y `--no-claude`), `check` (el
mismo chequeo que la herramienta `check_setup`, con código de salida distinto
de cero si algo falla; `--json` para la respuesta cruda) y `mcp` (el servidor
MCP por `stdio`). La configuración vive en `%USERPROFILE%\.setareh\agent.env`,
o en el archivo que indique `SETAREH_AGENT_ENV_FILE`. `init` registra el
servidor a nivel de usuario con la ruta absoluta de `node.exe` y del paquete
que acaba de descargar, para que Claude Code no dependa del `PATH` ni
descargue nada al arrancarlo:

```powershell
claude mcp add --scope user setareh -- C:\ruta\a\node.exe C:\ruta\a\setareh-agent\dist\agent-cli.js mcp
```

Si después se limpia la caché de npm o cambia la instalación de Node, basta
con correr `init` otra vez. Para registrarlo a mano sin rutas absolutas, en
Windows nativo hace falta `cmd /c`, que es como Claude Code arranca `npx`:

```powershell
claude mcp add --scope user setareh -- cmd /c npx -y setareh-agent@0.3.4 mcp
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
command = "cmd"
args = ["/c", "npx", "-y", "setareh-agent@0.3.4", "mcp"]
```

El código del paquete es el de `backend/src` (`agent-cli.ts`,
`agent-setup.ts`, `agent-mcp.ts`, `agent-wallet.ts`), compilado en
`packages/agent`. Si prefieres el clon del repositorio: `git clone
https://github.com/Micoh18/setareh.git`, `npm.cmd ci` en `backend\` y un
`backend/agent.env` copiado de `agent.env.example`. Claude Code abierto en la
raíz del repositorio carga el servidor desde `.mcp.json`, y sin agente el
mismo flujo existe como comandos: `npm.cmd run demo:check` y
`npm.cmd run demo:pay -- <quoteId>` desde `backend`, con el quote creado por
`POST /v1/quotes`.
