const gastosRepository = require('../repositories/gastosRepository');
const fondosService = require('./fondosService');
const operacionesIdempotencia = require('./operacionesIdempotencia');
const { withTransaction } = require('../db/transaction');
const { validarGasto } = require('../utils/gastosValidacion');
const { idempotenciaComoAppError } = require('../utils/idempotenciaAppError');
const { CATEGORIAS_GASTO_DEFAULT, CATEGORIA_OTROS } = require('../config/gastosCategorias');
const AppError = require('../errors/AppError');

async function obtenerGastos() {
  return gastosRepository.obtenerGastos();
}

async function obtenerGasto(gastoId) {
  return gastosRepository.obtenerGasto(gastoId);
}

/**
 * Crea un gasto y su egreso de fondos en una sola transacción.
 * - `operacion_id` (UUID generado por el cliente una vez por gasto) hace idempotente el
 *   alta: si la respuesta se pierde y el cliente reintenta, devuelve el mismo gasto con
 *   `existing: true` sin descontar de nuevo el saldo. Dos gastos iguales con UUID distintos
 *   son dos gastos (p. ej. dos cargas de combustible del mismo monto).
 * - `fecha` es la de ocurrencia (capturada en el teléfono, puede ser de días atrás).
 * - El empleado sale SIEMPRE de la sesión.
 */
async function crearGasto(body, empleadoId) {
  const datos = validarGasto(body);
  const operacionId = body?.operacion_id || null;

  const gastoData = { ...datos, empleado_id: empleadoId };

  try {
    return await withTransaction(async (conn) => {
      if (operacionId) {
        const op = await operacionesIdempotencia.beginOperacion(conn, {
          operacionId,
          tipoOperacion: 'GASTO_REGISTRAR',
          payload: {
            descripcion: gastoData.descripcion,
            monto: gastoData.monto,
            forma_pago: gastoData.forma_pago,
            observaciones: gastoData.observaciones,
            cuenta_id: gastoData.cuenta_id,
            // La fecha NO forma parte de la clave: un gasto que se intentó online sin fecha y
            // se reenvía desde la cola del teléfono (con su fecha de captura) es la misma operación.
          },
        });
        if (op.existing) return { ...op.resultado, existing: true };
      }

      const cuenta = await gastosRepository.obtenerCuentaForUpdate(gastoData.cuenta_id, conn);
      if (!cuenta) {
        throw new AppError('La cuenta de origen no existe', 'CUENTA_INVALIDA', 400);
      }

      const gastoId = await gastosRepository.crear(gastoData, conn);

      await fondosService.manejarMovimiento(
        gastoData.cuenta_id,
        parseFloat(gastoData.monto),
        'gastos',
        gastoId,
        'insertar',
        conn
      );

      const resultado = {
        id: gastoId,
        descripcion: gastoData.descripcion,
        monto: parseFloat(gastoData.monto),
        forma_pago: gastoData.forma_pago,
        observaciones: gastoData.observaciones,
        empleado_id: gastoData.empleado_id,
        cuenta_id: gastoData.cuenta_id,
        fecha: gastoData.fecha || new Date().toISOString(),
      };

      if (operacionId) {
        await operacionesIdempotencia.completeOperacion(conn, { operacionId, resultado });
      }
      return resultado;
    });
  } catch (error) {
    throw idempotenciaComoAppError(error);
  }
}

/** Categorías vigentes: tabla si tiene datos, si no la lista por defecto. "Otros" siempre está. */
async function listarCategorias() {
  const filas = await gastosRepository.listarCategorias();
  const origen = filas.length ? 'tabla' : 'default';
  const lista = filas.length
    ? filas.map((f) => ({ id: f.id, nombre: f.nombre, descripcion: f.descripcion || null }))
    : CATEGORIAS_GASTO_DEFAULT.map((nombre) => ({ id: null, nombre, descripcion: null }));
  const sinOtros = lista.filter((c) => c.nombre !== CATEGORIA_OTROS);
  const otros = lista.find((c) => c.nombre === CATEGORIA_OTROS) || { id: null, nombre: CATEGORIA_OTROS, descripcion: null };
  return {
    origen,
    categorias: [...sinOtros, otros].map((c) => ({ ...c, requiere_detalle: c.nombre === CATEGORIA_OTROS })),
  };
}

