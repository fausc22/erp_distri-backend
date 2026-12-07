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

test('arma el resumen por mes, resta la nota de crédito y marca la factura mixta', () => {
  const periodo = resolverPeriodoFletes({
    mesDesde: 9,
    anioDesde: 2026,
    mesHasta: 11,
    anioHasta: 2026
  });

  const listado = armarListadoFletes([
    {
      venta_id: 2,
      fecha: '2026-09-15',
      periodo: '2026-09',
      numero_factura: 'A 0004-00000020',
      tipo_f: 'A',
      tipo_doc: 'NOTA_CREDITO',
      cliente_nombre: 'Cliente NC',
      cliente_cuit: '20-1',
      neto: '100.50',
      iva: '21.11',
      lineas_otras: 0
    },
    {
      venta_id: 1,
      fecha: '2026-09-15',
      periodo: '2026-09',
      numero_factura: 'A 0004-00000010',
      tipo_f: 'A',
      tipo_doc: 'FACTURA',
      cliente_nombre: 'Cliente Mixto',
      cliente_cuit: '20-2',
      neto: '1000.00',
      iva: '210.00',
      lineas_otras: 3
    },
    {
      venta_id: 3,
      fecha: '2026-11-02',
      periodo: '2026-11',
      numero_factura: 'B 0004-00000001',
      tipo_f: 'B',
      tipo_doc: 'FACTURA',
      cliente_nombre: 'Cliente Nov',
      cliente_cuit: '20-3',
      neto: '50.00',
      iva: '0.00',
      lineas_otras: 0
    }
  ], periodo);

  assert.equal(listado.meses[0].cantidad, 2);
  assert.equal(listado.meses[1].cantidad, 0);
  assert.equal(listado.meses[1].total, 0);
  assert.equal(listado.meses[2].cantidad, 1);

  assert.deepEqual(
    listado.meses[0].comprobantes.map((c) => c.numero),
    ['A 0004-00000010', 'A 0004-00000020']
  );
  assert.equal(listado.meses[0].comprobantes[0].mixta, true);
  assert.equal(listado.meses[0].comprobantes[0].total, 121000);
  assert.equal(listado.meses[0].comprobantes[1].total, -12161);
  assert.equal(listado.meses[0].total, 121000 - 12161);
  assert.equal(listado.cantidadComprobantes, 3);
  assert.equal(listado.total, 121000 - 12161 + 5000);
  assert.equal(listado.hayMixtas, true);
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
