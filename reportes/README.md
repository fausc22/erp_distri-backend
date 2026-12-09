# Reportes financieros v2

Servicio exclusivo de `/finanzas/reportes`. No modifica el circuito de ventas ni los endpoints previos. No requiere migraciones ni escrituras sobre datos de negocio.

## Contrato

- `GET /finanzas/reportes-v2?desde=YYYY-MM-DD&hasta=YYYY-MM-DD`: exige gerente; rechaza otros filtros para evitar egresos globales contra ventas parciales. Máximo seis años.
- `GET /finanzas/reportes-v2/:snapshotId/pdf`: exige el mismo usuario gerente que creó la versión. No recibe importes del navegador ni vuelve a calcular datos. Versión inexistente, expirada o ajena: HTTP 410.
- Dinero: cadenas decimales de dos posiciones. Cálculos internos con `BigInt` en centavos. Cantidades de BD en décimos, agrupadas por producto/unidad.
- `resumen.total = normal + flete + pendiente`. Una clasificación pendiente conserva el documento y su importe. Cantidad pendiente determina la integridad, incluso si sus importes se compensan a cero.
- Una fila por cabecera; factura y ND suman, NC resta. Estado Facturada; tipos FACTURA, NOTA_DEBITO y NOTA_CREDITO. Estado/tipo se normalizan. Fecha fiscal con fallback a fecha comercial.
- Importes finales de `ventas.total`, neto e IVA guardados. No se reconstruyen desde precio × cantidad. La diferencia contra líneas se muestra sin distribuirla artificialmente.
- Flete: toda factura que contiene una línea FLETE, incluidas mixtas. Las notas sin línea FLETE heredan la clasificación del documento referenciado si su detalle es identificable. Si no se puede determinar, quedan pendientes. No se clasifica por vendedor; un vendedor distinto de Martín genera control.
- Vendedor: ID; notas con referencia se imputan al vendedor de esa referencia. Notas sin referencia conservan emisor y generan alerta. Nombres se muestran como etiquetas.
- Ticket: solo facturas, promedio final. ND/NC tienen conteos propios. No se mezclan denominadores.
- Agregados de todas las ciudades/productos, sin LIMIT. Participaciones sobre facturación neta global; si no es positiva, no disponibles. Devoluciones no se descartan.
- Comparación con período anterior de igual cantidad de días. Si el período seleccionado aún no cerró en Argentina, no se afirma diferencia/porcentaje comparable.
- Saldos reales: `null` (no hay saldo inicial certificado). `resultado.ganancia` solo se informa cuando hay utilidad total verificable (ver "Rentabilidad"); si no, es `null` con explicación. Diferencia de facturación menos compras/gastos y variación de caja se nombran explícitamente y no son utilidad.
- Compras elegibles Registrada/Confirmada. Transferencias de fondos separadas de ingresos/egresos externos.
- Conciliación reproduce criterios de los listados actuales sin cambiarlos: A/B fiscal para IVA; base comercial subtotal A/B y total otras letras por fecha comercial, estado Facturada/Facturado y vendedor referenciado para notas. Incluye indicadores booleanos de pertenencia para distinguir cero de exclusión.

## Rentabilidad (`rentabilidad` en la respuesta; módulo puro `costing.js`)

Cruza cada línea de venta con el costo de las compras a proveedores, sin tocar `ventas`/`ventas_cont`. Todo en el mismo snapshot consistente.

- Ingreso: `neto` de la línea (sin IVA, importe guardado). Costo: cantidad × costo neto unitario, en centavos enteros, redondeo half-away-from-zero.
- Fuente del costo, por línea (`costo_fuente`), en este orden:
  1. `COMPRA`: último `compras_cont.costo` de una compra Registrada/Confirmada (la Anulada se ignora) del producto con fecha (día) anterior o igual a la fecha de reporte del comprobante. Mismo día: gana la compra más nueva. Un costo 0 en una compra se ignora y se usa la anterior. Es el único costo "verificado".
  2. `FICHA`: sin compra previa, costo actual de `productos.costo` (> 0). Siempre marcado como estimación.
  3. `SIN_COSTO`: sin compra previa y costo de ficha 0/ausente, o línea sin producto.
  Nunca se usa el 25 % automático.
