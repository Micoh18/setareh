---
title: Comprar con dinero real
description: Guía para una persona ajena a Setareh que va a hacer una compra real, con USDC en la red principal de Stellar, desde su propio computador y con su propia wallet.
---

Vas a comprar un producto de verdad en una tienda, conversando con un agente de
IA. El agente paga con USDC reales desde una wallet que creas tú, y el producto
te llega a casa. **El USDC de esta compra lo pone Setareh.**

Toma unos 30 minutos, casi todos de instalación. No necesitas saber de
programación ni de criptomonedas.

## Quién puede participar

Esta prueba sirve sólo si la hace alguien de afuera. Puedes participar si:

- no has escrito código ni documentación de Setareh, ni recibes pago del proyecto;
- no eres dueño ni trabajas en la tienda;
- usas tu propio computador y te quedas con el producto.

## Antes de empezar

Setareh te envía por privado una **clave de agente**, que empieza con `sak_`.
Dice en qué tienda compra tu agente; no mueve dinero. No la compartas.

De tu lado necesitas:

- un Mac o un computador con Windows;
- una cuenta de Claude con acceso a Claude Code (plan Pro o Max). Si no tienes,
  avisa antes;
- una dirección donde recibir el producto. Pregunta antes **si el envío tiene
  costo**: el total que ves al pagar no lo incluye.

## 1. Instala dos programas

1. **Node.js**: descarga la versión LTS en [nodejs.org](https://nodejs.org/) e
   instálala con las opciones por defecto.
2. **Claude Code**: abre la app **Terminal** (Mac) o **PowerShell** (Windows),
   pega la línea que corresponda y pulsa Enter.

   En Mac:

   ```sh
   curl -fsSL https://claude.ai/install.sh | bash
   ```

   En Windows:

   ```powershell
   irm https://claude.ai/install.ps1 | iex
   ```

Cierra esa ventana y abre una nueva. Escribe `claude`, pulsa Enter, inicia
sesión en el navegador y, cuando termine, escribe `/exit`.

## 2. Crea tu wallet

Pega esta línea y pulsa Enter:

```sh
npx -y @micoh18/setareh-agent@0.3.8 init --mainnet
```

En Windows es esta, con las comillas:

```powershell
npx.cmd -y "@micoh18/setareh-agent@0.3.8" init --mainnet
```

La primera línea debe decir **DINERO REAL**. Después:

1. Te pide la clave de agente. Pégala y pulsa Enter; no se ve en pantalla.
2. Te muestra una dirección que empieza con `G`. **Envíasela a Setareh por
   privado.** Es pública: sirve para recibir, no para sacar dinero.
3. Setareh te manda unos XLM, la moneda que mantiene abierta la cuenta. El
   instalador los espera y sigue solo.
4. Cuando diga que la wallet ya puede recibir USDC, avisa. Setareh te manda el
   monto de tu compra.
5. Termina con **Todo listo**.

Deja la ventana abierta mientras esperas. Si la cierras, corre la misma línea
otra vez: sigue donde quedó, con la misma wallet.

:::caution[Tu clave secreta]
Queda sólo en tu computador, en este archivo:

- **Mac:** `~/.setareh/agent.env`. La carpeta está oculta: en Finder pulsa
  Cmd+Shift+G, escribe `~/.setareh` y pulsa Enter.
- **Windows:** `%USERPROFILE%\.setareh\agent.env`. Pega
  `%USERPROFILE%\.setareh` en la barra de direcciones del Explorador.

Quien la tenga puede sacar el dinero de la wallet. No la envíes a nadie, tampoco
a Setareh, y no la muestres en capturas.
:::

## 3. Compra

Escribe `claude` y pulsa Enter. Pega estos mensajes uno por uno. Si te pide
permiso para usar una herramienta de Setareh, acepta.

**Revisar**

```text
¿Está todo listo para comprar? Todavía no compres nada.
```

**Elegir**

```text
Muéstrame los souvenirs disponibles y cuánto cuestan en USDC.
```

Por ahora cada compra puede ser de hasta 5 USDC, y los souvenirs son lo único que
se acerca a ese precio. Elige tú entre los que caben en el tope.

**Cotizar**, con tus datos reales, porque ahí llega el producto

```text
Quiero comprar una unidad de [producto]. Mis datos: [nombre], [correo], [dirección, ciudad, región, código postal], Chile.
```

El agente te muestra el total y pregunta si confirmas. Todavía no ha pagado. La
cotización dura 10 minutos.

**Pagar**, sólo si el producto, la dirección y el total están bien

```text
Sí, confirmo. Págala.
```

Debes ver un número de orden, como `#S1003`, y un código largo: el
`transactionHash`. Esa es tu compra.

:::danger[Si aparece un error al pagar]
**No pagues de nuevo ni pidas otra cotización.** El pago pudo haber salido igual.
Pregunta «¿cómo quedó la compra?» y envía la respuesta a Setareh.
:::

## 4. Avisa

Por privado:

- el número de orden y el `transactionHash`;
- cuánto te demoraste y en qué parte te trabaste;
- cuando llegue el producto, un mensaje que lo confirme. Una foto ayuda. **Sin
  la entrega, la compra no cuenta.**

Si algo no salió como dice esta página, cuéntalo. Un problema también es un
resultado.

## Qué se publica y qué no

- **Público:** el monto, la fecha y el `transactionHash`, que cualquiera puede ver
  en la red con la dirección de tu wallet. Tu compra aparece como «persona ajena
  financiada», porque el USDC lo puso Setareh.
- **Privado:** tu nombre, correo y dirección. Los reciben Setareh y la tienda para
  enviarte el producto.

## Lo que conviene saber

- Un pago en Stellar no se deshace. Si hay un problema con el producto, la tienda
  puede [devolver el dinero](/operaciones/devoluciones/), pero Setareh no puede
  obligarla.
- Una persona externa revisó una versión anterior del código. Los cambios más
  recientes todavía no tienen revisión externa; por eso el tope es de 5 USDC.
- No uses esta wallet para guardar tu dinero.

## Si algo falla

| Qué ves | Qué hacer |
| --- | --- |
| `npx` o `claude` no se reconoce | Cierra la ventana y abre una nueva. Si sigue igual, repite el paso 1 |
| `su wallet es de prueba (testnet)` | Ya usaste el agente en una prueba anterior. Cambia el nombre de `agent.env` a `agent-testnet.env` en la carpeta `.setareh` (cómo abrirla está en el paso 2) y repite ese paso |
| `La API rechazó la clave de agente` | Pide una clave nueva por privado |
| Dejó de esperar los fondos | Avisa y, cuando te confirmen el envío, repite el paso 2 |
| El agente habla de testnet o de USDC de prueba | No sigas. Repite el paso 2 y revisa que la línea termine en `--mainnet` |
| `Quote expired` | Pasaron 10 minutos sin pagar. Pide otra cotización |
| Código `402` al cotizar | La compra pasa el tope de 5 USDC o la tienda llegó a su tope del día. Avisa |
