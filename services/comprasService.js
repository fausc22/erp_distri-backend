const comprasRepository = require('../repositories/comprasRepository');
const stockRepository = require('../repositories/stockRepository');
const fondosService = require('./fondosService');
const operacionesIdempotencia = require('./operacionesIdempotencia');
const { withTransaction } = require('../db/transaction');
const { query: cQuery } = require('../db/connectionQuery');
const { registrarMovimientoStock } = require('../utils/stockMovement');
const { invalidate } = require('../utils/cache');
const { idempotenciaComoAppError } = require('../utils/idempotenciaAppError');
const {
  normalizarLineasCompra,
  calcularTotalesCompra,
  normalizarFechaCompra,
  payloadCanonicoCompra,
} = require('../utils/comprasCalculo');
const AppError = require('../errors/AppError');

async function obtenerCompras() {
  return comprasRepository.obtenerCompras();
}

async function obtenerProductosCompra(compraId) {
  if (!compraId) throw new AppError('compraId es requerido', 'VALIDATION_ERROR', 400);
  return comprasRepository.obtenerProductosCompra(compraId);
}

function validarCompraPayload(body) {
  const { proveedor_id, productos } = body || {};
  if (!proveedor_id || !Array.isArray(productos) || productos.length === 0) {
    throw new AppError(
      'Datos incompletos. Se requiere proveedor y al menos un producto.',
      'VALIDATION_ERROR',
      400
    );
  }
}

function nombreUsuario(usuario = {}) {
  const nombre = [usuario.nombre, usuario.apellido].filter(Boolean).join(' ').trim();
  return (nombre || usuario.usuario || null)?.slice(0, 50) || null;
}

/**
 * Registra una compra de forma atómica:
 *  cabecera + renglones (importes recalculados en servidor) + stock/kardex
 *  + costo y precio de venta en el catálogo + egreso de fondos.
 * Con `operacion_id` (UUID) un reintento devuelve la misma compra sin repetir efectos.
 *
 * El empleado sale SIEMPRE de la sesión, nunca del body.
 */
