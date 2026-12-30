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
repositorio. El paquete npm `@micoh18/setareh-agent`, con versión fija, trae el
servidor MCP del lado comprador y su instalador:

```sh
npx -y @micoh18/setareh-agent@0.3.7 init    # wallet testnet local, clave de agente, fondos y registro en Claude Code
npx -y @micoh18/setareh-agent@0.3.7 check   # revisa la configuración sin firmar nada
npx -y @micoh18/setareh-agent@0.3.7 mcp     # servidor MCP por stdio (lo arranca el cliente)
```

El paquete es [`@micoh18/setareh-agent`](https://www.npmjs.com/package/@micoh18/setareh-agent).
Reemplaza a `setareh-agent`, que quedó en la `0.3.4` y ya no se actualiza.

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
