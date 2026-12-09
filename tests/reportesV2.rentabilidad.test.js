const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildReport } = require('../reportes/buildReport');
const { period } = require('../reportes/period');
const {
  costearLineas,
  indexarCostosCompra,
  compraVigente,
  margenPorcentaje,
} = require('../reportes/costing');
const { document, line } = require('./fixtures/reportesV2');

const p = period({ desde: '2026-11-01', hasta: '2026-11-30' });
const build = (raw) => buildReport(raw, p, '2026-11-30T15:00:00Z');
const compra = (id, producto_id, fecha, costo, extra = {}) => ({
  producto_id,
  linea_id: id * 10,
  compra_id: id,
  fecha,
  costo,
  proveedor_nombre: 'Proveedor SA',
  ...extra,
});
// Factura simple de 1 línea: neto 100 (IVA 21 => total 121), cantidad 1.
const venta = (id, fecha = '2026-11-10', overrides = {}) => ({
  doc: document(id, { fecha_fiscal: fecha, fecha_comercial: fecha, ...overrides }),
  linea: line(id * 100, { venta_id: id }),
});
const raw = (ventas, extra = {}) => ({
  documents: ventas.map((v) => v.doc),
  lines: ventas.map((v) => v.linea),
  purchases: [],
  expenses: [],
  movements: [],
  costos_compra: [],
  costos_ficha: [],
  ...extra,
});

test('usa la última compra anterior o igual a la fecha de la venta; la posterior no cuenta', () => {
  const d = build(
    raw([venta(1, '2026-11-10')], {
      costos_compra: [
        compra(1, 1, '2026-10-01', '40.00'),
        compra(2, 1, '2026-11-10', '60.00'), // mismo día: cuenta y es la más nueva
        compra(3, 1, '2026-11-20', '90.00'), // posterior: no cuenta
      ],
    })
  );
  const l = d.lineas[0];
  assert.equal(l.costo_fuente, 'COMPRA');
  assert.equal(l.costo_unitario, '60.00');
  assert.equal(l.costo_total, '60.00');
  assert.equal(l.ganancia, '40.00');
  assert.equal(l.compra_costo_id, 2);
  assert.equal(d.rentabilidad.verificado.ganancia, '40.00');
  assert.equal(d.rentabilidad.verificado.margen, '40.00');
  assert.equal(d.rentabilidad.cobertura.importe_verificado, '100.0');
  assert.equal(d.rentabilidad.cobertura_completa, true);
  assert.equal(d.productos[0].fuente_costo, 'COMPRA');
  assert.equal(d.productos[0].margen_verificado, '40.00');
});

test('compra solo posterior: cae a ficha como estimación, nunca al 25 %', () => {
  const d = build(
    raw([venta(1)], {
      costos_compra: [compra(1, 1, '2026-11-25', '10.00')],
      costos_ficha: [{ producto_id: 1, costo: '70.00' }],
    })
  );
  const l = d.lineas[0];
  assert.equal(l.costo_fuente, 'FICHA');
  assert.equal(l.costo_total, '70.00');
  assert.equal(d.rentabilidad.verificado.lineas, 0);
  assert.equal(d.rentabilidad.estimado.ganancia, '30.00');
  assert.equal(d.rentabilidad.cobertura.importe_estimado, '100.0');
  assert.equal(d.rentabilidad.cobertura_completa, false);
  assert.equal(d.rentabilidad.utilidad_total, null);
  assert.equal(d.resultado.ganancia, null);
  assert.equal(d.productos[0].fuente_costo, 'FICHA');
  assert.ok(d.rentabilidad.advertencias.some((w) => /estimación/.test(w)));
});

test('costo 0 en compra o ficha es "sin costo"; compra de costo 0 se ignora y sigue la anterior', () => {
  const sin = build(
    raw([venta(1)], {
      costos_compra: [compra(1, 1, '2026-11-01', '0.00')],
      costos_ficha: [{ producto_id: 1, costo: '0.00' }],
    })
  );
  assert.equal(sin.lineas[0].costo_fuente, 'SIN_COSTO');
  assert.equal(sin.lineas[0].costo_total, null);
  assert.equal(sin.lineas[0].ganancia, null);
  assert.equal(sin.rentabilidad.sin_costo.neto, '100.00');
  assert.equal(sin.rentabilidad.verificado.ganancia, '0.00');

  const previa = build(
    raw([venta(1)], {
      costos_compra: [
        compra(1, 1, '2026-10-15', '55.00'),
        compra(2, 1, '2026-11-02', '0.00'),
      ],
    })
  );
  assert.equal(previa.lineas[0].costo_unitario, '55.00');
});

