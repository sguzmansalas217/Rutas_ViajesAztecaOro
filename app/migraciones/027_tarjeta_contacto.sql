-- ============================================================================
--  027 · La tarjeta de contacto de las alertas se vuelve opcional
--
--  Desde el 1 oct 2026 Meta cobra también el texto libre, y la tarjeta
--  «Llamar» es un mensaje aparte por cada número que recibe la alerta. En
--  noviembre fueron 594 tarjetas, una por cada alerta que salió como texto
--  libre. El teléfono ya va dentro de la alerta (+52 449 …) y WhatsApp lo
--  subraya: se toca y da la opción de llamar. Las alertas por plantilla nunca
--  llevaron tarjeta y así se han atendido.
--
--  Por omisión false: se deja de mandar. Si en algún celular el número no sale
--  tocable, se vuelve a prender desde la pantalla de Alertas.
-- ============================================================================
INSERT INTO parametro (clave, valor, descripcion) VALUES
  ('aviso.tarjeta_contacto', 'false',
   'Mandar la tarjeta de contacto «Llamar» después de cada alerta (1 mensaje más por número, se cobra)')
ON CONFLICT (clave) DO NOTHING;
