// Catálogos: conductores (y sus teléfonos), vehículos, alias y geocercas.
// Aquí es donde se resuelve la basura que dejó el importador.
import { z } from 'zod';
import { filas, unaFila, consultar, auditar, parametros, fijarParametro, listaDeTelefonos, enTransaccion } from '../db.js';
import { aE164, normalizar } from '../dominio/normalizar.js';
import { esProveedor } from '../dominio/proveedor.js';
import { enviarAviso } from '../infra/whatsapp.js';
import { PRINCIPALES } from '../dominio/avisos.js';
import { programarVarias } from '../dominio/programacion.js';
import {
  estadoContrato, listarVehiculos, fijarContratado,
  proponerContratados, resincronizarAsignaciones,
} from '../dominio/contrato.js';

export default async function catalogos(app) {
  app.addHook('preHandler', app.autenticar);
  const editar = app.exigirRol('admin', 'operador');

  // ── Conductores ───────────────────────────────────────────────────────────
  app.get('/conductores', async (req) => {
    const { buscar = '', sinTelefono } = req.query;
    // en_padron: la pantalla es un espejo de la hoja TELEFONOS del último
    // Excel, no un acumulado de todo lo que alguna vez se subió. Un
    // conductor dado de alta a mano desde el portal nace con en_padron=true
    // y nunca pasa por el importador, así que tampoco desaparece solo.
    return filas(
      `SELECT c.id, c.nombre, c.telefono_e164, c.activo,
              (SELECT count(*)::int FROM conductor_alias a WHERE a.conductor_id = c.id) AS alias,
              (SELECT string_agg(a.alias, ' | ') FROM conductor_alias a WHERE a.conductor_id = c.id) AS como_aparece
         FROM conductor c
        WHERE c.en_padron
          AND ($1 = '' OR c.nombre ILIKE '%' || $1 || '%'
               OR EXISTS (SELECT 1 FROM conductor_alias a WHERE a.conductor_id = c.id AND a.alias ILIKE '%' || $1 || '%'))
          AND ($2::bool IS NOT TRUE OR c.telefono_e164 IS NULL)
        ORDER BY c.telefono_e164 IS NULL DESC, c.nombre
        LIMIT 500`,
      [String(buscar), sinTelefono === '1' || sinTelefono === 'true'],
    );
  });

  app.put('/conductores/:id', { preHandler: [editar] }, async (req, reply) => {
    const datos = z.object({
      nombre: z.string().min(2).optional(),
      telefono: z.string().optional().nullable(),
      activo: z.boolean().optional(),
    }).safeParse(req.body);
    if (!datos.success) return reply.code(400).send({ error: 'Datos inválidos' });

    let e164 = null;
    if (datos.data.telefono) {
      e164 = aE164(datos.data.telefono);
      if (!e164) return reply.code(400).send({ error: 'Teléfono inválido: se esperan 10 dígitos' });
      const ocupado = await unaFila(
        'SELECT id, nombre FROM conductor WHERE telefono_e164 = $1 AND id <> $2',
        [e164, req.params.id],
      );
      if (ocupado) {
        return reply.code(409).send({ error: `Ese teléfono ya es de ${ocupado.nombre}` });
      }
    }

    const c = await unaFila(
      `UPDATE conductor
          SET nombre        = COALESCE($2, nombre),
              telefono_e164 = CASE WHEN $4 THEN $3 ELSE telefono_e164 END,
              activo        = COALESCE($5, activo),
              actualizado_en = now()
        WHERE id = $1
        RETURNING id, nombre, telefono_e164, activo`,
      [req.params.id, datos.data.nombre ?? null, e164,
       Object.hasOwn(datos.data, 'telefono'), datos.data.activo ?? null],
    );
    if (!c) return reply.code(404).send({ error: 'Conductor no encontrado' });

    // Al capturar el teléfono, las asignaciones pendientes de ese conductor
    // se activan solas. Es el flujo natural: llega el dato, arranca el servicio.
    //
    // Y se les programan los marcajes aquí mismo. Activarlas sin programar deja
    // la fila en el tablero como «Sin marcajes» y sin mandar nada: el dato ya
    // llegó, el servicio no arrancó, y no hay forma de notarlo desde la
    // pantalla.
    let reactivadas = 0;
    let programados = 0;
    if (c.telefono_e164) {
      const r = await consultar(
        `UPDATE asignacion SET estado = 'programada'
          WHERE conductor_id = $1 AND estado = 'por_resolver' AND fecha >= current_date
          RETURNING id`,
        [c.id],
      );
      reactivadas = r.rowCount;
      programados = await programarVarias(r.rows.map((f) => f.id));
    }

    await auditar({ usuarioId: req.user.id, accion: 'edita_conductor', entidad: 'conductor', entidadId: c.id, detalle: { reactivadas, programados }, ip: req.ip });
    return { ...c, reactivadas, programados };
  });

  // Fusionar dos conductores que resultaron ser la misma persona
  // (JEOVANI 47 = YOVANNY 47, ERIK 59 = ERI9K 59, LALO 65 = EDUARDO 65).
  app.post('/conductores/:id/fusionar', { preHandler: [editar] }, async (req, reply) => {
    const otro = Number(req.body?.absorberId);
    const id = Number(req.params.id);
    if (!otro || otro === id) return reply.code(400).send({ error: 'absorberId inválido' });

    await consultar('UPDATE conductor_alias SET conductor_id = $1 WHERE conductor_id = $2', [id, otro]);
    await consultar('UPDATE asignacion SET conductor_id = $1 WHERE conductor_id = $2', [id, otro]);
    await consultar('UPDATE conductor SET activo = false WHERE id = $1', [otro]);
    await auditar({ usuarioId: req.user.id, accion: 'fusiona_conductor', entidad: 'conductor', entidadId: id, detalle: { absorbio: otro }, ip: req.ip });
    return { ok: true };
  });

  app.post('/conductores/:id/alias', { preHandler: [editar] }, async (req, reply) => {
    const alias = normalizar(req.body?.alias ?? '');
    if (!alias) return reply.code(400).send({ error: 'Alias vacío' });
    await consultar(
      `INSERT INTO conductor_alias (alias, conductor_id, origen) VALUES ($1, $2, 'manual')
       ON CONFLICT (alias) DO UPDATE SET conductor_id = EXCLUDED.conductor_id`,
      [alias, req.params.id],
    );
    return { ok: true, alias };
  });

  // ── Vehículos ─────────────────────────────────────────────────────────────
  // Los alias de vehículo deciden la factura: '21' y 'V-21' juntos o separados
  // son ~$1,250 al mes de diferencia. Por eso quedan auditados.
  app.get('/vehiculos', async () =>
    filas(
      `SELECT v.id, v.clave, v.activo, v.contratado, v.contratado_en,
              (SELECT string_agg(a.alias, ' | ' ORDER BY a.alias) FROM vehiculo_alias a WHERE a.vehiculo_id = v.id) AS alias
         FROM vehiculo v ORDER BY v.clave`,
    ));

  // ── Alcance del contrato ──────────────────────────────────────────────────
  // El contrato cubre un número fijo de unidades (hoy 30) y el Excel del
  // cliente trae muchas más. Aquí se decide cuáles entran.

  app.get('/contrato', async () => ({
    ...(await estadoContrato()),
    vehiculos: await listarVehiculos(),
  }));

  app.post('/contrato/vehiculos/:id', { preHandler: [editar] }, async (req, reply) => {
    const contratado = z.boolean().parse(req.body?.contratado);
    let v;
    try {
      v = await fijarContratado(Number(req.params.id), contratado);
    } catch (e) {
      // El trigger de la base es quien impone el tope; su mensaje ya viene
      // redactado para el operador ("El contrato cubre 30 unidades y ya…").
      if (e.code === '23514') return reply.code(409).send({ error: e.message });
      throw e;
    }
    if (!v) return reply.code(404).send({ error: 'No encontrado' });

    // Meter o sacar una unidad cambia qué asignaciones corren.
    const movidas = await resincronizarAsignaciones();
    await auditar({
      usuarioId: req.user.id,
      accion: contratado ? 'contrato_alta' : 'contrato_baja',
      entidad: 'vehiculo',
      entidadId: v.id,
      detalle: { clave: v.clave, ...movidas },
      ip: req.ip,
    });
    return { ...v, ...movidas, contrato: await estadoContrato() };
  });

  // Llena los lugares libres con las unidades que más trabajan en el archivo.
  // Es una propuesta para no arrancar sin monitorear nada: el operador la
  // revisa y la cambia. Nunca da de baja lo que alguien ya eligió.
  app.post('/contrato/proponer', { preHandler: [editar] }, async (req) => {
    const r = await proponerContratados();
    const movidas = await resincronizarAsignaciones();
    await auditar({
      usuarioId: req.user.id,
      accion: 'contrato_propuesta',
      entidad: 'vehiculo',
      detalle: { agregadas: r.agregadas.map((a) => a.clave), ...movidas },
      ip: req.ip,
    });
    return { ...r, ...movidas, contrato: await estadoContrato() };
  });

  app.post('/vehiculos/:id/alias', { preHandler: [editar] }, async (req, reply) => {
    const alias = normalizar(req.body?.alias ?? '');
    if (!alias) return reply.code(400).send({ error: 'Alias vacío' });
    await consultar(
      `INSERT INTO vehiculo_alias (alias, vehiculo_id, origen) VALUES ($1, $2, 'manual')
       ON CONFLICT (alias) DO UPDATE SET vehiculo_id = EXCLUDED.vehiculo_id`,
      [alias, req.params.id],
    );
    await auditar({ usuarioId: req.user.id, accion: 'alias_vehiculo', entidad: 'vehiculo', entidadId: Number(req.params.id), detalle: { alias }, ip: req.ip });
    return { ok: true };
  });

  app.post('/vehiculos/:id/fusionar', { preHandler: [app.exigirRol('admin')] }, async (req, reply) => {
    const otro = Number(req.body?.absorberId);
    const id = Number(req.params.id);
    if (!otro || otro === id) return reply.code(400).send({ error: 'absorberId inválido' });

    await consultar('UPDATE vehiculo_alias SET vehiculo_id = $1 WHERE vehiculo_id = $2', [id, otro]);
    await consultar('UPDATE asignacion SET vehiculo_id = $1 WHERE vehiculo_id = $2', [id, otro]);
    await consultar('UPDATE vehiculo SET activo = false WHERE id = $1', [otro]);
    await auditar({ usuarioId: req.user.id, accion: 'fusiona_vehiculo', entidad: 'vehiculo', entidadId: id, detalle: { absorbio: otro }, ip: req.ip });
    return { ok: true, aviso: 'Fusionar unidades cambia el conteo facturable del mes en curso' };
  });

  // ── Geocercas ─────────────────────────────────────────────────────────────
  //  Los puntos de filtro. Sin ninguno dada de alta, la ubicación del marcaje 3
  //  se recibe y se guarda, pero no se compara contra nada: el semáforo sale
  //  verde por haber contestado a tiempo aunque el conductor esté en su casa.
  //
  //  Cada geocerca se cuenta con cuántos marcajes ha validado. Es lo único que
  //  distingue un punto bien puesto de uno con las coordenadas al revés: si
  //  lleva semanas en cero, nadie está pasando por ahí y algo está mal.
  app.get('/geocercas', async () =>
    filas(
      `SELECT g.*,
              (SELECT count(*)::int FROM marcaje m WHERE m.geocerca_id = g.id) AS usos,
              (SELECT count(*)::int FROM marcaje m
                WHERE m.geocerca_id = g.id AND m.dentro_geocerca) AS dentro
         FROM geocerca g ORDER BY g.nombre`,
    ));

  app.post('/geocercas', { preHandler: [editar] }, async (req, reply) => {
    const datos = z.object({
      nombre: z.string().min(2),
      latitud: z.number().min(-90).max(90),
      longitud: z.number().min(-180).max(180),
      radioM: z.number().int().min(50).max(5000).default(300),
    }).safeParse(req.body);
    if (!datos.success) return reply.code(400).send({ error: 'Datos inválidos' });
    const { nombre, latitud, longitud, radioM } = datos.data;
    const g = await unaFila(
      `INSERT INTO geocerca (nombre, latitud, longitud, radio_m) VALUES ($1, $2, $3, $4)
       ON CONFLICT (nombre) DO UPDATE
         SET latitud = EXCLUDED.latitud, longitud = EXCLUDED.longitud, radio_m = EXCLUDED.radio_m
       RETURNING *`,
      [nombre, latitud, longitud, radioM],
    );
    await auditar({
      usuarioId: req.user.id, accion: 'guarda_geocerca', entidad: 'geocerca',
      entidadId: g.id, detalle: { nombre, latitud, longitud, radioM }, ip: req.ip,
    });
    return g;
  });

  // Apagar en vez de borrar: un marcaje ya validado apunta a su geocerca con
  // una llave foránea, y borrarla dejaría la evidencia de ese día sin el punto
  // contra el que se midió.
  app.put('/geocercas/:id', { preHandler: [editar] }, async (req, reply) => {
    const datos = z.object({ activo: z.boolean() }).safeParse(req.body);
    if (!datos.success) return reply.code(400).send({ error: 'Datos inválidos' });
    const g = await unaFila(
      'UPDATE geocerca SET activo = $2 WHERE id = $1 RETURNING *',
      [Number(req.params.id), datos.data.activo],
    );
    if (!g) return reply.code(404).send({ error: 'No existe esa geocerca' });
    await auditar({
      usuarioId: req.user.id, accion: 'activa_geocerca', entidad: 'geocerca',
      entidadId: g.id, detalle: { activo: datos.data.activo }, ip: req.ip,
    });
    return g;
  });

  // Los marcajes que ya se midieron contra ella conservan su distancia y su
  // dentro/fuera; sólo pierden la referencia al punto. Sin soltar esa llave
  // foránea primero, la base rechaza el DELETE.
  app.delete('/geocercas/:id', { preHandler: [editar] }, async (req, reply) => {
    const id = Number(req.params.id);
    const g = await enTransaccion(async (cliente) => {
      await cliente.query('UPDATE marcaje SET geocerca_id = NULL WHERE geocerca_id = $1', [id]);
      const r = await cliente.query('DELETE FROM geocerca WHERE id = $1 RETURNING id, nombre', [id]);
      return r.rows[0];
    });
    if (!g) return reply.code(404).send({ error: 'No existe esa geocerca' });
    await auditar({
      usuarioId: req.user.id, accion: 'elimina_geocerca', entidad: 'geocerca',
      entidadId: g.id, detalle: { nombre: g.nombre }, ip: req.ip,
    });
    return g;
  });

  //  De dónde salen las coordenadas buenas. Teclearlas de Google Maps es
  //  adivinar dónde se para de verdad el conductor; las que ya mandaron los
  //  conductores son el punto real, medido en el lugar. Se listan las del
  //  marcaje 3 para poder convertir una en geocerca de un clic.
  app.get('/geocercas/recibidas', async () =>
    filas(
      `SELECT m.id, m.latitud, m.longitud, m.respondido_en,
              m.distancia_m, m.dentro_geocerca,
              r.nombre AS ruta, r.parada_inicial, c.nombre AS conductor
         FROM marcaje m
         JOIN asignacion a ON a.id = m.asignacion_id
         JOIN ruta r       ON r.id = a.ruta_id
         LEFT JOIN conductor c ON c.id = a.conductor_id
        WHERE m.numero = 3 AND m.latitud IS NOT NULL
        ORDER BY m.respondido_en DESC NULLS LAST
        LIMIT 40`,
    ));

  // ── Rutas ─────────────────────────────────────────────────────────────────
  app.get('/rutas', async (req) =>
    filas(
      `SELECT id, nombre, turno, hora_monitoreo, hora_salida, parada_inicial, seccion, encargado, activo
         FROM ruta WHERE ($1 = '' OR turno = $1) ORDER BY turno, hora_monitoreo, nombre`,
      [String(req.query.turno ?? '')],
    ));

  // ── Parámetros (precios, tarifas, umbrales) ───────────────────────────────
  // Tres familias son del proveedor y de nadie más:
  //
  //   tarifa.*         lo que el servicio cuesta (Meta, tipo de cambio)
  //   precio.*         cómo se arma lo que el cliente paga
  //   limite.vehiculos cuántas unidades cubre el contrato
  //
  // Las dos primeras juntas dan el margen con una resta. La tercera mueve el
  // importe de la factura, así que la fija quien vende, no quien compra: al
  // cliente se le enseña el número ya hecho en Mi cuenta.
  //
  // Se filtra aquí y no en la vista: la vista no es una barrera, quien tenga
  // sesión puede pegarle a la ruta a mano.
  const SOLO_PROVEEDOR = (clave) =>
    clave.startsWith('tarifa.') || clave.startsWith('precio.') || clave === 'limite.vehiculos'
    // La tarjeta es un mensaje cobrado de más por cada alerta: prenderla
    // mueve el costo que el precio da por hecho.
    || clave === 'aviso.tarjeta_contacto';

  // Los tres retrasos son «cuántos minutos después del marcaje anterior», y en
  // negativo eso no quiere decir nada: querría decir antes del anterior, o sea
  // los mensajes cruzados que la cascada vino a quitar. programacion.js ya los
  // recorta a cero, pero entonces la pantalla enseñaría un número y el sistema
  // usaría otro. Mejor no dejarlo guardar.
  const NO_NEGATIVO = /^marcaje[234]\.retraso_min$/;

  app.get('/parametros', async (req) => {
    const todos = await parametros();
    if (esProveedor(req)) return todos;
    return Object.fromEntries(Object.entries(todos).filter(([c]) => !SOLO_PROVEEDOR(c)));
  });

  app.put('/parametros/:clave', { preHandler: [app.exigirRol('admin')] }, async (req, reply) => {
    if (!Object.hasOwn(req.body ?? {}, 'valor')) {
      return reply.code(400).send({ error: 'Falta el valor' });
    }
    if (SOLO_PROVEEDOR(req.params.clave) && !esProveedor(req)) {
      return reply.code(403).send({ error: 'Sin permisos para esta operación' });
    }
    if (NO_NEGATIVO.test(req.params.clave) && !(Number(req.body.valor) >= 0)) {
      return reply.code(400).send({ error: 'Los minutos de espera no pueden ser negativos' });
    }
    // Hasta 5 números para el aviso de rojo. Más que eso ya no es "avísale a
    // Beto y a Poncho", es una lista de correo — y cada uno de más es un
    // aviso más que se paga si sale por plantilla.
    if (req.params.clave === 'aviso.encargado_telefono' && listaDeTelefonos(req.body.valor).length > 5) {
      return reply.code(400).send({ error: 'Máximo 5 números para el aviso' });
    }
    // Cambiar precio.* es ejercer la Cláusula Cuarta: queda en bitácora.
    await fijarParametro(req.params.clave, req.body.valor);
    await auditar({
      usuarioId: req.user.id, accion: 'cambia_parametro', entidad: 'parametro',
      detalle: { clave: req.params.clave, valor: req.body.valor }, ip: req.ip,
    });
    return { ok: true };
  });

  // ── Prueba del aviso ──────────────────────────────────────────────────────
  // El aviso de rojo se manda como texto libre, y Meta sólo lo entrega si ese
  // número escribió al del sistema en las últimas 24 h. Un encargado no
  // escribe nunca, así que el aviso se apaga solo al día siguiente y el error
  // se queda en el log: se configura el número, se ve que llega, y meses
  // después nadie sabe que dejó de llegar. Esto es para comprobarlo cuando se
  // quiera, sin esperar a que haya un rojo de verdad.
  app.post('/alertas/prueba', { preHandler: [app.exigirRol('admin')] }, async (req, reply) => {
    const p = await parametros();
    const telefonos = listaDeTelefonos(p['aviso.encargado_telefono']);
    if (!telefonos.length) return reply.code(400).send({ error: 'No hay número configurado' });

    // Se prueba el camino completo, respaldo incluido: lo que interesa saber
    // no es si el texto libre sale —casi nunca sale— sino si el aviso LLEGA.
    // Cada número se prueba por separado: que uno falle no debe esconder que
    // los otros sí funcionan. Sólo los PRINCIPALES primeros tienen
    // respaldo de plantilla, igual que en el aviso real — ver dominio/avisos.js.
    const plantilla = String(p['wa.plantilla_alerta'] ?? 'alerta_sin_respuesta');
    const resultados = [];
    for (const [i, telefono] of telefonos.entries()) {
      const principal = i < PRINCIPALES;
      const respaldo = principal
        ? { plantilla, variables: ['1', 'PRUEBA — esto es sólo una comprobación, no hay ningún marcaje en rojo'] }
        : null;
      const r = await enviarAviso(
        telefono,
        '🔔 Prueba de alertas · Monitoreo de Rutas.\n\nSi lees esto, los avisos de rojo van a llegar a este número.',
        respaldo,
      );
      resultados.push(r.ok
        ? { telefono, ok: true, canal: r.canal, costoUsd: r.costoUsd, principal }
        : {
          telefono,
          ok: false,
          canal: r.canal,
          principal,
          // Que falle la plantilla casi siempre es que no existe o no está
          // aprobada. Vale la pena decirlo con su nombre: si no, el
          // administrador se pone a revisar el token, que está bien. A los
          // secundarios no se les intenta la plantilla, así que ahí el
          // motivo casi siempre es simplemente "ventana cerrada".
          error: principal && r.canal === 'plantilla'
            ? `El texto libre no entró (la ventana de 24 h está cerrada) y la plantilla de respaldo «${plantilla}» tampoco: ${r.error}`
            : r.error,
          codigo: r.codigo ?? null,
        });
    }

    await auditar({
      usuarioId: req.user.id, accion: 'prueba_alerta', entidad: 'parametro',
      detalle: { resultados }, ip: req.ip,
    });

    return { ok: resultados.every((r) => r.ok), resultados };
  });

  // ── Reiniciar operación (solo el proveedor) ─────────────────────────────────
  //
  // Borra conductores, unidades y todo lo que cuelga de ellos: asignaciones,
  // marcajes, mensajes. Es para limpiar datos de prueba antes de ir a
  // producción de verdad —no hay «deshacer»—. No cuelga del rol 'admin' a
  // propósito: el admin del cliente puede dar de alta gente, no borrar la
  // operación entera. Sólo la cuenta del proveedor (ADMIN_CORREO) la ve.
  //
  // El parámetro exigirConfirmacion no es adorno: protege contra un clic de
  // más o un doble envío, no contra quien no debería estar aquí —eso ya lo
  // hace esProveedor()—.
  app.post('/reiniciar-todo', async (req, reply) => {
    if (!esProveedor(req)) return reply.code(403).send({ error: 'Sin permisos para esta operación' });
    if (req.body?.confirmar !== 'BORRAR TODO') {
      return reply.code(400).send({ error: 'Falta confirmar: manda { confirmar: "BORRAR TODO" }' });
    }

    const conteo = await enTransaccion(async (cliente) => {
      const tablas = ['mensaje_saliente', 'mensaje_entrante', 'asignacion', 'conductor', 'vehiculo'];
      const resultado = {};
      for (const tabla of tablas) {
        const { rowCount } = await cliente.query(`DELETE FROM ${tabla}`);
        resultado[tabla] = rowCount;
      }
      return resultado;
    });

    await auditar({
      usuarioId: req.user.id, accion: 'reiniciar_todo', entidad: 'sistema',
      detalle: conteo, ip: req.ip,
    });

    return { ok: true, borrados: conteo };
  });
}