/** Alta de categoría (gerente). La primera vez siembra los defaults para no perderlos. */
async function crearCategoria({ nombre, descripcion = null }) {
  const limpio = typeof nombre === 'string' ? nombre.trim() : '';
  if (limpio.length < 2 || limpio.length > 100) {
    throw new AppError('El nombre de la categoría debe tener entre 2 y 100 caracteres', 'VALIDATION_ERROR', 400);
  }
  return withTransaction(async (conn) => {
    const existentes = await gastosRepository.listarCategorias(conn);
    if (existentes.some((c) => c.nombre.toLowerCase() === limpio.toLowerCase())) {
      throw new AppError('Ya existe una categoría con ese nombre', 'CATEGORIA_DUPLICADA', 409);
    }
    if (!existentes.length) {
      for (const base of CATEGORIAS_GASTO_DEFAULT) {
        if (base.toLowerCase() !== limpio.toLowerCase()) {
          await gastosRepository.insertarCategoria({ nombre: base }, conn);
        }
      }
    }
    const id = await gastosRepository.insertarCategoria(
      { nombre: limpio, descripcion: descripcion ? String(descripcion).trim().slice(0, 255) : null },
      conn
    );
    return { id, nombre: limpio };
  });
}

async function actualizarGasto(gastoId, body) {
  const { descripcion, monto, formaPago, observaciones, empleadoId, cuentaId } = body;
  const datosAnteriores = await gastosRepository.obtenerGasto(gastoId);

  if (!datosAnteriores) {
    throw new AppError('Gasto no encontrado', 'NOT_FOUND', 404);
  }

  return withTransaction(async (conn) => {
    await gastosRepository.actualizar(gastoId, {
      descripcion,
      monto,
      formaPago,
      observaciones,
      empleadoId,
      cuentaId
    }, conn);

    const montoAnterior = parseFloat(datosAnteriores.monto);
    const montoNuevo = parseFloat(monto);
    const cuentaAnterior = datosAnteriores.cuenta_id;

    if (cuentaAnterior !== cuentaId || montoAnterior !== montoNuevo) {
      if (cuentaAnterior) {
        await fondosService.manejarMovimiento(
          cuentaAnterior,
          montoAnterior,
          'gastos',
          gastoId,
          'eliminar',
          conn
        );
      }
      if (cuentaId) {
        await fondosService.manejarMovimiento(cuentaId, montoNuevo, 'gastos', gastoId, 'insertar', conn);
      }
    }

    return {
      datosAnteriores,
      datosNuevos: { ...datosAnteriores, descripcion, monto, formaPago, observaciones, empleadoId, cuentaId }
    };
  });
}

async function eliminarGasto(gastoId) {
  const datosAnteriores = await gastosRepository.obtenerGasto(gastoId);

  if (!datosAnteriores) {
    throw new AppError('Gasto no encontrado', 'NOT_FOUND', 404);
  }

  return withTransaction(async (conn) => {
    if (datosAnteriores.cuenta_id) {
      await fondosService.manejarMovimiento(
        datosAnteriores.cuenta_id,
        parseFloat(datosAnteriores.monto),
        'gastos',
        gastoId,
        'eliminar',
        conn
      );
    }

    await gastosRepository.eliminar(gastoId, conn);
    return datosAnteriores;
  });
}

module.exports = {
  obtenerGastos,
  obtenerGasto,
  crearGasto,
  listarCategorias,
  crearCategoria,
  actualizarGasto,
  eliminarGasto
};