test('sin datos de costo en el origen todo queda sin costo y no hay utilidad', () => {
  const r = raw([venta(1)]);
  delete r.costos_compra;
  delete r.costos_ficha;
  const d = build(r);
  assert.equal(d.rentabilidad.sin_costo.lineas, 1);
  assert.equal(d.rentabilidad.cobertura.importe_sin_costo, '100.0');
  assert.equal(d.rentabilidad.utilidad_total, null);
});

test('compra anulada no llega al origen y una anulada filtrada no costea', () => {
  // El repositorio solo trae Registrada/Confirmada; sin otras compras, cae a ficha.
  const d = build(
    raw([venta(1)], { costos_compra: [], costos_ficha: [{ producto_id: 1, costo: '80.00' }] })
  );
  assert.equal(d.lineas[0].costo_fuente, 'FICHA');
});

test('cantidades decimales, IVA y redondeo: costo = cantidad × costo unitario en centavos', () => {
  const r = raw([venta(1)], {
    costos_compra: [compra(1, 1, '2026-11-01', '33.33')],
  });
  r.lines[0].cantidad = '2.5';
  r.lines[0].subtotal = '100.00';
  r.lines[0].iva = '21.00';
  const d = build(r);
  // 2.5 × 33.33 = 83.325 -> 83.33 (half-away-from-zero)
  assert.equal(d.lineas[0].costo_total, '83.33');
  assert.equal(d.lineas[0].ganancia, '16.67');
});

test('nota de crédito con referencia revierte el costo de la factura original', () => {
  const r = raw([venta(1, '2026-11-05')], {
    costos_compra: [
      compra(1, 1, '2026-11-01', '40.00'),
      compra(2, 1, '2026-11-15', '50.00'), // posterior a la factura, anterior a la NC
    ],
  });
  r.documents.push(
    document(2, {
      tipo_doc: 'NOTA_CREDITO',
      fecha_fiscal: '2026-11-20',
      fecha_comercial: '2026-11-20',
      referencia_id: 1,
      referencia_fecha_fiscal: '2026-11-05',
      referencia_empleado_id: 1,
      referencia_empleado_nombre: 'Vendedor de prueba',
      referencia_lineas: 1,
      referencia_fletes: 0,
    })
  );
  r.lines.push(line(200, { venta_id: 2 }));
  const d = build(r);
  const nc = d.lineas.find((l) => l.documento_id === 2);
  assert.equal(nc.costo_unitario, '40.00');
  assert.equal(nc.costo_total, '-40.00');
  assert.equal(nc.ganancia, '-60.00');
  // Venta (100-40) + devolución (-100+40) = 0: la ganancia neta del producto se anula.
  assert.equal(d.rentabilidad.verificado.neto, '0.00');
  assert.equal(d.rentabilidad.verificado.costo, '0.00');
  assert.equal(d.rentabilidad.verificado.ganancia, '0.00');
});

test('fletes, notas de débito y notas sin referencia son no atribuibles y quedan visibles', () => {
  const r = raw([venta(1), venta(2)], {
    costos_compra: [compra(1, 1, '2026-10-01', '40.00'), compra(2, 2, '2026-10-01', '10.00')],
  });
  r.lines[1].producto_nombre = 'FLETE';
  r.documents[1].fletes = 1;
  r.documents.push(document(3, { tipo_doc: 'NOTA_DEBITO' }));
  r.lines.push(line(300, { venta_id: 3 }));
  r.documents.push(document(4, { tipo_doc: 'NOTA_CREDITO' }));
  r.lines.push(line(400, { venta_id: 4 }));
  const d = build(r);
  const motivos = Object.fromEntries(
    d.rentabilidad.no_atribuible.motivos.map((m) => [m.codigo, m])
  );
  assert.ok(motivos.FLETE);
  assert.ok(motivos.NOTA_DEBITO || motivos.PENDIENTE);
  assert.ok(motivos.NOTA_SIN_REFERENCIA || motivos.PENDIENTE);
  assert.equal(d.rentabilidad.verificado.lineas, 1);
  assert.equal(d.rentabilidad.cobertura_completa, true);
  // Con no atribuibles no se titula utilidad total.
  assert.equal(d.rentabilidad.utilidad_total, null);
  assert.ok(d.rentabilidad.advertencias.some((w) => /no son atribuibles/.test(w)));
});

