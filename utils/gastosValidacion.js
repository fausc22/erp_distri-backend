/**
 * Validación pura de gastos (sin base de datos).
 * Reglas heredadas del servicio original + las nuevas para la carga offline:
 *  - fecha de ocurrencia capturada en el teléfono (hasta 90 días atrás, 24 h de tolerancia a futuro)
 *  - "Otros gastos operativos" exige detalle
 */
const AppError = require('../errors/AppError');
const { CATEGORIA_OTROS } = require('../config/gastosCategorias');

const MAX_MONTO = 99999999.99;
const DIAS_MAX_ATRAS = 90;
const MAX_DETALLE = 1000;

const err = (mensaje, code = 'VALIDATION_ERROR', details = null) =>
  new AppError(mensaje, code, 400, details);

const pad = (n) => String(n).padStart(2, '0');
const aMysqlLocal = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
  `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** Devuelve 'YYYY-MM-DD HH:mm:ss' (hora local del servidor) o null si no se envió fecha. */
function normalizarFechaGasto(fecha, ahora = new Date()) {
  if (fecha === undefined || fecha === null || fecha === '') return null;
  const d = new Date(fecha);
  if (Number.isNaN(d.getTime())) throw err('La fecha del gasto es inválida');
  const maxFuturo = ahora.getTime() + 24 * 60 * 60 * 1000;
  const maxPasado = ahora.getTime() - DIAS_MAX_ATRAS * 24 * 60 * 60 * 1000;
  if (d.getTime() > maxFuturo) throw err('La fecha del gasto no puede ser futura');
  if (d.getTime() < maxPasado) {
    throw err(`La fecha del gasto no puede ser anterior a ${DIAS_MAX_ATRAS} días`, 'FECHA_FUERA_DE_RANGO');
  }
  return aMysqlLocal(d);
}

function validarGasto(body, ahora = new Date()) {
  const { descripcion, monto, forma_pago, observaciones, cuentaId, fecha } = body || {};

  const desc = typeof descripcion === 'string' ? descripcion.trim() : '';
  const forma = typeof forma_pago === 'string' ? forma_pago.trim() : '';
  if (!desc || monto === undefined || monto === null || monto === '' || !forma) {
    throw err('Los campos descripcion, monto y forma_pago son obligatorios');
  }
  if (desc.length > 255) throw err('La descripción no puede superar 255 caracteres');
  if (forma.length > 100) throw err('La forma de pago no puede superar 100 caracteres');

  if (!cuentaId) throw err('Debe seleccionar una cuenta de origen para el egreso');
  const cuenta = Number(cuentaId);
  if (!Number.isInteger(cuenta) || cuenta <= 0) throw err('Cuenta de origen inválida', 'CUENTA_INVALIDA');

  const montoNum =
    typeof monto === 'number' ? monto : parseFloat(String(monto).trim().replace(',', '.'));
  if (!Number.isFinite(montoNum) || montoNum <= 0) {
    throw err('El monto debe ser un número mayor a 0');
  }
  if (montoNum > MAX_MONTO) throw err('El monto no puede exceder $99.999.999,99');

  const detalle = typeof observaciones === 'string' ? observaciones.trim() : '';
  if (detalle.length > MAX_DETALLE) throw err(`El detalle no puede superar ${MAX_DETALLE} caracteres`);
  if (desc === CATEGORIA_OTROS && detalle.length < 3) {
    throw err('Para "Otros gastos operativos" indique qué fue el gasto en el detalle', 'DETALLE_REQUERIDO');
  }

  return {
    descripcion: desc,
    monto: montoNum.toFixed(2),
    forma_pago: forma,
    observaciones: detalle || null,
    cuenta_id: cuenta,
    fecha: normalizarFechaGasto(fecha, ahora),
  };
}

module.exports = { validarGasto, normalizarFechaGasto, MAX_MONTO, DIAS_MAX_ATRAS };
