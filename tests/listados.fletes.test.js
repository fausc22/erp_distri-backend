const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  resolverPeriodoFletes,
  armarListadoFletes
} = require('../listados/fletes');

test('septiembre a noviembre cierra el 30 de noviembre', () => {
  const periodo = resolverPeriodoFletes({
    mesDesde: 9,
    anioDesde: 2026,
    mesHasta: 11,
    anioHasta: 2026
  });

  assert.equal(periodo.desde, '2026-09-01');
  assert.equal(periodo.hasta, '2026-11-30');
  assert.equal(periodo.periodoTexto, '1/9/2026 al 30/11/2026');
  assert.deepEqual(periodo.meses.map((m) => m.clave), ['2026-09', '2026-10', '2026-11']);
});

test('mes y anio junto con el rango no achican el período al primer mes', () => {
  const periodo = resolverPeriodoFletes({
    mes: 9,
    anio: 2026,
    mesDesde: 9,
    anioDesde: 2026,
    mesHasta: 11,
    anioHasta: 2026
  });
  assert.equal(periodo.desde, '2026-09-01');
  assert.equal(periodo.hasta, '2026-11-30');
  assert.equal(periodo.meses.length, 3);
});

test('un solo mes sigue aceptando mes y anio', () => {
  const periodo = resolverPeriodoFletes({ mes: '10', anio: '2026' });
  assert.equal(periodo.desde, '2026-10-01');
  assert.equal(periodo.hasta, '2026-10-31');
  assert.equal(periodo.periodoTexto, 'Octubre 2026');
  assert.equal(periodo.meses.length, 1);
});

test('rechaza un rango invertido o mayor a 12 meses', () => {
  assert.equal(
    resolverPeriodoFletes({ mesDesde: 11, anioDesde: 2026, mesHasta: 9, anioHasta: 2026 }).error,
    'El mes final es anterior al mes inicial'
  );
  assert.match(
    resolverPeriodoFletes({ mesDesde: 9, anioDesde: 2025, mesHasta: 9, anioHasta: 2026 }).error,
    /12 meses/
  );
});

test('arma el detalle por línea, resta la nota de crédito y totaliza por mes y en general', () => {
  const periodo = resolverPeriodoFletes({
    mesDesde: 9,
    anioDesde: 2026,
    mesHasta: 11,
    anioHasta: 2026
  });

  const base = { tipo_f: 'A', tipo_doc: 'FACTURA', cliente_cuit: '20-1', cantidad: 1 };
  const listado = armarListadoFletes([
    { ...base, venta_id: 2, fecha: '2026-09-15', periodo: '2026-09', numero_factura: 'A 0004-00000020',
      tipo_doc: 'NOTA_CREDITO', cliente_nombre: 'Cliente NC', producto_nombre: 'FLETE DEVUELTO', subtotal: '100.50', iva: '21.11' },
    { ...base, venta_id: 1, fecha: '2026-09-15', periodo: '2026-09', numero_factura: 'A 0004-00000010',
      cliente_nombre: 'Cliente Dos Lineas', producto_nombre: 'FLETE A ROSARIO', subtotal: '600.00', iva: '126.00' },
    { ...base, venta_id: 1, fecha: '2026-09-15', periodo: '2026-09', numero_factura: 'A 0004-00000010',
      cliente_nombre: 'Cliente Dos Lineas', producto_nombre: 'FLETE  A   SANTA FE', subtotal: '400.00', iva: '84.00' },
    { ...base, venta_id: 3, fecha: '2026-11-02', periodo: '2026-11', numero_factura: 'B 0004-00000001',
      tipo_f: 'B', cliente_nombre: 'Cliente Nov', producto_nombre: 'FLETE DE HACIENDA', subtotal: '50.00', iva: '0.00' }
  ], periodo);

  assert.equal(listado.multiple, true);
  // septiembre: 2 comprobantes (la factura tiene 2 líneas), octubre vacío, noviembre 1
  assert.deepEqual(listado.meses.map((m) => m.cantidad), [2, 0, 1]);
  assert.equal(listado.meses[1].total, 0);
  assert.equal(listado.meses[1].lineas.length, 0);

  // el orden de las líneas de una misma factura se conserva y el detalle queda limpio
  assert.deepEqual(
    listado.meses[0].lineas.map((l) => l.producto),
    ['FLETE A ROSARIO', 'FLETE A SANTA FE', 'FLETE DEVUELTO']
  );
  assert.equal(listado.meses[0].lineas[2].total, -12161);
  assert.equal(listado.meses[0].total, 60000 + 40000 + 12600 + 8400 - 12161);
  assert.equal(listado.cantidadComprobantes, 3);
  assert.equal(listado.neto, 60000 + 40000 - 10050 + 5000);
  assert.equal(listado.total, listado.meses.reduce((acc, m) => acc + m.total, 0));
});

test('con un solo mes no es múltiple', () => {
  const periodo = resolverPeriodoFletes({ mesDesde: 10, anioDesde: 2026, mesHasta: 10, anioHasta: 2026 });
  assert.equal(armarListadoFletes([], periodo).multiple, false);
});

test('avisa cuando la base termina antes del fin de un período ya cerrado', () => {
  const { avisoDatosIncompletos } = require('../listados/fletes');
  const periodo = resolverPeriodoFletes({ mesDesde: 9, anioDesde: 2026, mesHasta: 11, anioHasta: 2026 });

  assert.match(avisoDatosIncompletos('2026-09-02', periodo, '2026-12-07'), /hasta el 2\/9\/2026/);
  assert.equal(avisoDatosIncompletos('2026-11-30', periodo, '2026-12-07'), '');
  assert.equal(avisoDatosIncompletos('2026-12-05', periodo, '2026-12-07'), '');
  // Período en curso: no es un dato faltante, todavía no terminó
  assert.equal(avisoDatosIncompletos('2026-09-02', periodo, '2026-11-10'), '');
  assert.match(avisoDatosIncompletos('', periodo, '2026-12-07'), /no tiene ventas/);
});
