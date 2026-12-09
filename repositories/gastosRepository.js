const BaseRepository = require('./BaseRepository');

class GastosRepository extends BaseRepository {
  obtenerGastos(connection = null) {
    return this.query('SELECT * FROM gastos ORDER BY fecha DESC', [], connection);
  }

  obtenerGasto(id, connection = null) {
    return this.queryOne('SELECT * FROM gastos WHERE id = ?', [id], connection);
  }

  obtenerCuentaForUpdate(cuentaId, connection) {
    return this.queryOne(
      'SELECT id, nombre FROM cuenta_fondos WHERE id = ? FOR UPDATE',
      [cuentaId],
      connection
    );
  }

  listarCategorias(connection = null) {
    return this.query('SELECT id, nombre, descripcion FROM categorias_gastos ORDER BY nombre ASC', [], connection);
  }

  insertarCategoria({ nombre, descripcion = null }, connection = null) {
    return this.insert(
      'INSERT INTO categorias_gastos (nombre, descripcion) VALUES (?, ?)',
      [nombre, descripcion],
      connection
    );
  }

  /** `fecha` ('YYYY-MM-DD HH:mm:ss') es la de ocurrencia; sin fecha se usa el momento del registro. */
  async crear(gastoData, connection = null) {
    return this.insert(
      `INSERT INTO gastos (fecha, descripcion, monto, forma_pago, observaciones, empleado_id, cuenta_id)
       VALUES (COALESCE(?, NOW()), ?, ?, ?, ?, ?, ?)`,
      [
        gastoData.fecha || null,
        gastoData.descripcion,
        gastoData.monto,
        gastoData.forma_pago,
        gastoData.observaciones,
        gastoData.empleado_id,
        gastoData.cuenta_id || null
      ],
      connection
    );
  }

  async actualizar(gastoId, data, connection = null) {
    return this.update(
      `UPDATE gastos
       SET descripcion = ?, monto = ?, forma_pago = ?, observaciones = ?, empleado_id = ?, cuenta_id = ?
       WHERE id = ?`,
      [
        data.descripcion,
        data.monto,
        data.formaPago,
        data.observaciones,
        data.empleadoId,
        data.cuentaId,
        gastoId
      ],
      connection
    );
  }

  async eliminar(gastoId, connection = null) {
    return this.remove('DELETE FROM gastos WHERE id = ?', [gastoId], connection);
  }
}

module.exports = new GastosRepository();
