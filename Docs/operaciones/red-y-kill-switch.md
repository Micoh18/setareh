---
title: Red por tienda y kill-switch
description: Cómo una tienda pasa a stellar:pubnet con topes duros, y cómo se devuelve a testnet en un comando.
---

Cada tienda tiene su red y cada quote guarda la red que tenía su tienda al
cotizar. Todo lo que pasa después (el `402`, la verificación en Stellar RPC y
Horizon, el worker, la conciliación) usa la red **del quote**. Por eso un pago
en vuelo termina en la red en que empezó aunque la tienda cambie.

**Estado actual:** el soporte de `stellar:pubnet` existe en el código, apagado.
Ninguna tienda está en pubnet y el cerrojo de despliegue está cerrado. No se ha
hecho ningún pago en mainnet.

## Kill-switch: volver a testnet

Una tienda, al instante, sin confirmación y sin reiniciar:

```bash
# dentro de la instancia desplegada
node dist/merchant.js network <merchantId> testnet
# en local, desde backend/
npm run merchant -- network <merchantId> testnet
```

Todas las tiendas a la vez: quita `SETAREH_PUBNET` del entorno (o déjala en
cualquier valor distinto de `allowed`) y reinicia la instancia. No toca la base:
las tiendas siguen marcadas en pubnet, pero ninguna puede cotizar ni cobrar ahí
mientras el cerrojo esté cerrado. Deja configurado `STELLAR_PUBNET_RPC_URL` para
que los pagos que ya estaban en vuelo se puedan verificar.

Desde el momento del cambio:

| Quote de pubnet en estado… | Qué pasa |
| --- | --- |
| `quoted` o `payment_required` (sin pagar) | No se puede pagar. `POST …/pay-and-place` responde `409` `quote_network_disabled`, sin requisitos de pago. El agente debe pedir un quote nuevo, que saldrá en testnet. |
| `payment_submitted`, `payment_settled`, `payment_unknown`, `creating_shopify_order` (pago en vuelo) | Se termina en pubnet: se verifica en el RPC y el Horizon de pubnet y se crea **una** orden. Lo hace el request en curso o el worker. |
| `created` | Nada cambia. Un reintento sigue respondiendo `409`. |

Un quote nuevo de esa tienda sale en testnet desde la siguiente request.

### Si la dirección de cobro no existe en testnet

Al volver, el comando comprueba en Horizon de testnet si la dirección de cobro de
la tienda existe y tiene trustline al USDC de testnet. El cambio de red ocurre
**antes** de esa comprobación y no depende de ella.

- Si Horizon dice que la cuenta no existe o no tiene trustline: la tienda queda
  en testnet **y deshabilitada** (`disabled`). No cotiza en ninguna red, para no
  emitir quotes hacia una cuenta que no puede recibir. La dueña corrige la
  dirección en su página de configuración (vuelve a abrir la app desde Shopify);
  al guardar, la tienda queda activa otra vez.
- Si Horizon no responde: la tienda queda en testnet, activa, y el comando lo
  advierte (`warning`). Corre `doctor -- --verify` cuando Horizon vuelva.

### Comprobar que funcionó

1. La salida del comando dice `"network": "stellar:testnet"` y cuenta los quotes
   de pubnet que quedaban: `inFlightStillVerifiedOnPubnet` (se terminarán en
   pubnet) y `unpaidNowRefused` (ya no se pueden pagar).
2. `GET /health` → en `stores`, la tienda aparece con `network: stellar:testnet`.
   Con el cerrojo cerrado, `networks["stellar:pubnet"].lock` es `closed`.
3. `merchant list` → la tienda está en `stellar:testnet`.
4. En los logs: `merchant.network_changed` con `action: kill_switch` y el
   `operator` que lo ejecutó.
5. `npm run metrics` o `reconcile:stuck` durante los minutos siguientes: los
   quotes de pubnet en vuelo deben terminar en `created` o en `manual_review`,
   nunca quedarse en un estado intermedio.

## Los tres cerrojos de pubnet

Una tienda sólo cotiza en pubnet si se cumplen los tres:

1. **Cerrojo de despliegue.** `SETAREH_PUBNET=allowed`, más
   `STELLAR_PUBNET_RPC_URL` y `X402_PUBNET_FACILITATOR_URL` configurados. Sin
   ellos ninguna tienda puede estar en pubnet. Si al arrancar hay una tienda
   marcada en pubnet y el cerrojo está cerrado, esa tienda no cotiza y queda un
   log `error` `merchant.network_locked`.
2. **Activación por comando, con confirmación.** Sólo quien opera la instancia
   puede mover una tienda a pubnet. La página de configuración de la tienda
   (`/shopify/setup`) no tiene campo de red ni puede cambiarla.
3. **Topes duros.** En pubnet se aplica el **menor** entre el tope de la tienda
   y el tope duro: **5 USDC por orden y 20 USDC por día (UTC)**. Están en el
   código (`PUBNET_HARD_CAPS` en `backend/src/networks.ts`); subirlos exige un
   cambio de código revisado. El total diario de pubnet cuenta sólo quotes de
   pubnet: los de testnet no tienen valor y no lo llenan.

Un pedido que supera un tope responde `402` sin requisitos de pago y no crea
nada en Shopify, igual que con los topes propios de la tienda.

