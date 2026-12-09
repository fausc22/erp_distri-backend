const AppError = require('../errors/AppError');

const CODIGOS_IDEMPOTENCIA = new Set([
  'OPERACION_CONFLICTO',
  'OPERACION_EN_CURSO',
  'OPERACION_ID_REQUERIDO',
]);

/**
 * operacionesIdempotencia.js lanza Error planos con code/statusCode (los usa facturación).
 * Para compras y gastos los convertimos en AppError y así mapErrorToResponse responde
 * 409/422 en lugar de un 500 genérico. No toca el módulo compartido.
 */
function idempotenciaComoAppError(error) {
  if (error && CODIGOS_IDEMPOTENCIA.has(error.code) && !(error instanceof AppError)) {
    return new AppError(error.message, error.code, error.statusCode || 409);
  }
  return error;
}

module.exports = { idempotenciaComoAppError };
