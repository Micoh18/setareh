---
title: Dónde vive la tienda
description: Las tres formas de conectar una tienda con Setareh, y lo que respondió Shopify sobre los pagos en USDC.
---

El agente compra igual en los tres casos: pide una cotización, paga en USDC y el
dinero llega a la cuenta de la tienda. Cambia dónde están los productos, el
stock y los pedidos.

| | Nativa | WooCommerce | Shopify |
| --- | --- | --- | --- |
| Productos y pedidos | En Setareh, con [panel web](/comercios/panel/) | En el WordPress de la tienda | En el administrador de Shopify |
| Alta | [Guía de alta](/comercios/alta/) | Con una clave de la API REST de la tienda | [App personalizada](/comercios/shopify/) |
| Probada con | Tienda piloto: testnet y un pago de ensayo con USDC real | Un doble local, ninguna tienda real | Dos tiendas, en testnet |
| Dinero real | Sí, hasta 5 USDC por orden y 20 por día | Todavía no | No. Ver la respuesta de Shopify |
| Riesgo principal | Si la tienda vende también en otro lugar, el stock no se actualiza solo | Sin prueba en una tienda real | Shopify exige que el pago pase por su checkout |

## La consulta a Shopify

El 21 de diciembre de 2026 le preguntamos por escrito al soporte de Partners si
este modelo está permitido. Describimos el flujo: el agente paga en USDC
directo a la cuenta de la tienda y, con el pago verificado en la red, la app
completa un borrador de pedido como pagado (`draftOrderCreate` y
`draftOrderComplete`). El checkout para personas no cambia.

Preguntamos cuatro cosas: si se permite en una app de distribución
personalizada, cómo se pide autorización si no, qué condiciones hay antes de
cobrar de verdad, y si existe otro camino para una versión pública.

## Lo que respondió

Shopify contestó el mismo día. Éste es un resumen nuestro; no publicamos el
correo porque trae datos de una persona y de un caso de soporte.

- **App pública:** el requisito 1.1.2 de la App Store prohíbe las apps que
  evitan el checkout o el procesamiento de pagos, también si registran la
  transacción por la API. No hay excepción para compradores que son agentes ni
  por dejar intacto el checkout para personas.
- **App personalizada:** no pasa por la revisión de la App Store, pero sigue
  sujeta a los términos de la API. Ni la distribución personalizada ni el
  acuerdo de la tienda autorizan por sí solos a evitar el checkout. Shopify no
  da una autorización escrita y recomienda consultar a una persona abogada
  antes de salir de testnet.
- **Caminos que nombra:** llevar la compra por Shopify Checkout, o una extensión
  de pagos aprobada. Las postulaciones nuevas para esa extensión están en pausa
  hasta el 1 de marzo de 2027. Hay una tercera vía para comercios Plus de gran
  tamaño.

## Qué decidimos

- No enviamos Setareh a la App Store.
- Las tiendas conectadas por Shopify se quedan en testnet.
- El dinero real se usa sólo en tiendas nativas, donde Shopify no participa.
