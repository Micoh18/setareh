---
title: Segunda revisión · corrección de P2
description: Revisión corta de la corrección que el revisor puso como condición antes de un pago en la red principal.
---

**Estado: pendiente de revisión.** Sin esta revisión no hay pagos en
`stellar:pubnet`.

La [primera revisión](/seguridad/revision-d4/) terminó en "no aprobado" con una
condición principal: cerrar P2 y **tenerlo revisado** antes del canario. P2 se
corrigió el 3 de diciembre de 2026, pero nadie ajeno al equipo ha mirado la
corrección. Esta página es para eso. Toma unos 15 minutos.

## Qué se revisa

Una sola afirmación: **una transacción de Stellar sólo puede liquidar una
cotización.** No se vuelven a revisar los otros 15 ítems.

| Campo | Valor |
| --- | --- |
| Commit a revisar | [`d7cb232`](https://github.com/Micoh18/setareh/tree/d7cb232) (merge del [PR #38](https://github.com/Micoh18/setareh/pull/38)) |
| Cambio | Commits [`d7e31d7`](https://github.com/Micoh18/setareh/commit/d7e31d7898e551ae97686ff6c5eed56ecb9d85d0) y [`de08e57`](https://github.com/Micoh18/setareh/commit/de08e57) |
| Ficha | [P2 en el checklist](/seguridad/#p2--un-hash-liquida-un-solo-quote) |

## Cómo comprobarlo

```sh
git clone https://github.com/Micoh18/setareh && cd setareh && git checkout d7cb232
cd backend && npm ci
node --import tsx --test --test-name-pattern="already settled one quote" src/payment-safety.test.ts
npm run audit:prod
```

1. Leer el cambio del PR #38: `recordSettlement` rechaza un hash que ya
   pertenece a otra cotización, que queda en `manual_review`, sin orden.
2. La prueba de arriba repite el caso que el revisor reprodujo: dos
   cotizaciones del mismo monto y un facilitador que informa el mismo hash.
   Tiene que pasar, y la segunda cotización no debe crear orden.
3. `npm run audit:prod` tiene que terminar sin avisos.

## Resultado

Lo llena quien revisa. El equipo no edita esta tabla.

| Pregunta | Sí / No | Observación |
| --- | --- | --- |
| ¿Un mismo hash ya no puede liquidar dos cotizaciones? | | |
| ¿La prueba reproduce el caso original y pasa? | | |
| ¿`npm run audit:prod` queda en verde? | | |

| Campo | Valor |
| --- | --- |
| Revisor | |
| Fecha | |
| Veredicto | Aprobado / Aprobado con observaciones / No aprobado |

## Si quieres mirar más

No es parte de esta revisión, pero el código que está desplegado ya no es el
del commit de arriba. El 10 de diciembre se corrigieron las observaciones que
dejaste como aceptables (pagador y fecha de la transferencia, dirección de
cobro fija en el quote, tope diario al pagar, vencimiento de claves). Están
listadas con sus pruebas en
[Cambios posteriores al commit revisado](/seguridad/#cambios-posteriores-al-commit-revisado).
Si prefieres revisar P2 sobre el `main` actual en vez de `d7cb232`, dilo en
el resultado y anota el commit.

## Qué autoriza un veredicto favorable

Sólo el [ensayo en la red principal](/seguridad/revision-d4/#antes-del-primer-pago-en-la-red-principal)
y, si sale bien, tres pagos de prueba con tope de 5 USDC por orden y 20 por
día. No autoriza subir los topes: para eso quedan abiertos
[tres riesgos](/seguridad/revision-d4/#antes-de-subir-los-topes) que esta
revisión no cubre.
