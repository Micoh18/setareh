---
title: Dar de alta una tienda nativa
description: Pasos, comandos y tiempo para que una tienda nueva quede lista para vender por Setareh.
---

La meta es que una tienda nueva quede lista para recibir su primera compra en
**30 minutos o menos**. El comando `onboard` registra la tienda, dice qué le
falta y calcula cuánto tardó.

Hay dos personas: **quien opera Setareh**, que usa la terminal, y **la dueña de
la tienda**, que sólo usa el navegador.

## Antes de empezar el reloj

La dueña de la tienda necesita:

- Una cuenta Stellar propia, con fondos en XLM y trustline al USDC de Circle.
  La clave secreta es suya: Setareh nunca la pide. Una tienda nueva empieza en
  testnet, así que la cuenta debe existir ahí.
- Un archivo CSV con sus productos: el que exporta Shopify o WooCommerce, o la
  [plantilla de Setareh](/comercios/panel/). También puede
  agregarlos a mano desde el panel.

## Los cuatro pasos

| Paso | Quién | Qué hace |
| --- | --- | --- |
| 1. Registrar | Operación | `onboard start` crea la tienda y entrega un enlace de un solo uso, válido por dos horas |
| 2. Cobros | Tienda | Abre el enlace, pega su cuenta (empieza con `G`) y elige el tope por orden y por día. Al guardar entra al panel |
| 3. Productos | Tienda | En Catálogo → Importar sube el archivo, revisa la vista previa y confirma |
| 4. Clave | Operación | Emite la clave del agente que podrá comprar en esa tienda |

```bash
# desde backend/ ; en la instancia desplegada: node dist/onboard.js …
npm run onboard -- start mi-tienda --name "Mi Tienda"
npm run agent-key -- create --merchant mi-tienda --label "Agente de prueba"
npm run onboard -- status mi-tienda
```

El enlace se envía sólo a la dueña de la tienda, por un canal privado: quien lo
abre decide a qué cuenta llega el dinero. La clave del agente se muestra una
sola vez.

`status` responde cada paso con su hora y, si falta algo, qué hacer. Cuando
están los cuatro, muestra `ready: true` y los minutos entre el registro y el
último paso.

## Comprobar que vende

Haz una compra de prueba en testnet con un
[agente comprador](/primeros-pasos/) y revisa el pedido en el panel. Pasar la
tienda a dinero real es [otro procedimiento](/operaciones/red-y-kill-switch/),
con sus propias comprobaciones.

## Tiempo medido

| Fecha | Tienda | Quién hizo los pasos | Del registro a estar lista |
| --- | --- | --- | --- |
| 30 dic 2026 | Tercera tienda, de desarrollo, con 6 variantes | Un navegador automatizado, en un servicio local contra testnet | 23 segundos |

Después el agente compró un producto de 4.500 CLP: 4,3452651 USDC de testnet,
transacción [`6f7aaa…1d98`](https://horizon-testnet.stellar.org/transactions/6f7aaae7aebd564a19649dfcf951b920827f33a24cb85171a96fcd0b8cce1d98),
confirmada por Stellar RPC y Horizon en el ledger 6525135. El segundo intento
de pago respondió `409`.

**Qué no demuestra.** Los 23 segundos son lo que tarda el sistema, no una
persona. La cuenta y el archivo estaban listos, y nadie tuvo que leer ni
decidir. Falta medir el alta hecha por una persona.
