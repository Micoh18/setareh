<p align="center">
  <img src="./packages/brand/assets/favicon.png" width="160" alt="Emblema león y sol de Setareh" />
</p>

<h1 align="center">Setareh</h1>

<p align="center">
  <strong>Infraestructura de comercio verificable para agentes.</strong><br />
  Busca en Shopify, fija una cotización, liquida USDC en Stellar y crea una orden real.
</p>

<p align="center">
  <a href="#qué-resuelve">Producto</a> ·
  <a href="#diferenciación-y-alcance">Diferenciación</a> ·
  <a href="#flujo-de-compra">Flujo</a> ·
  <a href="#inicio-rápido">Inicio rápido</a> ·
  <a href="#seguridad-y-límites">Seguridad</a> ·
  <a href="#evidencia-y-recursos-públicos">Evidencia</a> ·
  <a href="https://docs.setareh.site/">Docs</a>
</p>

[![CI](https://github.com/Micoh18/setareh/actions/workflows/ci.yml/badge.svg)](https://github.com/Micoh18/setareh/actions/workflows/ci.yml)

## Qué resuelve

Los agentes ya pueden recomendar productos, pero completar una compra física exige algo más que un checkout: stock real, una cotización que no cambie, límites de gasto, pago verificable y una orden que el comercio pueda preparar.

Setareh conecta esos componentes sin reemplazar al comercio:

- **Shopify** sigue siendo la fuente de verdad para catálogo, inventario, pedidos y fulfillment.
- **Setareh** entrega una interfaz MCP para que un agente busque, revise disponibilidad y cotice.
- **x402 + Stellar testnet** permiten que la wallet del agente liquide USDC sin entregar su clave privada al servidor.
- **SQLite e idempotencia** vinculan quote, pago y orden para impedir cobros u órdenes duplicadas.

Micohstore es el entorno de referencia usado durante el desarrollo. Las confirmaciones escritas del comercio tercero y de un evaluador independiente ya fueron recibidas y se conservan fuera del repositorio público. No se publican sus nombres, contactos, documentos ni enlaces privados. El piloto externo se anunciará sólo después de ejecutar el flujo autorizado y contar con evidencia redactada verificable. Las [liquidaciones internas de referencia en Stellar testnet](Docs/evidencia.md) son públicas y verificables, pero no prueban una venta comercial ni sustituyen la evaluación de un tercero.

## Diferenciación y alcance

Setareh no afirma ser el primer proyecto que conecta Stellar o x402 con comercio. Existen referencias cercanas, entre ellas [`nimrid/x402-shopify-commerce`](https://github.com/nimrid/x402-shopify-commerce), [StellarPay para comercios Shopify](https://communityfund.stellar.org/awards/rec4GoPVeyuPkEDsu) y [REAPP](https://github.com/ackrate/ackrate-protocol). Las referencias se revisaron el 5 de octubre de 2026; sus capacidades pueden evolucionar.

El alcance específico que Setareh busca demostrar es distinto: llevar una compra de bienes de un comercio a través de una traza operable y verificable, `quote → settlement → orden`, sin sustituir el backoffice del comerciante. No se limita a iniciar un pago: conserva el contexto de la cotización aprobada, compara el settlement exacto con sus requisitos y crea como máximo una orden conciliable para ese quote.

**Diferencia central.** Setareh se enfoca en el tramo que une el pago con la operación comercial: una cotización limitada y confirmada, un settlement validado contra esa cotización, una orden idempotente en Shopify y estados de recuperación cuando una dependencia falla. El piloto está diseñado para que una tercera persona pueda revisar esa traza mediante CI, runbook, threat model, hash testnet y evidencia redactada; no para afirmar una auditoría formal ni una capacidad de producción antes de demostrarla.

| Área | Afirmación verificable de Setareh | Límite honesto |
| --- | --- | --- |
| Ejecución de comercio | Congela un quote, vuelve a comprobar stock, verifica settlement x402 y crea como máximo una orden Shopify por quote. | La implementación actual sólo soporta Shopify. |
| Evidencia operativa | Persiste el vínculo entre quote, resumen de pago y orden para conciliación; los fallos posteriores al settlement pasan a `manual_review`. | Las confirmaciones privadas están listas; la ejecución del piloto y su reporte independiente siguen pendientes. |
| Seguridad | Publica el modelo de amenazas, límites, runbook y estados de recuperación del flujo. | No es una auditoría externa, no hay mainnet ni custodia. |
| Evolución | Mantendrá x402, políticas, quotes e idempotencia como núcleo independiente de plataforma. | Los adaptadores para otros comercios son trabajo futuro, no una integración disponible hoy. |

Esta comparación no pretende afirmar que los otros proyectos carezcan de esas propiedades. StellarPay se presenta como gateway de pagos Stellar para Shopify, sitios web y aplicaciones; REAPP se presenta como una capa de autorización con mandatos de pago en Stellar. Setareh se concentra en el tramo operativo entre una liquidación válida y la orden conciliable de un comercio. Consulta las fuentes enlazadas antes de hacer afirmaciones comparativas más específicas.

## Shopify primero; comercio extensible después

Shopify es el primer conector porque ofrece catálogo, inventario y órdenes en un backoffice real para validar el piloto. El código actual es deliberadamente Shopify-específico: no afirma compatibilidad con otras plataformas.

Después de validar el piloto, la evolución prevista es extraer un contrato de adaptador de comercio para descubrir catálogo, consultar disponibilidad, crear quotes, crear/consultar órdenes y registrar fulfillment. El núcleo de x402, las políticas, expiración, idempotencia, auditoría y conciliación debe quedar independiente del adaptador. Otros e-commerce, backoffices propios o comercio físico sólo se incorporarán con un alcance, comercio y presupuesto propios.

## Ruta posterior: piloto, mainnet y SCF Build

La ruta no depende de una fecha ni se describe como un simple seguimiento. Cada
etapa tiene una puerta de decisión:

1. **Cerrar el piloto testnet.** Un comercio operado por un tercero y un
   evaluador distinto de la implementación ya confirmaron por escrito su
   participación; sus documentos permanecen privados. Falta ejecutar el flujo
   autorizado, documentar una orden por quote, el resultado de un reintento y
   sus hallazgos redactados. Se congelará una revisión con CI verde, hashes
   consultables, runbook y modelo de amenazas.
2. **Decidir si procede mainnet.** Antes de fondos reales se requiere una
   revisión independiente de autorización y conciliación, límites operativos,
   rotación y revocación de secretos, monitoreo, respuesta a incidentes,
   términos de devolución/soporte acordados con el comercio y un despliegue
   limitado con reversión documentada. No hay compromiso ni fecha de mainnet
   hasta completar esas puertas.
3. **Preparar una propuesta SCF Build.** Se basará en métricas y hallazgos del
   piloto, no en la intención de continuar: adaptación multi-comercio,
   aislamiento por tenant, políticas por tienda, onboarding verificable y el
   trabajo de seguridad/operación que permita evaluar un lanzamiento limitado.

Mainnet, custodia y adaptadores adicionales no son entregables del MVP actual.

## Evidencia y recursos públicos

| Recurso | Propósito |
| --- | --- |
| [Documentación oficial](https://docs.setareh.site/) | Portal HTTPS explorable por personas y agentes. |
| [Runbook](https://docs.setareh.site/runbook/) | Preparación, ejecución y recuperación de una demostración. |
| [Threat model](https://docs.setareh.site/seguridad/) | Límites de confianza, amenazas, controles y riesgos residuales. |
| [Evidencia Stellar testnet](https://docs.setareh.site/evidencia/) | Hashes verificables de liquidaciones internas de referencia, con sus límites explícitos. |
| [Corpus para LLMs](https://docs.setareh.site/llms.txt) / [corpus completo](https://docs.setareh.site/llms-full.txt) | Contenido público indexable para agentes; excluye documentación privada. |
| [Revisión del sitio](https://docs.setareh.site/build-info.json) | Commit que produjo el despliegue de documentación vigente. |
| [CI público](https://github.com/Micoh18/setareh/actions/workflows/ci.yml) | Instalación bloqueada, auditoría de dependencias de producción, typecheck, pruebas y build documental. |
| [Ficha actualizada de postulación](https://auspicious-roarer-c32.notion.site/Setareh-3ec70b1c47448039ad1aefdd2c117927?pvs=74) | Contexto y propuesta de Setareh. |
| [Video pitch](https://www.youtube.com/watch?v=C74eUAoU1Ck) | Presentación breve del proyecto. |

Las confirmaciones de participación, datos de contacto, enlaces a documentos
privados, configuración de Shopify, identificadores de clientes y receipts de
pago no pertenecen a estos recursos públicos. La evidencia del piloto se
publicará sólo de forma redactada y con autorización correspondiente.

## Flujo de compra

```text
Persona
  → Agente
  → MCP de Setareh: catálogo, stock y quote
  → confirmación en lenguaje natural
  → endpoint HTTP x402
  → wallet local del agente firma USDC en Stellar testnet
  → facilitador x402 liquida el pago
  → Setareh completa una única orden Shopify
  → orden Shopify + hash Stellar verificables
```

El pago no viaja todavía como metadata nativa de MCP: MCP inicia el flujo y devuelve un endpoint HTTP protegido por x402. La wallet llama ese endpoint, recibe el desafío `402`, firma localmente y reintenta la solicitud.

## Capacidades del MCP

| Herramienta | Propósito |
| --- | --- |
| `search_catalog` | Busca variantes activas en Shopify. |
| `check_availability` | Reconsulta stock y clasifica disponibilidad. |
| `create_quote` | Fija productos, dirección, total Shopify, conversión a USDC y vencimiento. |
| `pay_and_place_order` | Devuelve el endpoint HTTP x402 para la wallet del agente. |
| `get_order_status` | Devuelve el estado de Setareh, la orden Shopify y un resumen seguro del pago. |

Una confirmación se interpreta en contexto del último quote activo: respuestas como “sí”, “sí, compra”, “dale”, “hazlo” o “confirmo” bastan. Si cambian artículo, cantidad, dirección o presupuesto, el agente debe crear una cotización nueva.

## Inicio rápido

### Comprar como agente

Para comprar en una tienda conectada a Setareh desde tu propia máquina no hace falta clonar este repositorio. Con Node.js 22 o superior y Claude Code instalados:

```sh
npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz init
```

La versión más reciente (`0.3.5`) se instala por ahora desde el
[Release de GitHub](https://github.com/Micoh18/setareh/releases/tag/agent-v0.3.5).
En npm sigue la `0.3.4`; la `0.3.5` se publicará ahí más adelante. Si algún
mensaje del agente sugiere `npx -y setareh-agent@…`, usa la dirección de esta
página en su lugar.

`init` crea una wallet Stellar testnet en tu computador (la clave secreta queda en `~/.setareh/agent.env` y no se imprime), guarda tu clave de agente, consigue XLM y USDC de prueba y registra el servidor MCP del lado comprador en Claude Code con la versión fija. `npx -y https://github.com/Micoh18/setareh/releases/download/agent-v0.3.5/setareh-agent-0.3.5.tgz check` revisa todo sin firmar nada. En Windows, desde PowerShell, usa `npx.cmd`. La guía para personas evaluadoras está en [Reproducir el piloto](Docs/agentes/reproducir-el-piloto.md) y el paquete en [`packages/agent`](packages/agent/README.md).

### Operar el servicio: requisitos

- Node.js 24 o superior.
- Una app instalada en Shopify con `read_products`, `read_inventory`, `write_draft_orders`, `read_orders` y `write_orders`.
- Una wallet Stellar testnet receptora y una wallet local de demo con trustline USDC.

### Configuración

```powershell
cd backend
Copy-Item .env.example .env
Copy-Item agent.env.example agent.env
npm.cmd install
```

Completa `backend/.env` con las credenciales de Shopify, la dirección pública receptora Stellar y los parámetros del quote. En `backend/agent.env` configura únicamente la clave privada **testnet** de la wallet compradora. Ambos archivos están ignorados por Git.

### Verificación y arranque

```powershell
cd backend
npm.cmd run check
npm.cmd test
npm.cmd run doctor -- --verify
npm.cmd run dev
```

`doctor -- --verify` comprueba la conexión con Shopify, los scopes requeridos y que el facilitador anuncie settlement `exact` para `stellar:testnet`.

Para completar un quote ya aprobado desde la wallet de demo:

```powershell
npm.cmd run demo:pay -- <quoteId>
```

## Configuración MCP local

```toml
[mcp_servers.setareh]
command = "npm.cmd"
args = ["run", "dev"]
cwd = "C:/ruta/a/setareh/backend"
```

La herramienta `pay_and_place_order` devuelve una URL HTTP completa cuando `SETAREH_BASE_URL` está configurada.

El servidor del lado comprador (`backend/src/agent-mcp.ts`) se distribuye como el paquete `setareh-agent` (ver [Comprar como agente](#comprar-como-agente)). Desde un clon, `.mcp.json` en la raíz lo declara con la wallet de `backend/agent.env` y Claude Code lo carga solo.

## Seguridad y límites

- La clave privada de la wallet compradora nunca llega a Setareh.
- Sólo se acepta `USDC` en `stellar:testnet` durante el MVP.
- Cada quote vence y congela el total Shopify, el equivalente USDC y la tasa usada.
- El backend valida red, activo, monto y destinatario del pago antes de crear la orden.
- Hay un pago y una orden por quote, incluso ante reintentos concurrentes.
- Si Shopify falla después de liquidar, el flujo pasa a `manual_review`; si la orden ya fue creada, su ID queda persistido para conciliación.
- `get_order_status` no expone el receipt crudo del facilitador.

## Estructura del repositorio

```text
.
├── packages/brand/              # tokens, fuentes y activos de marca compartidos
├── packages/agent/              # paquete npm setareh-agent, compilado desde backend/src
├── landing/                     # setareh.site (Astro estático)
├── backend/                     # MCP, API HTTP x402 y lógica de comercio
│   ├── src/commerce.ts          # ciclo quote → pago → orden
│   ├── src/http.ts              # endpoint HTTP protegido por x402
│   ├── src/mcp.ts               # herramientas MCP
│   ├── src/agent-mcp.ts         # MCP del lado comprador (paquete setareh-agent)
│   ├── src/shopify.ts           # cliente Shopify Admin API
│   └── src/doctor.ts            # preflight de demo
├── micohstore-shopify-theme/    # tema Shopify del comercio piloto
└── Docs/                        # documentación pública
```

## Alcance del MVP

Setareh está diseñado para una hackathon y deliberadamente acotado: un comercio Shopify de referencia, USDC testnet, quotes con tope configurable y una wallet de demo. El piloto externo, mainnet, tarjetas, descubrimiento mediante Bazaar, políticas avanzadas por colección/zona, custodia de wallets y adaptadores para otras plataformas quedan fuera de esta versión.

Consulta la [documentación pública](https://docs.setareh.site/), la [evidencia pública de referencia](Docs/evidencia.md), el [modelo de amenazas](Docs/seguridad.md), el [runbook operativo](Docs/RUNBOOK.md) y el README del [backend](backend/README.md) para más detalle.