## Activar pubnet en una tienda

El 25 de diciembre de 2026 el fundador decidió abrir la red principal antes de
la revisión externa de las correcciones, que sigue pendiente. Antes, esta página
decía que no se haría sin la aprobación escrita del revisor. Lo que limita el
riesgo mientras tanto son los topes del código, 5 USDC por orden y 20 por día y
tienda, que no suben sin esa revisión. Antes de aceptar compras de otras
personas, el kill-switch se prueba sobre esa misma tienda (paso 5).

1. Configura el entorno y reinicia:
   - `SETAREH_PUBNET=allowed`
   - `STELLAR_PUBNET_RPC_URL`: un RPC Soroban de la red principal. SDF no opera
     uno público; elige uno de la
     [lista de proveedores](https://developers.stellar.org/docs/data/apis/rpc/providers).
   - `X402_PUBNET_FACILITATOR_URL`: un facilitador que anuncie `exact` en
     `stellar:pubnet` en su `/supported`. El facilitador por defecto
     (`x402.org`) sólo anuncia testnet.
   - `X402_PUBNET_FACILITATOR_API_KEY`, si ese facilitador la exige (va como
     secreto en el gestor del proveedor).
   - `STELLAR_PUBNET_HORIZON_URL` sólo si no usarás el Horizon público de SDF.
   - `SETAREH_FX_MODE=live`: una tienda en la red principal sólo se cotiza con
     una tasa CLP/USDC en vivo, con fuente y hora (ver
     [Configuración](/referencia/configuracion/#setareh-y-quotes)). Revisa que
     `SETAREH_USDC_PER_CLP` esté cerca del valor de mercado: es la referencia
     contra la que se descarta una respuesta absurda de la fuente.
2. `node dist/doctor.js --verify`: con el cerrojo abierto revisa también el
   facilitador, el RPC y el Horizon de pubnet, y que la tasa en vivo responda
   (`exchangeRate`). Debe terminar con `ok: true`.
3. La dueña de la tienda crea su cuenta en la red principal con trustline al
   USDC de Circle. En una tienda nativa o de WooCommerce basta con que exista
   ahí: el operador la indica con `--payout` en el paso 4. En una de Shopify la
   dueña la pone en su página de configuración, que la valida en la red de la
   tienda; mientras la tienda esté en testnet, la cuenta tiene que existir en
   las dos redes.
4. Mueve la tienda:

   ```bash
   node dist/merchant.js network <merchantId> pubnet --confirm <merchantId>
   # con otra cuenta de cobro para la red principal:
   node dist/merchant.js network <merchantId> pubnet --confirm <merchantId> --payout <G...>
   ```

   Con `--payout`, la cuenta nueva se comprueba en la red principal y se guarda
   junto con el cambio de red; si algo falla, no cambia ninguna de las dos. Deja
   además un log `merchant.payout_changed`. Si esa cuenta no puede recibir USDC
   de testnet, volver a testnet detiene la tienda (`disabled`); para reactivarla
   en la red principal, primero `enable` y después este mismo comando.

   Antes de cambiar nada comprueba: cerrojo abierto, configuración completa,
   tasa en vivo configurada, tienda activa, cuenta de cobro existente **en pubnet** con trustline al USDC
   de pubnet, y que el RPC, el Horizon y el facilitador de pubnet responden y
   dicen ser la red principal. Si algo falla, responde `Refused: …` y la tienda
   sigue donde estaba. Si todo pasa, deja un log `warn`
   `merchant.network_changed` con `action: activate`, quién y cuándo, e imprime
   los topes que se aplicarán.
5. Prueba el kill-switch sobre esa tienda (`network <merchantId> testnet`),
   comprueba que funcionó y vuelve a activarla.

Quién: el campo `operator` del log sale de `SETAREH_OPERATOR` si está definida,
o del usuario del sistema que corrió el comando. Defínela con tu nombre antes de
operar en producción.

## Acta del 29 de diciembre de 2026

Primera ejecución del kill-switch en la red principal, sobre la tienda piloto y
antes de su primer cobro real. Operó el fundador. Horas en UTC.

| Hora | Acción | Resultado |
| --- | --- | --- |
| 12:02:00 | `network <id> testnet` | La tienda salió de la red principal y quedó `disabled`, porque su cuenta no puede recibir USDC de testnet |
| 12:02:13 | `enable` y `network <id> pubnet --confirm <id>` | Volvió a la red principal con 5 USDC por orden y 20 por día. RPC, Horizon y facilitador respondieron bien |

No había cotizaciones ni pagos abiertos. **Sigue sin probarse** apagar la tienda
con una compra en curso en la red principal.

## Lo que ve el agente

- El quote, el `402` y `get_order_status` dicen la red (`network`) y llevan
  `valueNotice`: `"USDC de testnet, sin valor"` o `"USDC real"`. Un `402` nombra
  una sola red: la del quote.
- El agente comprador de referencia firma sólo en la red que permite su
  `agent.env`: testnet salvo `AGENT_NETWORK=stellar:pubnet`. Por defecto rechaza
  un quote de pubnet antes de firmar y explica por qué. Para firmar en pubnet
  necesita además `AGENT_STELLAR_RPC_URL`. Ver
  [Configuración](/referencia/configuracion/#wallet-del-agente).