- `NO_ATRIBUIBLE` (visible, fuera del margen): líneas FLETE, notas de débito, notas de crédito sin factura de referencia y comprobantes pendientes de clasificar. Una factura mixta costea sus líneas de producto y deja la línea FLETE como no atribuible.
- Nota de crédito con factura de referencia: se costea con la fecha de la factura original (mismo costo) y cantidad/ingreso negativos, de modo que revierte la ganancia de esa factura. Si la factura original es anterior al período, igual se usa su fecha (`referencia_fecha_fiscal`).
- Descuentos y redondeos de cabecera (`ajuste_cabeceras`, con IVA) no se distribuyen a productos: se informan aparte y el margen por producto puede estar sobreestimado si son descuentos.
- Cobertura: porcentaje de importe, líneas y unidades verificadas / estimadas / sin costo, sobre lo atribuible a productos.
- Resultado: `ganancia_bruta_verificada` (solo COMPRA), `ganancia_bruta_con_estimacion`, gastos operativos del período (agrupados por categoría = `gastos.descripcion`) y resultado parcial tras gastos. Las compras de mercadería NO se restan como gasto (su costo ya está en el margen).
- `utilidad_total` (y `resultado.ganancia`) es `null` salvo que TODO lo atribuible esté verificado por compras, no existan importes no atribuibles y no haya ajustes de cabecera. Mientras la cobertura sea incompleta la interfaz y el PDF muestran "Resultado parcial".
- Por producto: `neto_verificado`, `ganancia_verificada`, `margen_verificado`, `neto_estimado`, `ganancia_estimada`, `margen_estimado`, `neto_sin_costo`, `fuente_costo` (COMPRA, FICHA, MIXTO, SIN_COSTO, NO_ATRIBUIBLE). Por línea: `costo_fuente`, `costo_unitario`, `costo_total`, `ganancia`, `compra_costo_id`, `compra_costo_fecha`, `compra_costo_proveedor`.
- No hay backfill: sin compras cargadas para una fecha, el sistema declara estimado o sin costo; no reconstruye historia. La cobertura crece a medida que se registran compras (ver `M020_compras_costos.sql` para los índices de apoyo).
- Pruebas: `tests/reportesV2.rentabilidad.test.js` (reglas) y el caso MySQL de `tests/reportesV2.mysql.test.js` (consultas contra la BD aislada).

## Arquitectura

`costing.js`: costeo y cobertura de rentabilidad, puro. `repository.js`: una conexión InnoDB, REPEATABLE READ, transacción READ ONLY con snapshot consistente; día final completo. Consultas parametrizadas. `buildReport.js`: transformación pura e invariantes de cierre. `money.js`: precisión exacta. `controller.js`: autorización a través de rutas, HTTP y coordinación. `snapshots.js`: almacenamiento temporal por propietario. `pdf.js`: HTML escapado y Chromium sin acceso a recursos externos. Frontend independiente en `FinancialReportsV2.jsx`, dentro de la ruta existente.

El corte registrado es el inicio de la lectura consistente. La conciliación aritmética no certifica autorización fiscal ni ausencia de errores en la fuente. Diferencias de cabecera/líneas de hasta $1 se marcan informativas, sin redondear ni eliminarlas; las restantes se priorizan para revisión. El PDF muestra hasta 50 excepciones y 10 ciudades/productos, con límites explícitos; los totales y la pantalla son completos.

## Memoria y operación

