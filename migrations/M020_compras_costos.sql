-- M020: soporte de compras a proveedores como fuente de costos.
-- Solo cambios aditivos/compatibles; idempotente; no reescribe datos históricos.
-- Requiere backup previo (igual que M018). El código tolera que las columnas nuevas
-- aún no existan (las detecta), pero la cantidad decimal exige el ensanche de cantidad.

-- 1) compras.observaciones (hoy el frontend las envía pero no se persistían)
SET @c1 := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'compras' AND COLUMN_NAME = 'observaciones');
SET @s1 := IF(@c1 = 0, 'ALTER TABLE compras ADD COLUMN observaciones VARCHAR(500) NULL', 'SELECT 1');
PREPARE st1 FROM @s1; EXECUTE st1; DEALLOCATE PREPARE st1;

-- 2) compras.comprobante_numero (número de factura/remito del proveedor)
SET @c2 := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'compras' AND COLUMN_NAME = 'comprobante_numero');
SET @s2 := IF(@c2 = 0, 'ALTER TABLE compras ADD COLUMN comprobante_numero VARCHAR(50) NULL', 'SELECT 1');
PREPARE st2 FROM @s2; EXECUTE st2; DEALLOCATE PREPARE st2;

-- 3) compras_cont.cantidad: DECIMAL(10,1) -> DECIMAL(14,3) (alineado con M018 / stock_actual)
SET @c3 := (SELECT COLUMN_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'compras_cont' AND COLUMN_NAME = 'cantidad');
SET @s3 := IF(@c3 IS NOT NULL AND @c3 <> 'decimal(14,3)',
  'ALTER TABLE compras_cont MODIFY cantidad DECIMAL(14,3) NOT NULL', 'SELECT 1');
PREPARE st3 FROM @s3; EXECUTE st3; DEALLOCATE PREPARE st3;

-- 4) Índices para "último costo de compra por producto a una fecha"
SET @i1 := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'compras' AND INDEX_NAME = 'idx_compras_estado_fecha');
SET @si1 := IF(@i1 = 0, 'ALTER TABLE compras ADD KEY idx_compras_estado_fecha (estado, fecha)', 'SELECT 1');
PREPARE sti1 FROM @si1; EXECUTE sti1; DEALLOCATE PREPARE sti1;

SET @i2 := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'compras_cont' AND INDEX_NAME = 'idx_compras_cont_producto_compra');
SET @si2 := IF(@i2 = 0, 'ALTER TABLE compras_cont ADD KEY idx_compras_cont_producto_compra (producto_id, compra_id)', 'SELECT 1');
PREPARE sti2 FROM @si2; EXECUTE sti2; DEALLOCATE PREPARE sti2;
