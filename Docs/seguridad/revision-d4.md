---
title: Revisión del flujo de pago
description: Informe de la revisión externa del flujo de pago de Setareh, ítem por ítem contra el checklist publicado.
---

**Estado: revisión solicitada el 2026-12-01, pendiente.** Esta página está
vacía a propósito. La completa quien revisa, con su nombre y su veredicto; el
equipo de Setareh no escribe resultados aquí.

De este informe depende si la tienda piloto hace un canario en
`stellar:pubnet` con tope de 5 USDC por orden y 20 USDC por día. Un veredicto
"no aprobado" deja el piloto en testnet.

## Datos de la revisión

| Campo | Valor |
| --- | --- |
| Revisor | Por confirmar (capítulo Stellar Chile, ajeno al proyecto) |
| Fecha de solicitud | 2026-12-01 |
| Fecha de respuesta pedida | 2026-12-04 |
| Commit revisado | [`7b3dd67`](https://github.com/Micoh18/setareh/tree/7b3dd678372671d7aa13cd8ade5850c421317d3f) |
| Checklist | [Checklist de revisión del flujo de pago](/seguridad/#checklist-de-revisión-del-flujo-de-pago) |
| Fecha del informe | Pendiente |
| Veredicto | Pendiente |

## Alcance

Dentro: el camino de un pago desde el desafío `402` hasta la orden en Shopify,
la verificación en Stellar RPC y Horizon, la idempotencia, los topes por orden
y por día, el manejo de `payment_unknown`, el aislamiento entre tiendas, los
secretos y los logs, tal como están en el commit revisado.

Fuera: la wallet y el agente de la persona compradora, la seguridad de Shopify
y del facilitador x402, y la infraestructura del proveedor de despliegue.

El código de `stellar:pubnet` y del kill-switch (ítems P7 y P16) ya está en el
commit revisado y entra en el alcance. Está apagado: ninguna tienda ha estado
en pubnet y no se ha hecho ningún pago en mainnet, así que esos dos ítems se
revisan sobre el código y sus pruebas, no sobre un pago real.

Quien revisa puede ampliar o reducir este alcance; si lo hace, lo dice aquí.

## Resultado por ítem

Resultado: **conforme**, **conforme con observaciones**, **no conforme** o
**no revisado**. La columna "Estado declarado" es lo que el equipo afirma en
el checklist; el resultado es del revisor.

| # | Área | Estado declarado | Resultado | Observación |
| --- | --- | --- | --- | --- |
| P1 | Verificación en RPC y Horizon antes de completar | Se cumple con límites | Pendiente | |
| P2 | Un hash liquida un solo quote | No se cumple | Pendiente | |
| P3 | Lo liquidado coincide con el quote | Se cumple con límites | Pendiente | |
| P4 | Hash de otra red, inexistente, con otro monto o visto por una sola fuente | Se cumple con límites | Pendiente | |
| P5 | Idempotencia por quote y reintento concurrente | Se cumple con límites | Pendiente | |
| P6 | Topes por orden y por día antes del draft | Se cumple con límites | Pendiente | |
| P7 | Kill-switch de pubnet | Se cumple con límites; nunca ejecutado contra pubnet | Pendiente | |
| P8 | Detener una tienda (`merchant disable`) | Se cumple con límites | Pendiente | |
| P9 | `payment_unknown` y worker de conciliación | Se cumple con límites | Pendiente | |
| P10 | Secretos | Se cumple con límites | Pendiente | |
| P11 | Logs y retención | Se cumple con límites | Pendiente | |
| P12 | Aislamiento entre tiendas por clave de agente | Se cumple con límites | Pendiente | |
| P13 | Cada quote se paga a la dirección de su tienda | Se cumple con límites | Pendiente | |
| P14 | Errores `500` sin texto interno | Se cumple; sin prueba automática | Pendiente | |
| P15 | Preflight de protocolo | Se cumple con límites | Pendiente | |
| P16 | Red por tienda y por quote; pubnet apagado, con tres cerrojos y topes duros | Se cumple con límites; nunca ejecutado contra pubnet | Pendiente | |

## Hallazgos fuera del checklist

Lo que el revisor encuentre y no corresponda a ningún ítem. Pendiente.

## Veredicto

Uno de: **aprobado**, **aprobado con observaciones** o **no aprobado**, con
las condiciones que el revisor ponga antes de un pago en mainnet. Pendiente.

## Respuesta del equipo

Cada observación recibe aquí su respuesta: corregida (con enlace al cambio),
aceptada como riesgo (con el motivo) o en discusión. Pendiente.