async function registrarCompraConStock(body, usuario = {}) {
  validarCompraPayload(body);

  const {
    proveedor_id,
    proveedor_nombre,
    proveedor_cuit,
    fecha,
    productos,
    actualizarStock = true,
    cuentaId = null,
    iva_total,
    subtotal,
    total,
    observaciones = null,
    comprobante_numero = null,
    operacion_id: operacionId = null,
  } = body;

  const decimales = await comprasRepository.decimalesCantidad();
  const lineasNormalizadas = normalizarLineasCompra(productos, { decimales });
  const fechaCompra = normalizarFechaCompra(fecha);
  const empleadoId = usuario.id ?? null;
  const empleadoNombre = nombreUsuario(usuario);
  const sumarStock = actualizarStock !== false && actualizarStock !== 'false';
  const cuentaNum = cuentaId ? Number(cuentaId) : null;
  if (cuentaId && (!Number.isInteger(cuentaNum) || cuentaNum <= 0)) {
    throw new AppError('Cuenta de origen inválida', 'VALIDATION_ERROR', 400);
  }

  let resultado;
  try {
    resultado = await withTransaction(async (conn) => {
      // 1) Productos bloqueados y validados (orden por id: sin deadlocks entre compras).
      const ids = lineasNormalizadas.map((l) => l.producto_id);
      const filasProductos = await comprasRepository.obtenerProductosForUpdate(ids, conn);
      const porId = new Map(filasProductos.map((p) => [Number(p.id), p]));
      for (const linea of lineasNormalizadas) {
        const prod = porId.get(linea.producto_id);
        if (!prod) {
          throw new AppError(`Producto id ${linea.producto_id} no encontrado`, 'PRODUCT_NOT_FOUND', 404);
        }
        if (Number(prod.activo) === 0) {
          throw new AppError(
            `El producto "${prod.nombre}" está dado de baja y no se puede usar en una compra`,
            'PRODUCT_INACTIVE',
            400
          );
        }
      }

      // 2) Importes: la fuente de verdad son los renglones.
      const ivaPorProducto = Object.fromEntries(filasProductos.map((p) => [Number(p.id), Number(p.iva)]));
      const totales = calcularTotalesCompra({
        lineas: lineasNormalizadas.map((l) => ({
          ...l,
          producto_nombre: porId.get(l.producto_id).nombre,
          producto_um: porId.get(l.producto_id).unidad_medida,
        })),
        ivaTotal: iva_total,
        subtotal,
        total,
        ivaPorProducto,
      });

      // 3) Idempotencia (dentro de la transacción: si algo falla, la reserva se revierte).
      if (operacionId) {
        const op = await operacionesIdempotencia.beginOperacion(conn, {
          operacionId,
          tipoOperacion: 'COMPRA_REGISTRAR',
          payload: payloadCanonicoCompra({
            proveedorId: proveedor_id,
            cuentaId: cuentaNum,
            actualizarStock: sumarStock,
            totales,
          }),
        });
        if (op.existing) {
          return { ...op.resultado, existing: true };
        }
      }

      // 4) Proveedor y cuenta reales (no se confía en nombre/CUIT del cliente).
      const proveedor = await comprasRepository.obtenerProveedor(proveedor_id, conn);
      if (!proveedor) {
        throw new AppError('El proveedor seleccionado no existe', 'PROVEEDOR_NO_ENCONTRADO', 404);
      }
      if (cuentaNum) {
        const cuenta = await comprasRepository.obtenerCuentaForUpdate(cuentaNum, conn);
        if (!cuenta) {
          throw new AppError('La cuenta de origen no existe', 'CUENTA_INVALIDA', 400);
        }
      }

      // 5) Cabecera y renglones.
      const compraId = await comprasRepository.insertarCompra(
        {
          proveedor_id: proveedor.id,
          proveedor_nombre: proveedor.nombre || proveedor_nombre,
          proveedor_cuit: proveedor.cuit || proveedor_cuit || null,
          total: totales.total,
          fecha: fechaCompra,
          empleado_id: empleadoId,
          empleado_nombre: empleadoNombre,
          cuentaId: cuentaNum,
          observaciones,
          comprobante_numero,
        },
        conn
      );
      await comprasRepository.insertarProductos(compraId, totales.lineas, conn);

      // 6) Stock + kardex (opcional) y catálogo (siempre).
      const actualizacionesCatalogo = [];
      for (const linea of totales.lineas) {
        const prod = porId.get(linea.producto_id);

        if (sumarStock) {
          const stockAntes = parseFloat(prod.stock_actual) || 0;
          await stockRepository.incrementarStock(linea.producto_id, linea.cantidad, conn);
          await registrarMovimientoStock(conn, {
            productoId: linea.producto_id,
            delta: linea.cantidad,
            stockAntes,
            stockDespues: stockAntes + linea.cantidad,
            tipoOperacion: 'COMPRA',
            referenciaTipo: 'compras',
            referenciaId: compraId,
            usuarioId: empleadoId,
            usuarioNombre: empleadoNombre,
            observaciones: `Compra #${compraId}`,
          });
        }

        // El catálogo toma el costo/precio de la compra más reciente. Si se carga una
        // compra con fecha anterior a otra ya registrada no se pisa el valor vigente.
        const hayPosterior = await comprasRepository.existeCompraPosterior(
          linea.producto_id,
          fechaCompra,
          compraId,
          conn
        );
        const costoAnterior = Number(prod.costo) || 0;
        const precioAnterior = Number(prod.precio) || 0;
        const nuevoPrecio = linea.precio_venta !== null && linea.precio_venta > 0 ? linea.precio_venta : null;

        if (!hayPosterior) {
          await comprasRepository.actualizarCostoPrecioProducto(
            linea.producto_id,
            { costo: linea.costo, precio: nuevoPrecio },
            conn
          );
        }
        actualizacionesCatalogo.push({
          producto_id: linea.producto_id,
          producto_nombre: prod.nombre,
          costo_anterior: costoAnterior,
          costo_nuevo: hayPosterior ? costoAnterior : linea.costo,
          precio_anterior: precioAnterior,
          precio_nuevo: hayPosterior || nuevoPrecio === null ? precioAnterior : nuevoPrecio,
          catalogo_actualizado: !hayPosterior,
        });
      }

      // 7) Egreso de fondos.
      if (cuentaNum) {
        await fondosService.manejarMovimiento(cuentaNum, totales.total, 'compras', compraId, 'insertar', conn);
      }

      const respuesta = {
        compra_id: compraId,
        subtotal: totales.subtotal,
        iva_total: totales.iva_total,
        total: totales.total,
        productos_registrados: totales.lineas.length,
        stock_actualizado: sumarStock,
        cuenta_id: cuentaNum,
        actualizaciones_catalogo: actualizacionesCatalogo,
      };

      if (operacionId) {
        await operacionesIdempotencia.completeOperacion(conn, {
          operacionId,
          resultado: respuesta,
        });
      }
      return respuesta;
    });
  } catch (error) {
    throw idempotenciaComoAppError(error);
  }

  // El caché de productos (TTL 120 s) mostraría costo/stock viejos tras el commit.
  if (!resultado.existing) invalidate('productos:*');
  return resultado;
}

