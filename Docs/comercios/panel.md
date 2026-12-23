---
title: Panel de la tienda nativa
description: Cómo entra la persona dueña de una tienda nativa a su panel, qué puede hacer ahí y qué promesas de seguridad cumple.
---

Una tienda nativa guarda su catálogo, su stock y sus pedidos dentro de Setareh.
Quien la administra trabaja en el navegador, en `/panel`: no necesita terminal
ni armar un CSV a mano. Las tiendas Shopify no usan este panel.

## Cómo se entra

No hay contraseña. Se entra con un enlace de un solo uso que entrega la
operación de Setareh por un canal privado:

1. **Primera vez.** `npm run merchant -- setup-link <id>` emite el enlace de
   configuración. Al guardar el formulario de `/setup`, el navegador queda
   dentro del panel.
2. **Después.** `npm run merchant -- panel-link <id>` emite un enlace de
   entrada que dura 60 minutos (`--minutes N`, máximo 1440). Abrirlo muestra
   una página con un botón; sólo al apretarlo se gasta el enlace y se abre la
   sesión. Un enlace nuevo anula los anteriores sin usar.
3. **Cerrar todo.** `npm run merchant -- panel-link <id> --revoke <id>` termina
   todas las sesiones de la tienda y anula los enlaces sin usar. Úsalo si un
   enlace se envió a la persona equivocada o si cambia quien administra.

La sesión termina sola a las 12 horas sin uso y, en cualquier caso, a los 7
días. La cuenta que recibe los pagos y los topes **no** se cambian desde el
panel: requieren un enlace de configuración nuevo.

## Qué se puede hacer

| Página | Para qué |
| --- | --- |
| `/panel` | Estado de la tienda, red (pruebas o dinero real), cuenta de pagos abreviada, topes, productos activos, aviso si el catálogo lleva más de 14 días sin actualizarse y últimos pedidos. |
| `/panel/catalogo` | Buscar, cambiar precio, stock («sin control de stock» incluido) y estado (activo, pausado) de cada variante; agregar un producto; quitar una variante. Una variante con pedidos no se borra: se archiva. |
| `/panel/catalogo/importar` | Subir el archivo que exporta la tienda actual. |
| `/panel/pedidos` | Pedidos pagados, del más nuevo al más antiguo; detalle con productos, total, pago en USDC, transacción en un explorador público y datos de despacho; marcar «despachado» con una nota de seguimiento. Los pedidos de prueba se marcan «PRUEBA · NO DESPACHAR» y no se pueden despachar. |

## Importar el catálogo

Se aceptan tres formatos, reconocidos por la fila de encabezados:

- **Shopify:** el CSV de «Exportar productos» (nombres de columna actuales y
  los anteriores).
- **WooCommerce:** el CSV del exportador de productos (encabezados en inglés o
  en español; separador coma, punto y coma o tabulador).
- **Plantilla de Setareh:** `sku,product,variant,price_clp,stock,policy,image_url,status`,
  que se descarga desde la misma página. El catálogo actual también se puede
  descargar en este formato.

El archivo se lee en el navegador y se envía como texto (o se pega su
contenido); límite de 2 MB y 5.000 filas. Antes de guardar nada se muestra una
vista previa: qué se crea, qué cambia (antes → después), qué queda igual y qué
filas tienen un error, con el motivo. Reglas:

- Los precios son pesos chilenos enteros. Si el archivo trae decimales reales,
  puntos de miles u otra moneda evidente, se rechaza completo con un mensaje.
- Una variante sin SKU recibe uno estable, derivado de sus datos, y la vista
  previa lo dice.
- Por defecto **se conserva el stock actual** de lo que ya existe; reemplazarlo
  con el del archivo es una opción explícita. Lo nuevo toma el stock del
  archivo.
- Lo que no viene en el archivo no se toca, salvo que se marque la opción de
  pausarlo.
- Al confirmar se aplica exactamente lo que mostró la vista previa, de una vez.
  Si el catálogo cambió entre medio, no se escribe nada y se muestra una vista
  previa recalculada. La vista previa vence a los 30 minutos.

La misma regla de stock vale para la terminal:
`npm run catalog -- import <id> --file x.csv [--stock keep|replace]`, con
`keep` por defecto.

## Promesas de seguridad

- La cookie de sesión es `HttpOnly`, `SameSite=Lax`, limitada a `/panel` y
  `Secure` fuera de `localhost`. En la base sólo se guarda el hash del
  identificador de sesión y del enlace.
- Todo formulario lleva un token CSRF propio de la sesión, y se rechazan los
  envíos que el navegador declara de otro sitio.
- Una sesión sólo ve y cambia filas de su tienda; un identificador de otra
  tienda responde igual que uno inexistente.
- Todas las respuestas llevan `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` y una política de
  contenido que sólo admite el estilo y el script propios de esa respuesta. El
  panel no carga nada externo.
- Abrir enlaces de entrada está limitado por dirección IP
  (`SETAREH_PANEL_LOGIN_ATTEMPTS_PER_HOUR`).
- Los logs registran eventos `panel.*` con el identificador de la tienda;
  nunca enlaces, sesiones, contenido de archivos ni datos de compradores.
- Los datos de la persona compradora se muestran sólo mientras existan: tras
  la purga de [retención](/operaciones/logs-y-retencion/) el pedido dice
  «Datos eliminados».
