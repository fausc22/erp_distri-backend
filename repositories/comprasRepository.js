const BaseRepository = require('./BaseRepository');

// Columnas agregadas por M020. Solo se cachea el "sí existe": si la migración se aplica
// con el servidor en marcha, se detecta sola en la siguiente compra.
const columnasConfirmadas = new Set();

class ComprasRepository extends BaseRepository {
  async columnaExiste(tabla, columna, connection = null) {
    const clave = `${tabla}.${columna}`;
    if (columnasConfirmadas.has(clave)) return true;
    const rows = await this.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [tabla, columna],
      connection
    );
    const existe = Number(rows?.[0]?.n) > 0;
    if (existe) columnasConfirmadas.add(clave);
    return existe;
  }

  /**
   * Decimales admitidos en cantidades: 3 si stock_actual y compras_cont.cantidad ya fueron
   * ensanchados (M018 / M020); 1 en caso contrario (esquema anterior).
   */
  async decimalesCantidad(connection = null) {
    if (columnasConfirmadas.has('decimales:3')) return 3;
    const rows = await this.query(
      `SELECT TABLE_NAME AS t, NUMERIC_SCALE AS s FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND ((TABLE_NAME = 'productos' AND COLUMN_NAME = 'stock_actual')
           OR (TABLE_NAME = 'compras_cont' AND COLUMN_NAME = 'cantidad'))`,
      [],
      connection
    );
    const ok = rows.length === 2 && rows.every((r) => Number(r.s) >= 3);
    if (ok) columnasConfirmadas.add('decimales:3');
    return ok ? 3 : 1;
  }

  obtenerCompras(connection = null) {
    return this.query('SELECT * FROM compras ORDER BY fecha DESC', [], connection);
  }

  obtenerProductosCompra(compraId, connection = null) {
    return this.query(
      `SELECT compra_id, producto_id, producto_nombre, producto_um, cantidad,
              costo AS precio_costo, precio AS precio_venta, IVA, subtotal
       FROM compras_cont WHERE compra_id = ?`,
      [compraId],
      connection
    );
  }

  obtenerProveedor(proveedorId, connection = null) {
    return this.queryOne(
      'SELECT id, nombre, cuit FROM proveedores WHERE id = ?',
      [proveedorId],
      connection
    );
  }

  obtenerCuentaForUpdate(cuentaId, connection) {
    return this.queryOne(
      'SELECT id, nombre FROM cuenta_fondos WHERE id = ? FOR UPDATE',
      [cuentaId],
      connection
    );
  }

  /** Bloquea y devuelve los productos en orden de id (orden fijo evita deadlocks). */
  obtenerProductosForUpdate(ids, connection) {
    return this.query(
      `SELECT id, nombre, unidad_medida, activo, costo, precio, iva, stock_actual
       FROM productos WHERE id IN (?) ORDER BY id FOR UPDATE`,
      [ids],
      connection
    );
  }

  async insertarCompra(data, connection) {
    const fechaCompra = data.fecha || new Date().toISOString().slice(0, 10);
    const columnas = [
      'fecha', 'proveedor_id', 'proveedor_nombre', 'proveedor_cuit', 'total', 'estado',
      'empleado_id', 'empleado_nombre', 'cuenta_id',
    ];
    const valores = [
      fechaCompra,
      data.proveedor_id,
      data.proveedor_nombre,
      data.proveedor_cuit,
      parseFloat(data.total),
      'Registrada',
      data.empleado_id,
      data.empleado_nombre,
      data.cuentaId || null,
    ];

    if (data.observaciones && (await this.columnaExiste('compras', 'observaciones', connection))) {
      columnas.push('observaciones');
      valores.push(String(data.observaciones).slice(0, 500));
    }
    if (data.comprobante_numero && (await this.columnaExiste('compras', 'comprobante_numero', connection))) {
      columnas.push('comprobante_numero');
      valores.push(String(data.comprobante_numero).slice(0, 50));
    }

    return this.insert(
      `INSERT INTO compras (${columnas.join(', ')}) VALUES (${columnas.map(() => '?').join(', ')})`,
      valores,
      connection
    );
  }

  /** `lineas` ya normalizadas (utils/comprasCalculo.calcularTotalesCompra). */
  async insertarProductos(compraId, lineas, connection) {
    const productosData = lineas.map((l) => [
      compraId,
      l.producto_id,
      l.producto_nombre,
      l.producto_um || null,
      l.cantidad,
      l.costo,
      l.precio_venta ?? 0,
      l.iva,
      l.subtotal,
    ]);

    return this.run(
      `INSERT INTO compras_cont (
        compra_id, producto_id, producto_nombre, producto_um,
        cantidad, costo, precio, IVA, subtotal
      ) VALUES ?`,
      [productosData],
      connection
    );
  }

  /** ¿Hay una compra no anulada del producto con fecha posterior? (evita pisar un costo más nuevo). */
  async existeCompraPosterior(productoId, fecha, compraId, connection) {
    const rows = await this.query(
      `SELECT 1 AS hay
       FROM compras_cont cc
       JOIN compras c ON c.id = cc.compra_id
       WHERE cc.producto_id = ? AND c.estado <> 'Anulada' AND c.id <> ?
         AND (c.fecha > ? OR (DATE(c.fecha) = ? AND c.id > ?))
       LIMIT 1`,
      [productoId, compraId, fecha, fecha, compraId],
      connection
    );
    return rows.length > 0;
  }

  actualizarCostoPrecioProducto(productoId, { costo, precio }, connection) {
    if (precio === null || precio === undefined) {
      return this.update('UPDATE productos SET costo = ? WHERE id = ?', [costo, productoId], connection);
    }
    return this.update(
      'UPDATE productos SET costo = ?, precio = ? WHERE id = ?',
      [costo, precio, productoId],
      connection
    );
  }

  /**
   * Última compra NO anulada por producto (opcionalmente de un proveedor).
   * Orden: fecha de compra, luego id de compra y de renglón.
   */
  ultimosCostos(productoIds, proveedorId = null, connection = null) {
    if (!productoIds.length) return Promise.resolve([]);
    const filtroProveedor = proveedorId ? 'AND c.proveedor_id = ?' : '';
    const params = proveedorId ? [productoIds, proveedorId] : [productoIds];
    return this.query(
      `SELECT * FROM (
         SELECT cc.producto_id, cc.costo, cc.precio AS precio_venta, c.fecha,
                c.id AS compra_id, c.proveedor_id, c.proveedor_nombre,
                ROW_NUMBER() OVER (
                  PARTITION BY cc.producto_id
                  ORDER BY c.fecha DESC, c.id DESC, cc.id DESC
                ) AS rn
         FROM compras_cont cc
         JOIN compras c ON c.id = cc.compra_id
         WHERE cc.producto_id IN (?) AND c.estado <> 'Anulada' ${filtroProveedor}
       ) t WHERE t.rn = 1`,
      params,
      connection
    );
  }

  obtenerCatalogo(productoIds, connection = null) {
    if (!productoIds.length) return Promise.resolve([]);
    return this.query(
      'SELECT id, nombre, costo, precio, iva FROM productos WHERE id IN (?)',
      [productoIds],
      connection
    );
  }
}

module.exports = new ComprasRepository();
