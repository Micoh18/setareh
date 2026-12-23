---
title: Uso por agentes
description: Cómo usar la documentación pública de Setareh de forma segura.
---

## Fuentes públicas

Un agente puede consultar las páginas del portal, el archivo `/llms.txt` para
un índice breve y `/llms-full.txt` para un resumen compacto y procesable. El
contenido de `Docs/` es la fuente canónica que el sitio publica durante el
build.

La búsqueda integrada del portal sirve para exploración por personas. Para
respuestas operativas, prioriza el runbook y valida siempre contra el estado
real del backend, Shopify y el facilitador.

## Agente comprador

Un agente que quiere comprar en una tienda conectada a Setareh no necesita el
repositorio. El paquete npm `setareh-agent`, con versión fija, trae el
servidor MCP del lado comprador y su instalador:

```sh
npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz init    # wallet testnet local, clave de agente, fondos y registro en Claude Code
npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz check   # revisa la configuración sin firmar nada
npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz mcp     # servidor MCP por stdio (lo arranca el cliente)
```

La versión más reciente (`0.3.5`) se instala por ahora desde el
[Release de GitHub](https://github.com/Micoh18/setareh/releases/tag/agent-v0.3.5).
En npm sigue la `0.3.4`; la `0.3.5` se publicará ahí más adelante. Si algún
mensaje del agente sugiere `npx -y setareh-agent@…`, usa la dirección de esta
página en su lugar.

La clave secreta de la wallet se genera en la máquina, queda en
`~/.setareh/agent.env` y nunca sale del proceso local. Detalle en la
[referencia MCP](/referencia/mcp/#servidor-mcp-del-lado-comprador).

## Reglas de operación

- Solicita confirmación explícita antes de iniciar un pago.
- No reutilices un quote vencido ni lo modifiques: crea uno nuevo.
- No expongas claves privadas, tokens, direcciones de envío, correos ni
  receipts crudos de pago.
- El MVP admite sólo `USDC` en `stellar:testnet`; rechaza cualquier otro activo
  o red.
- Ante pago liquidado con una orden en revisión, detén los reintentos y ejecuta
  la conciliación indicada en el runbook.

## Próximo nivel de integración

Este portal prepara contenido estático, indexable y con URLs estables. Una
integración posterior puede exponer búsqueda documental vía MCP o una API de
retrieval, sin trasladar documentación privada ni secretos a ese índice.
