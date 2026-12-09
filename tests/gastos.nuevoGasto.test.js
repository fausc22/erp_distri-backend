const assert = require('assert');
const AppError = require('../errors/AppError');
const { validarGasto, normalizarFechaGasto } = require('../utils/gastosValidacion');
const { idempotenciaComoAppError } = require('../utils/idempotenciaAppError');
const { CATEGORIAS_GASTO_DEFAULT, CATEGORIA_OTROS } = require('../config/gastosCategorias');

function lanza(fn, code) {
  assert.throws(fn, (e) => e instanceof AppError && (!code || e.code === code), `esperaba AppError ${code || ''}`);
}

const base = { descripcion: 'Combustible', monto: '10000', forma_pago: 'Efectivo', cuentaId: 2 };

async function run() {
  const ahora = new Date(2026, 11, 3, 15, 0, 0);

  // Camino feliz y normalización
  const ok = validarGasto({ ...base, monto: '10.000,50'.replace('.', '').replace(',', '.'), observaciones: ' YPF ruta 8 ' }, ahora);
  assert.strictEqual(ok.monto, '10000.50');
  assert.strictEqual(ok.observaciones, 'YPF ruta 8');
  assert.strictEqual(ok.cuenta_id, 2);
  assert.strictEqual(ok.fecha, null);
  assert.strictEqual(validarGasto({ ...base, monto: '1234,5' }, ahora).monto, '1234.50');

  // Validaciones heredadas
  lanza(() => validarGasto({ ...base, descripcion: '' }, ahora));
  lanza(() => validarGasto({ ...base, forma_pago: undefined }, ahora));
  lanza(() => validarGasto({ ...base, cuentaId: undefined }, ahora));
  lanza(() => validarGasto({ ...base, cuentaId: 'abc' }, ahora), 'CUENTA_INVALIDA');
  lanza(() => validarGasto({ ...base, monto: 0 }, ahora));
  lanza(() => validarGasto({ ...base, monto: -5 }, ahora));
  lanza(() => validarGasto({ ...base, monto: 'abc' }, ahora));
  lanza(() => validarGasto({ ...base, monto: 100000000 }, ahora));

  // "Otros" exige detalle
  lanza(() => validarGasto({ ...base, descripcion: CATEGORIA_OTROS }, ahora), 'DETALLE_REQUERIDO');
  lanza(() => validarGasto({ ...base, descripcion: CATEGORIA_OTROS, observaciones: ' ' }, ahora), 'DETALLE_REQUERIDO');
  validarGasto({ ...base, descripcion: CATEGORIA_OTROS, observaciones: 'peaje' }, ahora);
  assert.ok(CATEGORIAS_GASTO_DEFAULT.includes(CATEGORIA_OTROS));
  assert.strictEqual(CATEGORIAS_GASTO_DEFAULT[CATEGORIAS_GASTO_DEFAULT.length - 1], CATEGORIA_OTROS);

  // Fecha de ocurrencia (carga offline)
  const dosDiasAntes = new Date(ahora.getTime() - 2 * 86400000).toISOString();
  assert.strictEqual(normalizarFechaGasto(dosDiasAntes, ahora), '2026-12-01 15:00:00');
  assert.strictEqual(normalizarFechaGasto(undefined, ahora), null);
  lanza(() => normalizarFechaGasto('no-es-fecha', ahora));
  lanza(() => normalizarFechaGasto(new Date(ahora.getTime() + 3 * 86400000).toISOString(), ahora));
  lanza(() => normalizarFechaGasto(new Date(ahora.getTime() - 120 * 86400000).toISOString(), ahora), 'FECHA_FUERA_DE_RANGO');

  // Errores de idempotencia -> AppError (mapErrorToResponse no los convertiría en 500)
  const e1 = idempotenciaComoAppError(Object.assign(new Error('x'), { code: 'OPERACION_CONFLICTO', statusCode: 409 }));
  assert.ok(e1 instanceof AppError);
  assert.strictEqual(e1.statusCode, 409);
  const e2 = idempotenciaComoAppError(Object.assign(new Error('y'), { code: 'OPERACION_ID_REQUERIDO', statusCode: 422 }));
  assert.strictEqual(e2.statusCode, 422);
  const otro = new Error('otro');
  assert.strictEqual(idempotenciaComoAppError(otro), otro);

  console.log('✅ gastos.nuevoGasto.test.js OK');
}

run().catch((error) => {
  console.error('❌ gastos.nuevoGasto.test.js FAIL', error);
  process.exit(1);
});
