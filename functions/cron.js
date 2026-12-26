const { onSchedule } = require("firebase-functions/v2/scheduler");
const { getFirestore } = require("firebase-admin/firestore");
const { sendWhatsAppMessage } = require("./wasender");

const isValidIsoDate = (fecha) => {
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const [y, m, d] = fecha.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const getEstudioConfig = async (db) => {
  const snap = await db.collection('configuracion').doc('estudio').get();
  if (!snap.exists) return { enPausa: false, pausasHistorial: [] };
  return snap.data() || { enPausa: false, pausasHistorial: [] };
};

const claseCaeEnPausaHistorial = (fechaIso, classStartMs, pausasHistorial = []) => {
  if (!Array.isArray(pausasHistorial) || pausasHistorial.length === 0) return false;
  for (const p of pausasHistorial) {
    if (!p || !isValidIsoDate(p.inicio)) continue;
    if (p.fin && isValidIsoDate(p.fin) && fechaIso >= p.inicio && fechaIso <= p.fin) {
      return true;
    }
    if (p.fechaReanudacion === fechaIso && typeof p.reanudadoEn === 'number' && !Number.isNaN(classStartMs)) {
      if (p.inicio === fechaIso && typeof p.pausadoEn === 'number') {
        if (classStartMs >= p.pausadoEn && classStartMs < p.reanudadoEn) return true;
      } else if (classStartMs < p.reanudadoEn) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Escribe operaciones en Firestore particionadas en lotes <= 450 para evitar el límite de 500 ops por batch (BUG-048).
 */
const commitBatchedOperations = async (db, operations, maxOpsPerBatch = 450) => {
  for (let i = 0; i < operations.length; i += maxOpsPerBatch) {
    const chunk = operations.slice(i, i + maxOpsPerBatch);
    const batch = db.batch();
    for (const op of chunk) {
      if (op.type === 'update') {
        batch.update(op.ref, op.data);
      } else if (op.type === 'delete') {
        batch.delete(op.ref);
      } else {
        batch.set(op.ref, op.data);
      }
    }
    await batch.commit();
  }
};

const commitBatchedSets = async (db, items, maxOpsPerBatch = 450) => {
  return commitBatchedOperations(
    db,
    items.map((item) => ({ type: 'set', ref: item.ref, data: item.data })),
    maxOpsPerBatch
  );
};

exports.dailyPaymentReminders = onSchedule({
  schedule: '0 9 * * *', // 9:00 AM every day
  timeZone: 'America/Argentina/Buenos_Aires'
}, async (event) => {
  const db = getFirestore();
  const hoyUtc3 = new Date(new Date().getTime() - (3 * 3600000));
  hoyUtc3.setUTCHours(0,0,0,0);
  const hoyStr = `${hoyUtc3.getUTCFullYear()}-${String(hoyUtc3.getUTCMonth()+1).padStart(2,'0')}-${String(hoyUtc3.getUTCDate()).padStart(2,'0')}`;

  try {
    // 0. Si el estudio está en pausa/vacaciones, no enviar WhatsApps ni Push de vencimiento
    const estudioConfig = await getEstudioConfig(db);
    if (estudioConfig.enPausa === true) {
      console.log('[Cron] Estudio en pausa — omitiendo dailyPaymentReminders (WhatsApp y Push).');
      return;
    }

    // 1. Obtener precios actualizados de la academia
    const configPreciosDoc = await db.collection('configuracion').doc('precios').get();
    const precios = configPreciosDoc.exists ? configPreciosDoc.data() : { plan_4_clases: 0, plan_8_clases: 0, plan_12_clases: 0 };

    const usersSnap = await db.collection('usuarios')
      .where('rol', '==', 'alumno')
      .where('estado', '==', 'activo')
      .get();

    const notifOps = [];
    const wpQueue = [];

    for (const docSnap of usersSnap.docs) {
      const user = docSnap.data();
      if (!isValidIsoDate(user.vencimiento_pago)) continue;

      const venc = new Date(user.vencimiento_pago + 'T12:00:00Z');
      const vencUtc3 = new Date(venc.getTime() - (3 * 3600000));
      vencUtc3.setUTCHours(0,0,0,0);

      const diffDays = Math.round((vencUtc3.getTime() - hoyUtc3.getTime()) / (1000 * 60 * 60 * 24));

      let titulo = null;
      let mensaje = null;
      let reminderType = null;
      let wpTexto = null;

      const primerNombre = (user.nombre || 'Hola').trim().split(' ')[0];
      const plan = user.plan || 8;
      const monto = (plan === 4 ? precios.plan_4_clases : (plan === 12 ? precios.plan_12_clases : precios.plan_8_clases)) || 0;
      const montoStr = monto.toLocaleString('es-AR');

      // Formatear vencimiento en DD-MM-YYYY
      const parts = user.vencimiento_pago.split('-');
      const fechaVencArg = parts.length === 3 ? `${parts[2]}-${parts[1]}-${parts[0]}` : user.vencimiento_pago;

      if (diffDays === 7) {
        titulo = "Aviso de Vencimiento";
        mensaje = "Tu mes de clases vence en 1 semana. Recordá abonar para mantener tu cupo.";
        reminderType = '7d';
        wpTexto = `¡Hola, ${primerNombre}! Esperamos que estés disfrutando tus clases en Loto Pilates. 🌸\n\nTe escribimos para recordarte que tu mes vence en una semana, el próximo ${fechaVencArg}.\n\nTu abono mensual (${plan} clases) es de $${montoStr}.\n\nSi querés renovar para asegurar tu horario el próximo mes, podés transferir a nuestro Alias: Belenpilates y enviarnos el comprobante por acá. ¡Muchas gracias!`;
      } else if (diffDays === 3) {
        titulo = "Aviso de Vencimiento";
        mensaje = "Tu mes de clases vence en 3 días.";
        reminderType = '3d';
        wpTexto = `¡Hola, ${primerNombre}! ¿Cómo estás? 🌸\n\nTe recordamos que tu cuota en Loto Pilates vence en 3 días (${fechaVencArg}).\n\nEl valor para renovar tu plan de ${plan} clases es de $${montoStr}.\nAlias para transferir: Belenpilates\n\nQuedamos a la espera de tu comprobante para mantener tu lugar reservado. ¡Te esperamos en clase!`;
      } else if (diffDays === 0) {
        titulo = "Mes Vencido";
        mensaje = "Tu mes de clases vence HOY. Por favor, regularizá tu pago para renovar tus clases.";
        reminderType = '0d';
        wpTexto = `¡Hola, ${primerNombre}! Te avisamos que tu mes de clases vence HOY (${fechaVencArg}). 🌸\n\nRecordá que para poder continuar asistiendo y mantener tus turnos fijos asignados, es necesario regularizar la cuota correspondiente a tu plan de ${plan} clases ($${montoStr}).\n\nAlias para transferir: Belenpilates\nPor favor, envianos el comprobante ni bien realices la transferencia para actualizar tu ficha. ¡Muchas gracias!`;
      }

      // 1. Notificación Push en la App con ID determinístico sin sobrescribir leida: true (BUG-033 / BUG-050)
      if (titulo && mensaje) {
        const notifId = `notif_pago_${docSnap.id}_${hoyStr}_${reminderType}`;
        const notifRef = db.collection('notificaciones').doc(notifId);
        const existingSnap = await notifRef.get();
        if (!existingSnap.exists) {
          notifOps.push({
            ref: notifRef,
            data: {
              usuarioId: docSnap.id,
              tipo: diffDays === 0 ? 'vencido' : 'vencimiento_proximo',
              titulo: titulo,
              mensaje: mensaje,
              leida: false,
              fecha: new Date().toISOString()
            }
          });
        }
      }

      // 2. Notificación por WhatsApp
      if (wpTexto && user.telefono) {
        wpQueue.push({
          uid: docSnap.id,
          nombre: user.nombre,
          telefono: user.telefono,
          texto: wpTexto,
          reminderType: reminderType,
          hoyStr: hoyStr
        });
      }
    }

    // Aislar escritura de notificaciones Push (particionada <=450) para nunca abortar la cola de WhatsApp (BUG-048)
    if (notifOps.length > 0) {
      try {
        await commitBatchedSets(db, notifOps);
        console.log(`[Cron] Se crearon ${notifOps.length} notificaciones push de pago.`);
      } catch (pushErr) {
        console.error("[Cron] Error al guardar notificaciones push de pago:", pushErr);
      }
    }

    // Procesar cola de WhatsApp de forma secuencial y protegida
    if (wpQueue.length > 0) {
      console.log(`[Cron WP] Procesando ${wpQueue.length} mensajes de WhatsApp pendientes...`);
      for (const item of wpQueue) {
        try {
          const logId = `${item.uid}_${item.hoyStr}_${item.reminderType}`;
          const logRef = db.collection('whatsapp_logs').doc(logId);
          const logSnap = await logRef.get();

          if (logSnap.exists && logSnap.data()?.exito === true) {
            console.log(`[Cron WP] Mensaje ya enviado hoy a ${item.nombre} (${logId})`);
            continue;
          }

          const res = await sendWhatsAppMessage(item.telefono, item.texto);

          await logRef.set({
            usuarioId: item.uid,
            nombre: item.nombre,
            telefono: item.telefono,
            tipo: item.reminderType,
            fecha: item.hoyStr,
            timestamp: new Date().toISOString(),
            exito: res.success,
            error: res.error || null
          });

          // Pausa de 1.5 segundos entre mensajes para cuidar la sesión de WhatsApp
          await new Promise(resolve => setTimeout(resolve, 1500));
        } catch (itemErr) {
          console.error(`[Cron WP] Error al enviar mensaje individual a ${item.nombre}:`, itemErr);
        }
      }
      console.log(`[Cron WP] Finalizado envío de mensajes de WhatsApp.`);
    }
  } catch (error) {
    console.error("[Cron] Error en dailyPaymentReminders:", error);
  }
});

exports.hourlyClassReminders = onSchedule({
  schedule: '*/30 * * * *', // Every 30 minutes
  timeZone: 'America/Argentina/Buenos_Aires'
}, async (event) => {
  const db = getFirestore();
  const d = new Date();
  
  const utc3Time = new Date(d.getTime() - (3 * 3600000));
  // Redondear al bloque de 30 min más cercano para tolerar jitter de Cloud Scheduler (BUG-030)
  const THIRTY_MIN_MS = 30 * 60 * 1000;
  const roundedUtc3Ms = Math.round(utc3Time.getTime() / THIRTY_MIN_MS) * THIRTY_MIN_MS;
  
  const getTarget = (hoursAhead) => {
    const t = new Date(roundedUtc3Ms + (hoursAhead * 3600000));
    const tDate = `${t.getUTCFullYear()}-${String(t.getUTCMonth()+1).padStart(2,'0')}-${String(t.getUTCDate()).padStart(2,'0')}`;
    const tHour = `${String(t.getUTCHours()).padStart(2,'0')}:${String(t.getUTCMinutes()).padStart(2,'0')}`;
    return { t, tDate, tHour };
  };

  const tgt2 = getTarget(2);
  const tgt4 = getTarget(4);
  const tgt24 = getTarget(24);

  const diasMapLargo = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const t2DayStr = diasMapLargo[tgt2.t.getUTCDay()];
  const t4DayStr = diasMapLargo[tgt4.t.getUTCDay()];
  const t24DayStr = diasMapLargo[tgt24.t.getUTCDay()];

  try {
    // Si el estudio está en pausa/vacaciones, no enviar recordatorios de clase
    const estudioConfig = await getEstudioConfig(db);
    if (estudioConfig.enPausa === true) {
      console.log('[Cron] Estudio en pausa — omitiendo hourlyClassReminders.');
      return;
    }

    const snapFeriados = await db.collection('feriados').get();
    const feriadosGlobales = snapFeriados.docs.map(doc => doc.id);

    const usersSnap = await db.collection('usuarios')
      .where('rol', '==', 'alumno')
      .where('estado', '==', 'activo')
      .get();

    const notifOps = [];

    for (const docSnap of usersSnap.docs) {
      const user = docSnap.data();
      // Sin vencimiento_pago válido no corresponde enviar recordatorios de clase (BUG-031 / BUG-049)
      if (!isValidIsoDate(user.vencimiento_pago)) continue;

      const canceladas = user.clases_canceladas || [];
      const extra = user.clases_extra || [];
      const fijos = user.turnos_fijos || user.turnosFijos || [];
      const feriadosUser = user.feriados_disfrutados || [];
      const historial = user.historial_asistencias || [];
      const clasesRestantes = user.clases_restantes ?? 0;

      let vencDate = new Date(user.vencimiento_pago + 'T12:00:00Z');
      vencDate = new Date(vencDate.getTime() - (3 * 3600000));
      vencDate.setUTCHours(0,0,0,0);
      if (Number.isNaN(vencDate.getTime())) continue;

      const targets = [
        { type: '2h', date: tgt2.tDate, hour: tgt2.tHour, dayStr: t2DayStr, timeObj: tgt2.t },
        { type: '4h', date: tgt4.tDate, hour: tgt4.tHour, dayStr: t4DayStr, timeObj: tgt4.t },
        { type: '24h', date: tgt24.tDate, hour: tgt24.tHour, dayStr: t24DayStr, timeObj: tgt24.t }
      ];

      for (let t of targets) {
        const idClase = `${t.date}_${t.hour}`;
        
        const tDateOnly = new Date(t.timeObj.getTime());
        tDateOnly.setUTCHours(0,0,0,0);
        if (tDateOnly.getTime() > vencDate.getTime()) continue;

        // Omitir si ya avisó inasistencia, ya dio presente o figura ausente (BUG-031)
        const yaRegistrado = historial.some(h => h.fecha === t.date && h.hora === t.hour);
        if (yaRegistrado) continue;

        let tieneClase = false;
        
        const esFijo = fijos.some(f => f.dia === t.dayStr && f.hora === t.hour);
        const esExtra = extra.includes(idClase);

        if (esExtra) {
          // Respetar cancelaciones también sobre clases_extra (BUG-049)
          if (!canceladas.includes(idClase) && !feriadosGlobales.includes(t.date)) {
            tieneClase = true;
          }
        } else if (esFijo) {
          // Para turnos fijos exigir saldo disponible (BUG-031)
          if (clasesRestantes > 0 && !canceladas.includes(idClase) && !feriadosGlobales.includes(t.date) && !feriadosUser.includes(t.date)) {
            tieneClase = true;
          }
        }

        if (tieneClase) {
          let titulo = "Recordatorio de Clase";
          let mensaje = "";
          
          if (t.type === '2h') {
            titulo = "Asistencia Habilitada";
            mensaje = `Ya podés marcar el presente a tu clase de las ${t.hour} hs. ¡Te esperamos!`;
          } else if (t.type === '4h') {
            mensaje = `Recordá que tenés clase HOY a las ${t.hour} hs.`;
          } else if (t.type === '24h') {
            mensaje = `Recordá que tenés clase MAÑANA a las ${t.hour} hs.`;
          }

          const notifId = `notif_clase_${docSnap.id}_${idClase}_${t.type}`;
          const notifRef = db.collection('notificaciones').doc(notifId);
          // Preservar estado leida: true si el documento ya fue creado en una ejecución previa (BUG-050)
          const existingSnap = await notifRef.get();
          if (!existingSnap.exists) {
            notifOps.push({
              ref: notifRef,
              data: {
                usuarioId: docSnap.id,
                tipo: 'clase',
                titulo: titulo,
                mensaje: mensaje,
                leida: false,
                fecha: new Date().toISOString()
              }
            });
          }
        }
      }
    }

    if (notifOps.length > 0) {
      await commitBatchedSets(db, notifOps);
      console.log(`[Cron] Se crearon ${notifOps.length} recordatorios de clases.`);
    }
  } catch (error) {
    console.error("[Cron] Error en hourlyClassReminders:", error);
  }
});

/**
 * Barrido Automático de Inasistencias en el servidor (reemplaza al Lazy Sweep del cliente).
 * Corre cada hora a los :15 de Lunes a Viernes entre 09:15 y 23:15 (Argentina UTC-3).
 * Revisa los últimos 7 días en orden cronológico, respeta +1h real, feriados (fail-closed),
 * fecha_registro, ultimo_pago_timestamp, vencimiento_pago, clases_canceladas y ausente_avisado.
 */
exports.hourlyAbsenceSweep = onSchedule({
  schedule: '15 9-23 * * 1-5',
  timeZone: 'America/Argentina/Buenos_Aires'
}, async (event) => {
  const db = getFirestore();
  const ahoraMs = Date.now();
  const argDate = new Date(ahoraMs - (3 * 3600000));

  const currentHourDecimal = argDate.getUTCHours() + (argDate.getUTCMinutes() / 60);
  const diasMapLargo = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

  // Verificar estado de pausa del estudio (fail-closed)
  let pausasHistorial = [];
  try {
    const estudioConfig = await getEstudioConfig(db);
    if (estudioConfig.enPausa === true) {
      console.log("[Cron Sweep] Estudio en pausa — omitiendo barrido automático de inasistencias.");
      return;
    }
    pausasHistorial = Array.isArray(estudioConfig.pausasHistorial) ? estudioConfig.pausasHistorial : [];
  } catch (error) {
    console.error("[Cron Sweep] Error al leer configuracion/estudio — abortando barrido (fail-closed):", error);
    return;
  }

  // Cargar feriados globales en modo fail-closed: si falla, abortar sin penalizar
  let feriadosGlobales = [];
  try {
    const snapFeriados = await db.collection('feriados').get();
    feriadosGlobales = snapFeriados.docs.map(docSnap => docSnap.id);
  } catch (error) {
    console.error("[Cron Sweep] Error al leer feriados — abortando barrido (fail-closed):", error);
    return;
  }

  try {
    const usersSnap = await db.collection('usuarios')
      .where('rol', '==', 'alumno')
      .where('estado', '==', 'activo')
      .get();

    const operations = [];
    let modificaciones = 0;

    for (const docSnap of usersSnap.docs) {
      const usuario = docSnap.data();
      if (usuario.rol !== 'alumno' || usuario.estado === 'inactivo') continue;
      if (!isValidIsoDate(usuario.vencimiento_pago)) continue;

      const fechaRegistroDate = usuario.fecha_registro ? new Date(usuario.fecha_registro) : null;
      const tieneFechaRegistroValida = fechaRegistroDate && !Number.isNaN(fechaRegistroDate.getTime());
      const ultimoPagoMs = typeof usuario.ultimo_pago_timestamp === 'number' && Number.isFinite(usuario.ultimo_pago_timestamp)
        ? usuario.ultimo_pago_timestamp
        : null;

      let limiteInferiorMs = null;
      if (tieneFechaRegistroValida) {
        limiteInferiorMs = fechaRegistroDate.getTime();
      }
      if (ultimoPagoMs !== null) {
        // No descontar clases del nuevo ciclo pagado por faltas anteriores al último pago
        limiteInferiorMs = limiteInferiorMs === null ? ultimoPagoMs : Math.max(limiteInferiorMs, ultimoPagoMs);
      }

      let clasesRestantes = usuario.clases_restantes ?? 0;
      let historial = (usuario.historial_asistencias || []).map(h => ({ ...h }));
      let userModified = false;
      const nuevasInasistencias = [];

      const turnosFijos = usuario.turnos_fijos || usuario.turnosFijos || [];
      const clasesExtra = usuario.clases_extra || [];
      const clasesCanceladas = usuario.clases_canceladas || [];
      const feriadosDisfrutados = usuario.feriados_disfrutados || [];

      // Chequear los últimos 7 días en orden cronológico (más antiguo primero: i=7 -> i=0)
      for (let i = 7; i >= 0; i--) {
        const iterDate = new Date(Date.UTC(
          argDate.getUTCFullYear(),
          argDate.getUTCMonth(),
          argDate.getUTCDate() - i
        ));

        const dayIndex = iterDate.getUTCDay();
        const iterStringLargo = diasMapLargo[dayIndex];
        const fechaIsoString = `${iterDate.getUTCFullYear()}-${String(iterDate.getUTCMonth() + 1).padStart(2, '0')}-${String(iterDate.getUTCDate()).padStart(2, '0')}`;

        // Omitir fechas posteriores al vencimiento del abono
        if (fechaIsoString > usuario.vencimiento_pago) continue;

        const fijosDelDia = turnosFijos
          .filter(t => t.dia === iterStringLargo && typeof t.hora === 'string')
          .map(t => ({ hora: t.hora, esExtra: false }));
        const extrasDelDia = clasesExtra
          .filter(e => typeof e === 'string' && e.startsWith(fechaIsoString + '_'))
          .map(e => ({ hora: e.split('_')[1], esExtra: true }))
          .filter(e => Boolean(e.hora));

        const clasesDelDia = [...fijosDelDia, ...extrasDelDia].sort((a, b) => a.hora.localeCompare(b.hora));

        for (const clase of clasesDelDia) {
          const classStartDate = new Date(`${fechaIsoString}T${clase.hora}:00-03:00`);
          const classStartMs = classStartDate.getTime();

          // Omitir clases que cayeron durante una pausa/vacaciones previa del estudio
          if (claseCaeEnPausaHistorial(fechaIsoString, classStartMs, pausasHistorial)) {
            continue;
          }

          // Omitir clases anteriores a la fecha/hora de registro o al último pago
          if (limiteInferiorMs !== null) {
            if (!Number.isNaN(classStartMs) && classStartMs < limiteInferiorMs) {
              continue;
            }
          }

          // Incluir minutos reales en el cálculo de +1h
          const [classHourPart, classMinPart] = clase.hora.split(':');
          const classStartDecimal = parseInt(classHourPart, 10) + ((parseInt(classMinPart, 10) || 0) / 60);

          let claseYaPaso = false;
          if (i === 0) {
            if (currentHourDecimal >= classStartDecimal + 1) {
              claseYaPaso = true;
            }
          } else {
            claseYaPaso = true;
          }

          if (!claseYaPaso) continue;

          const idTurnoUnico = `${fechaIsoString}_${clase.hora}`;

          // Respetar feriados globales y cancelaciones tanto para fijos como extra
          if (feriadosGlobales.includes(fechaIsoString)) continue;
          if (clasesCanceladas.includes(idTurnoUnico)) continue;
          if (!clase.esExtra && feriadosDisfrutados.includes(fechaIsoString)) continue;

          const registroExistente = historial.find(h => h.fecha === fechaIsoString && h.hora === clase.hora);

          if (registroExistente && registroExistente.estado === 'ausente_avisado' && !registroExistente.descontada) {
            // El alumno avisó con anticipación: efectivizar descuento con piso en 0 sin notificar
            registroExistente.estado = 'ausente';
            registroExistente.descontada = true;
            if (!clase.esExtra) {
              clasesRestantes = Math.max(0, clasesRestantes - 1);
            }
            userModified = true;
          } else if (!registroExistente) {
            if (clase.esExtra || clasesRestantes > 0) {
              historial.push({
                fecha: fechaIsoString,
                hora: clase.hora,
                estado: 'ausente',
                descontada: true,
                motivo: 'automatico_cron',
                timestamp: new Date().toISOString()
              });

              if (!clase.esExtra) {
                clasesRestantes = Math.max(0, clasesRestantes - 1);
              }
              userModified = true;
              nuevasInasistencias.push({ fecha: fechaIsoString, hora: clase.hora, dia: iterStringLargo });
            }
          }
        }
      }

      if (userModified) {
        operations.push({
          type: 'update',
          ref: docSnap.ref,
          data: {
            clases_restantes: clasesRestantes,
            historial_asistencias: historial
          }
        });

        for (const inasistencia of nuevasInasistencias) {
          const [yy, mm, dd] = inasistencia.fecha.split('-');
          const fechaFormateada = `${dd}-${mm}-${yy}`;
          const horaSlug = inasistencia.hora.replace(':', '');
          const notifId = `notif_inasist_${docSnap.id}_${inasistencia.fecha}_${horaSlug}`;
          const notifRef = db.collection('notificaciones').doc(notifId);

          // Idempotencia: no duplicar notificación ni pisar leida: true
          const existingSnap = await notifRef.get();
          if (!existingSnap.exists) {
            operations.push({
              type: 'set',
              ref: notifRef,
              data: {
                usuarioId: docSnap.id,
                tipo: 'inasistencia',
                titulo: 'Inasistencia Automática',
                mensaje: `Se ha registrado una inasistencia a tu clase del día ${inasistencia.dia} (${fechaFormateada}).`,
                leida: false,
                fecha: new Date().toISOString()
              }
            });
          }
        }

        modificaciones++;
      }
    }

    if (operations.length > 0) {
      await commitBatchedOperations(db, operations);
      console.log(`[Cron Sweep] Se aplicaron inasistencias automáticas a ${modificaciones} alumnos.`);
    }
  } catch (error) {
    console.error("[Cron Sweep] Error en hourlyAbsenceSweep:", error);
  }
});
