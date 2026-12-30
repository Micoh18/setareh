# @micoh18/setareh-agent

Agente comprador de [Setareh](https://docs.setareh.site/) para Claude Code y
cualquier cliente MCP: busca en una tienda conectada a Setareh, fija
una cotización y la paga en USDC sobre Stellar con x402, firmando con una
wallet que vive sólo en tu computador.

**Por defecto usa Stellar testnet:** el XLM y el USDC son de prueba y no se
despacha nada.

**Con `init --mainnet` usa dinero real.** Crea otra wallet, que paga con USDC de
verdad, y un pago en Stellar no se deshace. El agente no firma más de 5 USDC por
pago en esa red. Antes de usarlo, lee
[Comprar con dinero real](https://docs.setareh.site/agentes/comprar-con-dinero-real/).

## Requisitos

- Node.js 22 o superior.
- [Claude Code](https://claude.com/claude-code), para conversar con el agente.
- Una clave de agente (empieza con `sak_`), que entrega el equipo de Setareh.

## Tres comandos

Fija siempre la versión. En Windows, desde PowerShell, escribe `npx.cmd` en
vez de `npx`.

```sh
npx -y @micoh18/setareh-agent@0.3.8 init
```

Prepara la máquina y se puede repetir sin riesgo: una segunda corrida usa la
misma wallet y deja un solo registro.

1. Crea `~/.setareh/agent.env` (en macOS y Linux, legible sólo por tu
   usuario; en Windows queda en tu perfil). Si ya existe, no lo pisa: lo
   valida y completa lo que falte.
2. Genera la wallet Stellar en tu computador. Muestra la dirección pública;
   la clave secreta no se imprime.
3. Pide la clave de agente (o la toma de `--key sak_…`) y la valida con el
   servicio.
4. Fondea la cuenta con Friendbot, crea la trustline al USDC de testnet y
   cambia XLM de prueba por 20 USDC de prueba en el DEX de testnet. Si no hay
   ruta, muestra la dirección para el [faucet de Circle](https://faucet.circle.com/)
   y espera a que llegue el saldo (Enter para saltar; `--skip-usdc` para no
   esperar).
5. Copia el agente a `~/.setareh/agent/<versión>` y crea el comando
   `setareh-agent` en `~/.local/bin`, para usarlo desde cualquier carpeta en
   una terminal nueva. Si esa carpeta no está en el `PATH`, la agrega (en
   macOS y Linux, una línea en el archivo de inicio de tu shell; en Windows,
   en el `Path` de tu usuario). `--no-path` no toca el `PATH`.
6. Registra el servidor MCP en Claude Code a nivel de usuario, con la ruta
   completa de esa copia: no depende del `PATH` ni de la caché de npm
   (`--no-claude` lo omite y muestra el comando).
7. Termina con el mismo chequeo que `check`.

```sh
npx -y @micoh18/setareh-agent@0.3.8 check
```

Revisa Node, el archivo de configuración, el servicio, la clave de agente,
la wallet (cuenta, XLM, trustline y USDC) y que el registro en Claude Code
apunte a archivos que existen. Después de `init` también se puede escribir
`setareh-agent check`. No firma ni paga nada. Sale con
código distinto de cero si algo falta; `--json` entrega el informe crudo.

```sh
npx -y @micoh18/setareh-agent@0.3.8 mcp
```

El servidor MCP por `stdio`, con siete herramientas: `check_setup`,
`search_catalog`, `check_availability`, `create_quote`,
`pay_and_place_order`, `get_order_status` y `verify_payment`. Lo arranca el
cliente MCP, no una persona.

## Dónde queda tu clave

En `~/.setareh/agent.env` (en Windows, `%USERPROFILE%\.setareh\agent.env`), o
en el archivo que indique la variable `SETAREH_AGENT_ENV_FILE`:

```ini
SETAREH_API_URL=https://api.setareh.site
SETAREH_AGENT_KEY=sak_…
AGENT_STELLAR_PRIVATE_KEY=S…
AGENT_MAX_USDC=20
```

`AGENT_STELLAR_PRIVATE_KEY` mueve los fondos de la wallet: no compartas ni
copies ese archivo. La clave se usa para firmar dentro del proceso local y
nunca se envía a Setareh ni aparece en lo que el agente reporta.
`AGENT_MAX_USDC` es el tope por pago: el agente se niega a firmar más. Con dinero
real se puede bajar, pero no subir de 5.

## Documentación

- [Reproducir el piloto](https://docs.setareh.site/agentes/reproducir-el-piloto/),
  guía paso a paso para personas evaluadoras (también para
  [Windows](https://docs.setareh.site/agentes/reproducir-el-piloto-windows/)).
- [Referencia MCP](https://docs.setareh.site/referencia/mcp/).
- Código: [`backend/src`](https://github.com/Micoh18/setareh/tree/main/backend/src)
  en el repositorio de Setareh; este paquete se compila desde ahí.

## Licencia

MIT.