Snapshots: 30 minutos, máximo 50 entradas y 64 MiB de JSON. Las entradas antiguas pueden desalojarse antes por capacidad. Reiniciar backend invalida versiones. UI recibe 410, pide nueva lectura y solicita revisar el nuevo corte antes de volver a descargar.

El despliegue actual configura una instancia en `ecosystem.config.mjs`. Este store es por proceso: antes de escalar a varias instancias se requiere afinidad de sesión o store compartido. No copiar archivos de snapshot al navegador ni aceptar datos financieros enviados por el cliente para renderizar PDFs.

No se agregó dependencia productiva: mysql2, Puppeteer y componentes UI ya existían. Chromium puede configurarse con PUPPETEER_EXECUTABLE_PATH; se detectan rutas habituales. No se agregó índice: EXPLAIN y tiempos de la copia existente no lo justificaron para su volumen.

## Activación y reversión

1. Publicar backend con las nuevas rutas conservando todas las anteriores.
2. Construir/publicar frontend con `NEXT_PUBLIC_REPORTES_V2` ausente o `true`.
3. Revisar períodos cerrados y período actual, pendientes, conciliación A/B/comercial, detalles y descarga PDF contra datos vigentes.
4. Reversión de interfaz: `NEXT_PUBLIC_REPORTES_V2=false` y reconstruir/publicar frontend. No requiere rollback de BD. La vista anterior conserva sus limitaciones conocidas; usar reversión solo como contingencia.

La implementación local no publica cambios automáticamente. Validación final del 02/11/2026: DATA_NOV2026.sql con datos reales, 6.099 comprobantes en 17 meses (julio de 2025 a noviembre de 2026), conciliados con SQL independiente por importe y clasificación, libro IVA, listado comercial, compras, gastos y caja. Octubre conserva una NC sin referencia (ID 6105, 0004-00020, -$8.585) como pendiente; no se alteró el documento de origen. Noviembre parcial suma $4.791.880, sin fletes ni pendientes en la copia. Evidencia agregada en VALIDACION_NOV2026.md, junto a este archivo.

## Pruebas

Desde backend:

```sh
npm run test:reportes
REPORTES_TEST_SOCKET=/tmp/erp-reportes-mysql/mysql.sock REPORTES_PDF_TEST=1 npm run test:reportes
REPORTES_UI_URL=http://127.0.0.1:3107 npm run test:reportes-ui
REPORTES_COPY_DATABASE=erp_reportes_nov2026 REPORTES_TEST_SOCKET=/tmp/erp-reportes-mysql/mysql.sock node tests/reportesV2.copy-check.js
```

Las pruebas de MySQL exigen una instancia desechable con socket bajo `/tmp/erp-reportes-mysql/` y BD `erp_reportes_test` creada desde DB_NOV2026.sql. Borran únicamente los fixtures de esa BD explícita. No cargan .env. La conciliación hace solo lecturas y acepta únicamente `erp_reportes_copy` (histórico) o `erp_reportes_nov2026` (exportación actual), mediante REPORTES_COPY_DATABASE. Recorre todos los meses con comprobantes y rechaza copias vacías. No apuntar estas bases a un servidor compartido.

Las pruebas UI requieren Next local, por ejemplo `NEXT_PUBLIC_API_URL=http://127.0.0.1:3199 next dev -p 3107`. Interceptan toda petición externa; los datos de pantalla son sintéticos. La integración MySQL/HTTP/PDF prueba que una modificación posterior a la consulta no modifica las cifras del PDF.

La suite general termina correctamente con DOTENV_CONFIG_PATH=/dev/null DB_HOST vacío y SKIP_PDF_GENERATE=1. Se corrigió exclusivamente el test de orden estable para tolerar saltos de línea SQL, sin modificar finanzasService.js. Dos comprobaciones heredadas que requieren DB_HOST omiten consultas para evitar una conexión configurada; el nuevo servicio sí se prueba en MySQL aislado. El PDF heredado se omite; el PDF nuevo se renderiza realmente.