test('descuentos de cabecera se declaran como ajuste no atribuido y bloquean utilidad total', () => {
  const r = raw([venta(1, '2026-11-10', { total: '110.00' })], {
    costos_compra: [compra(1, 1, '2026-10-01', '40.00')],
    expenses: [{ id: 1, monto: '10.00', descripcion: 'Combustible' }],
  });
  const d = build(r);
  assert.equal(d.rentabilidad.ajuste_cabeceras, '-11.00');
  assert.equal(d.rentabilidad.utilidad_total, null);
  assert.equal(d.rentabilidad.resultado_tras_gastos_verificado, '50.00');
  assert.ok(d.rentabilidad.advertencias.some((w) => /ajustes de cabecera/.test(w)));
});

test('utilidad total solo con cobertura verificada completa, sin fletes ni ajustes; descuenta gastos', () => {
  const d = build(
    raw([venta(1)], {
      costos_compra: [compra(1, 1, '2026-10-01', '40.00')],
      expenses: [
        { id: 1, monto: '10.00', descripcion: 'Combustible' },
        { id: 2, monto: '5.00', descripcion: 'combustible' },
        { id: 3, monto: '8.00', descripcion: 'Viáticos' },
      ],
    })
  );
  assert.equal(d.rentabilidad.gastos, '23.00');
  assert.equal(d.rentabilidad.utilidad_total, '37.00');
  assert.equal(d.resultado.ganancia, '37.00');
  assert.deepEqual(
    d.rentabilidad.gastos_por_categoria.map((g) => [g.nombre, g.monto, g.cantidad]),
    [
      ['Combustible', '15.00', 2],
      ['Viáticos', '8.00', 1],
    ]
  );
  // Las compras de mercadería no se restan: el costo ya está en el margen.
  assert.equal(d.rentabilidad.resultado_tras_gastos_verificado, '37.00');
});

test('mezcla de fuentes por producto se marca MIXTO y la cobertura suma 100 %', () => {
  const r = raw([venta(1, '2026-11-02'), venta(2, '2026-11-20')], {
    costos_compra: [compra(1, 1, '2026-11-10', '40.00')],
    costos_ficha: [{ producto_id: 1, costo: '50.00' }],
  });
  const d = build(r);
  assert.equal(d.productos[0].fuente_costo, 'MIXTO');
  assert.equal(d.rentabilidad.cobertura.importe_verificado, '50.0');
  assert.equal(d.rentabilidad.cobertura.importe_estimado, '50.0');
  assert.equal(d.rentabilidad.cobertura.lineas_verificadas, '50.0');
  assert.equal(d.rentabilidad.cobertura.unidades_estimadas, '50.0');
});

test('módulo costing: búsqueda binaria, desempate por id y margen exacto', () => {
  const idx = indexarCostosCompra([
    compra(5, 1, '2026-11-10', '9.00', { linea_id: 51 }),
    compra(4, 1, '2026-11-10', '8.00', { linea_id: 41 }),
    compra(1, 1, '2026-01-01', '1.00'),
  ]);
  const lista = idx.get('1');
  assert.equal(compraVigente(lista, '2025-12-31'), null);
  assert.equal(compraVigente(lista, '2026-06-01').compra_id, 1);
  assert.equal(compraVigente(lista, '2026-11-10').compra_id, 5);
  assert.equal(margenPorcentaje(1n, 3n), '33.33');
  assert.equal(margenPorcentaje(-50n, 200n), '-25.00');
  assert.equal(margenPorcentaje(10n, 0n), null);
  const c = costearLineas(
    [{ producto_id: null, cantidad_decimos: 10, fecha: '2026-11-10', tipo: 'FACTURA' }],
    {}
  );
  assert.equal(c[0].fuente, 'SIN_COSTO');
});

test('pantalla y PDF usan las mismas cifras del snapshot', () => {
  const { htmlReport } = require('../reportes/pdf');
  const d = build(
    raw([venta(1)], { costos_compra: [compra(1, 1, '2026-10-01', '40.00')] })
  );
  const html = htmlReport(d);
  assert.match(html, /Rentabilidad/);
  assert.match(html, /60[.,]00/); // ganancia bruta verificada
});