/**
 * Último costo de compra por producto para precargar el formulario.
 * Prioridad: último costo del mismo proveedor -> último de cualquier proveedor -> costo de ficha.
 */
async function obtenerUltimosCostos({ proveedorId = null, productoIds = [] } = {}) {
  const ids = [...new Set(productoIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) return [];

  const [delProveedor, deCualquiera, catalogo] = await Promise.all([
    proveedorId ? comprasRepository.ultimosCostos(ids, Number(proveedorId)) : Promise.resolve([]),
    comprasRepository.ultimosCostos(ids, null),
    comprasRepository.obtenerCatalogo(ids),
  ]);
  const mapaProveedor = new Map(delProveedor.map((r) => [Number(r.producto_id), r]));
  const mapaCualquiera = new Map(deCualquiera.map((r) => [Number(r.producto_id), r]));
  const mapaCatalogo = new Map(catalogo.map((r) => [Number(r.id), r]));

  return ids
    .filter((id) => mapaCatalogo.has(id))
    .map((id) => {
      const cat = mapaCatalogo.get(id);
      const compra = mapaProveedor.get(id) || mapaCualquiera.get(id) || null;
      const origen = mapaProveedor.has(id)
        ? 'PROVEEDOR'
        : mapaCualquiera.has(id)
          ? 'OTRO_PROVEEDOR'
          : 'CATALOGO';
      return {
        producto_id: id,
        origen,
        costo: compra ? Number(compra.costo) : Number(cat.costo) || 0,
        precio_venta: compra && Number(compra.precio_venta) > 0 ? Number(compra.precio_venta) : Number(cat.precio) || 0,
        fecha: compra ? compra.fecha : null,
        compra_id: compra ? compra.compra_id : null,
        proveedor_id: compra ? compra.proveedor_id : null,
        proveedor_nombre: compra ? compra.proveedor_nombre : null,
        costo_catalogo: Number(cat.costo) || 0,
        precio_catalogo: Number(cat.precio) || 0,
        iva: Number(cat.iva),
      };
    });
}

async function anularCompra(compraId, empleado = {}) {
  if (!compraId) {
    throw new AppError('compraId es requerido', 'VALIDATION_ERROR', 400);
  }

  const resultado = await withTransaction(async (conn) => {
    const compraRows = await cQuery(
      `SELECT * FROM compras WHERE id = ? FOR UPDATE`,
      [compraId],
      conn
    );
    const compra = compraRows?.[0];
    if (!compra) {
      throw new AppError('Compra no encontrada', 'NOT_FOUND', 404);
    }
    if (compra.estado === 'Anulada') {
      throw new AppError('La compra ya está anulada', 'VALIDATION_ERROR', 400);
    }

    const productos = await comprasRepository.obtenerProductosCompra(compraId, conn);

    for (const producto of productos) {
      const productoId = producto.producto_id;
      const cantidad = parseFloat(producto.cantidad) || 0;
      if (!productoId || cantidad <= 0) continue;

      const stockRows = await cQuery(
        `SELECT stock_actual FROM productos WHERE id = ? FOR UPDATE`,
        [productoId],
        conn
      );
      const stockAntes = stockRows?.length ? parseFloat(stockRows[0].stock_actual) : 0;
      const stockDespues = stockAntes - cantidad;

      await stockRepository.incrementarStock(productoId, -cantidad, conn);

      await registrarMovimientoStock(conn, {
        productoId,
        delta: -cantidad,
        stockAntes,
        stockDespues,
        tipoOperacion: 'AJUSTE_MANUAL',
        referenciaTipo: 'compras',
        referenciaId: compraId,
        usuarioId: empleado.id || null,
        usuarioNombre: empleado.nombre || null,
        observaciones: `Anulación compra #${compraId}`
      });
    }

    if (compra.cuenta_id) {
      await fondosService.manejarMovimiento(
        compra.cuenta_id,
        parseFloat(compra.total),
        'compras',
        compraId,
        'eliminar',
        conn
      );
    }

    await cQuery(
      `UPDATE compras SET estado = 'Anulada' WHERE id = ?`,
      [compraId],
      conn
    );

    return {
      compra_id: Number(compraId),
      estado: 'Anulada',
      productos_revertidos: productos.length,
      fondos_revertidos: Boolean(compra.cuenta_id)
    };
  });

  invalidate('productos:*');
  return resultado;
}

module.exports = {
  obtenerCompras,
  obtenerProductosCompra,
  registrarCompraConStock,
  obtenerUltimosCostos,
  anularCompra,
};
