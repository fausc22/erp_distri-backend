-- Registro de envíos de facturas por WhatsApp / mail
CREATE TABLE IF NOT EXISTS envios_comprobante (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  venta_id INT NOT NULL,
  cliente_id INT NULL,
  canal ENUM('whatsapp','email') NOT NULL,
  destino VARCHAR(255) NOT NULL,
  empleado_id INT NULL,
  empleado_nombre VARCHAR(120) NULL,
  estado ENUM('enviado','error') NOT NULL,
  detalle VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_envios_venta (venta_id),
  KEY idx_envios_cliente (cliente_id),
  KEY idx_envios_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
