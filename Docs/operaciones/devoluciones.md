---
title: Devoluciones
description: Cómo se devuelve a mano un pago en USDC, quién lo hace y qué queda registrado.
---

Setareh no devuelve dinero. No guarda claves de ninguna tienda ni de ningún
comprador, así que no puede mover fondos. Una devolución la envía **la persona
dueña de la tienda, desde la cuenta Stellar donde cobró**, y el operador de
Setareh le dice a qué cuenta y cuánto.

**Estado actual:** se ejecutó una vez, el 30 de diciembre de 2026, sobre el
[pago de ensayo](/evidencia/#primer-pago-en-la-red-principal) de la orden
`#S1002`. La tienda devolvió los 4,4012363 USDC completos en la red principal:
[`93e617…119752`](https://horizon.stellar.org/transactions/93e617e892763d051611274cea5d14cbf55a19f27bad36809aba17324e119752), ledger 66271661. Salió de la cuenta que cobró y llegó a
la que pagó. Se envió **sin el memo** que pide el paso 3, así que la transacción
por sí sola no dice a qué orden corresponde; el vínculo queda en este registro.

## Cuándo corresponde

- La tienda no puede entregar lo que se pagó (sin stock, no despacha a esa dirección).
- La persona compradora se arrepiente y la tienda acepta, según su propia política.
- El pago quedó confirmado en la red, pero la orden no se pudo crear en Shopify y
  el quote terminó en `manual_review` (ver [Estados y recuperación](/operaciones/estados-y-recuperacion/)).

No corresponde si el pago no está confirmado. Un quote en `payment_unknown` o
`payment_submitted` se resuelve primero; no se devuelve dinero que nadie vio llegar.

## 1. El operador prepara los datos

```bash
# dentro de la instancia desplegada
node dist/refund-plan.js <quoteId>
# en local, desde backend/
npm run refund-plan -- <quoteId>
```

Sólo lee la base. Responde con la red, el activo, el monto pagado, la cuenta de
la tienda que recibió (`sendFrom`), la cuenta de quien compró (`sendTo`), un memo
y el hash del pago original. Se niega si el pago no existe, si no está
verificado en Stellar RPC y en Horizon, o si no quedó registrado quién firmó.

`sendTo` es la cuenta que **firmó** el pago. No es la cuenta de origen
(`sourceAccount`) de la transacción: ésa es la del facilitador, que sólo envía
la transacción a la red y paga la comisión. Una devolución enviada ahí no le
llega a quien compró y no se puede recuperar.

## 2. Comprobar antes de enviar

- Abrir el hash original en Horizon y confirmar que el monto y las dos cuentas
  coinciden con lo que dice el comando.
- Confirmar que la cuenta de quien compró sigue existiendo y acepta USDC. Si
  cerró su cuenta o quitó el activo, el pago de devolución falla sin mover nada;
  en ese caso se le pide una cuenta nueva por el mismo canal en que compró, y
  la tienda deja constancia de que el cambio lo pidió esa persona.
- Confirmar la red. Una compra de `stellar:testnet` se devuelve en testnet; una
  de `stellar:pubnet`, en la red principal.

## 3. La tienda envía

Desde su wallet, con la cuenta `sendFrom`, un pago normal de Stellar:

| Campo | Valor |
| --- | --- |
| Destino | `sendTo` |
| Activo | USDC de Circle (`asset.issuer` en la respuesta del comando) |
| Monto | `amountPaid` para una devolución total |
| Memo (texto) | `memo`, por ejemplo `Devolucion #1020` |

Se devuelven **los mismos USDC que se pagaron**, no los pesos de la orden
convertidos a la tasa de hoy. Si la devolución es parcial, el monto es la misma
proporción de `amountPaid` que la parte devuelta representa del total en pesos
de la orden. La comisión de red la paga la tienda, en XLM.

## 4. Verificar y registrar

1. Abrir el hash de la devolución en Horizon: origen `sendFrom`, destino
   `sendTo`, monto y activo correctos, en la red correcta.
2. En una tienda nativa, reponer el stock en el panel si el producto no salió. El
   pedido sigue apareciendo como pagado.
   En el administrador de Shopify, reembolsar o cancelar la orden y reponer el
   stock si corresponde. El pago no pasó por una pasarela de Shopify, así que
   ese reembolso sólo queda anotado: no mueve dinero. Escribir en la nota de la
   orden el hash de la devolución.
3. Avisar a quien compró, con el hash.
4. El operador guarda el `quoteId`, el número de orden, los dos hashes, el
   monto y la fecha.

## Lo que este procedimiento no hace

- **Setareh no registra la devolución.** La orden sigue en `created` y
  `GET /v1/orders/…` la sigue mostrando pagada. El registro es el de la tienda
  en Shopify y el del operador.
- **No libera el tope diario.** Una compra devuelta sigue contando para el tope
  del día de la tienda.
- **No hay plazo ni garantía.** Si la tienda no envía, Setareh no puede
  obligarla ni devolver por ella. No hay custodia ni retención del pago.
- **No es automático ni reversible.** Un pago de Stellar confirmado no se
  deshace; un error en el destino o en el monto se corrige con otro pago, si
  quien lo recibió quiere devolverlo.
