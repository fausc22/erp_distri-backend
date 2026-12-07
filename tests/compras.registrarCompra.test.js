const assert = require('assert');
const AppError = require('../errors/AppError');
const {
  normalizarLineaCompra,
  normalizarLineasCompra,
  calcularTotalesCompra,
  calcularIvaPorProducto,
  repartirCentavos,
  normalizarFechaCompra,
  payloadCanonicoCompra,
} = require('../utils/comprasCalculo');

function lanza(fn, code) {
  assert.throws(fn, (e) => e instanceof AppError && (!code || e.code === code), `esperaba AppError ${code || ''}`);
}

async function run() {
  // --- AppError (contrato previo) ---
  const error = new AppError('Datos inválidos', 'VALIDATION_ERROR', 400, { campo: 'proveedor_id' });
  assert.strictEqual(error.code, 'VALIDATION_ERROR');
  assert.strictEqual(error.statusCode, 400);
  assert.deepStrictEqual(error.details, { campo: 'proveedor_id' });

  // --- Líneas: validación de lo que antes confiaba el backend al cliente ---
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: 0, precio_costo: 10 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: -2, precio_costo: 10 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: 'abc', precio_costo: 10 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: NaN, precio_costo: 10 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: 1, precio_costo: 0 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: 1, precio_costo: -5 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: 1, precio_costo: Infinity }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 'x', cantidad: 1, precio_costo: 10 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: 1, precio_costo: 10, precio_venta: -1 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineaCompra({ id: 1, cantidad: 0.0001, precio_costo: 10 }), 'VALIDATION_ERROR');
  lanza(() => normalizarLineasCompra([]), 'VALIDATION_ERROR');
  lanza(
    () => normalizarLineasCompra([
      { id: 1, cantidad: 1, precio_costo: 10 },
      { id: 1, cantidad: 2, precio_costo: 11 },
    ]),
    'VALIDATION_ERROR'
  );

  // El subtotal lo calcula el servidor (se ignora el subtotal del cliente)
  const l = normalizarLineaCompra({ id: 7, cantidad: '2,5', precio_costo: '10,10', precio_venta: 20, subtotal: 9999 });
  assert.strictEqual(l.cantidad, 2.5);
  assert.strictEqual(l.costo, 10.1);
  assert.strictEqual(l.subtotal, 25.25);
  assert.strictEqual(l.precio_venta, 20);
  // Cantidades decimales (3 decimales)
  assert.strictEqual(normalizarLineaCompra({ id: 1, cantidad: 0.333, precio_costo: 100 }).subtotal, 33.3);
  // Sin precio de venta => null (no pisa el catálogo)
  assert.strictEqual(normalizarLineaCompra({ id: 1, cantidad: 1, precio_costo: 5 }).precio_venta, null);

  // --- Totales ---
  const lineas = normalizarLineasCompra([
    { id: 1, cantidad: 2, precio_costo: 100, precio_venta: 150 },
    { id: 2, cantidad: 1, precio_costo: 50 },
  ]);
  const t = calcularTotalesCompra({ lineas, ivaPorProducto: { 1: 21, 2: 10.5 } });
  assert.strictEqual(t.subtotal, 250);
  assert.strictEqual(t.iva_total, 47.25); // 42 + 5.25
  assert.strictEqual(t.total, 297.25);
  assert.strictEqual(t.lineas.reduce((a, x) => a + x.iva, 0).toFixed(2), '47.25');

  // IVA con alícuota 0 y alícuota desconocida (cae a 21)
  assert.strictEqual(calcularIvaPorProducto(lineas, { 1: 0, 2: 0 }), 0);
  assert.strictEqual(calcularIvaPorProducto(lineas, { 1: 7 }), 4200 + 1050);

  // IVA enviado por el cliente (factura del proveedor): se respeta pero se concilia
  const t2 = calcularTotalesCompra({ lineas, ivaTotal: '40,00', total: 290 });
  assert.strictEqual(t2.total, 290);
  lanza(() => calcularTotalesCompra({ lineas, ivaTotal: 40, total: 999 }), 'TOTAL_INCONSISTENTE');
  lanza(() => calcularTotalesCompra({ lineas, ivaTotal: 40, subtotal: 100 }), 'TOTAL_INCONSISTENTE');
  lanza(() => calcularTotalesCompra({ lineas, ivaTotal: -1 }), 'VALIDATION_ERROR');
  lanza(() => calcularTotalesCompra({ lineas, ivaTotal: 'abc' }), 'VALIDATION_ERROR');
  lanza(() => calcularTotalesCompra({ lineas, ivaTotal: 9999 }), 'VALIDATION_ERROR');
  // Tolerancia de 1 centavo
  calcularTotalesCompra({ lineas, ivaTotal: 40, total: 290.01 });

  // Reparto de IVA exacto en centavos (3 renglones iguales, IVA 1 centavo)
  assert.deepStrictEqual(repartirCentavos([100, 100, 100], 100), [34, 33, 33]);
  assert.strictEqual(repartirCentavos([333, 333, 334], 7).reduce((a, b) => a + b, 0), 7);
  assert.deepStrictEqual(repartirCentavos([0, 0], 5), [0, 0]);

  // --- Fecha ---
  const ahora = new Date(2026, 11, 3, 15, 0, 0);
  assert.strictEqual(normalizarFechaCompra(undefined, ahora), '2026-12-03');
  assert.strictEqual(normalizarFechaCompra('2026-11-20T10:00:00Z', ahora), '2026-11-20');
  assert.strictEqual(normalizarFechaCompra('2026-12-04', ahora), '2026-12-04'); // tolerancia 1 día
  lanza(() => normalizarFechaCompra('2026-12-10', ahora), 'VALIDATION_ERROR');
  lanza(() => normalizarFechaCompra('2026-02-30', ahora), 'VALIDATION_ERROR');
  lanza(() => normalizarFechaCompra('hoy', ahora), 'VALIDATION_ERROR');

  // --- Payload canónico: el orden de los renglones no cambia la identidad ---
  const mismas = [
    { id: 2, cantidad: 1, precio_costo: 50 },
    { id: 1, cantidad: 2, precio_costo: 100, precio_venta: 150 },
  ];
  const ta = calcularTotalesCompra({ lineas: normalizarLineasCompra(mismas.slice().reverse()), ivaTotal: 40 });
  const tb = calcularTotalesCompra({ lineas, ivaTotal: 40 });
  const base = { proveedorId: 3, cuentaId: 1, fecha: '2026-12-03', actualizarStock: true };
  assert.deepStrictEqual(
    payloadCanonicoCompra({ ...base, totales: ta }),
    payloadCanonicoCompra({ ...base, totales: tb })
  );

  console.log('✅ compras.registrarCompra.test.js OK');
}

run().catch((error) => {
  console.error('❌ compras.registrarCompra.test.js FAIL', error);
  process.exit(1);
});
