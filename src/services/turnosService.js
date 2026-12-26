import { doc, runTransaction, writeBatch, collection, getDoc, setDoc, query, where, getDocs } from 'firebase/firestore';
import { crearNotificacion } from './notificacionesService';
import { getHoyArgentinaIso, sumarDiasIso, calcularDiasPausadosInclusivo } from '../utils/calendarUtils';

const isValidIsoDate = (fecha) => {
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const [y, m, d] = fecha.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const isValidHora = (hora) => {
  if (typeof hora !== 'string' || !/^\d{2}:\d{2}$/.test(hora)) return false;
  const [h, m] = hora.split(':').map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
};

/**
 * Verifica si una clase cayó dentro de un período en que el estudio estuvo pausado.
 */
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
 * Ejecuta operaciones Firestore en lotes particionados (<= 450 ops por batch)
 * para evitar el límite estricto de 500 escrituras por writeBatch.
 */
const commitBatchedOperations = async (db, operations, maxOpsPerBatch = 450) => {
  for (let i = 0; i < operations.length; i += maxOpsPerBatch) {
    const chunk = operations.slice(i, i + maxOpsPerBatch);
    const batch = writeBatch(db);
    for (const op of chunk) {
      if (op.type === 'set') batch.set(op.ref, op.data);
      else if (op.type === 'update') batch.update(op.ref, op.data);
      else if (op.type === 'delete') batch.delete(op.ref);
    }
    await batch.commit();
  }
};

/**
 * Cancela una clase con anticipación.
 * @param {Object} db - Firestore
 * @param {string} uid - ID del alumno
 * @param {string} idTurno - ID de la clase en formato "YYYY-MM-DD_HH:MM"
 */
export const cancelarClaseAnticipada = async (db, uid, idTurno) => {
  const userRef = doc(db, 'usuarios', uid);
  try {
    const result = await runTransaction(db, async (transaction) => {
      const userDoc = await transaction.get(userRef);
      if (!userDoc.exists()) throw new Error("Usuario no encontrado");

      const data = userDoc.data();
      const clasesRestantes = data.clases_restantes ?? 0;
      const canceladas = data.clases_canceladas || [];
      const esExtra = data.clases_extra?.includes(idTurno);



      if (canceladas.includes(idTurno)) {
        throw new Error("Ya cancelaste esta clase.");
      }

      if (!esExtra && clasesRestantes <= 0) {
        throw new Error("No tenés clases restantes disponibles.");
      }

      const updateData = {
        clases_canceladas: [...canceladas, idTurno]
      };

      if (esExtra) {
        // Remover de clases_extra para no dejar la clase activa en agenda/bolsa/sweep (BUG-037)
        updateData.clases_extra = (data.clases_extra || []).filter(e => e !== idTurno);
      } else {
        updateData.clases_restantes = Math.max(0, clasesRestantes - 1);
      }

      transaction.update(userRef, updateData);
      return true;
    });
    return { success: true };
  } catch (error) {
    console.error("Error al cancelar anticipadamente:", error);
    return { success: false, error: error.message };
  }
};



/**
 * Intercambia un turno sin modificar los créditos (Cancela el viejo y toma el nuevo a la vez).
 * @param {Object} db - Instancia de Firestore
 * @param {string} uid - ID del usuario
 * @param {string} idTurnoDestino - ID del nuevo turno "YYYY-MM-DD_HH:MM"
 * @param {string} idTurnoOrigen - ID del turno viejo "YYYY-MM-DD_HH:MM"
 */
export const intercambiarTurno = async (db, uid, idTurnoDestino, idTurnoOrigen) => {
  // Validar formato estricto YYYY-MM-DD_HH:MM y que origen !== destino (BUG-041)
  if (!uid || typeof idTurnoDestino !== 'string' || typeof idTurnoOrigen !== 'string') {
    return { success: false, error: "Parámetros de intercambio inválidos." };
  }
  const [fechaDestino, horaDestino, ...restD] = idTurnoDestino.split('_');
  const [fechaOrigen, horaOrigen, ...restO] = idTurnoOrigen.split('_');
  if (
    restD.length > 0 || restO.length > 0 ||
    !isValidIsoDate(fechaDestino) || !isValidHora(horaDestino) ||
    !isValidIsoDate(fechaOrigen) || !isValidHora(horaOrigen)
  ) {
    return { success: false, error: "Formato de turno inválido. Debe ser YYYY-MM-DD_HH:MM." };
  }
  if (idTurnoDestino === idTurnoOrigen) {
    return { success: false, error: "El turno de destino no puede ser igual al turno de origen." };
  }

  const classOrigenStart = new Date(`${fechaOrigen}T${horaOrigen}:00-03:00`);
  if (Number.isNaN(classOrigenStart.getTime()) || classOrigenStart.getTime() <= Date.now()) {
    return { success: false, error: "No podés intercambiar una clase que ya comenzó o finalizó." };
  }

  const userRef = doc(db, 'usuarios', uid);
  let userName = "Un alumno";

  try {
    await runTransaction(db, async (transaction) => {
      const userDoc = await transaction.get(userRef);
      if (!userDoc.exists()) throw new Error("Usuario no encontrado");

      const data = userDoc.data();
      if (data.rol && data.rol !== 'alumno') {
        throw new Error("Solo los alumnos pueden intercambiar turnos.");
      }
      if (data.estado === 'inactivo') {
        throw new Error("Tu cuenta se encuentra inactiva.");
      }

      userName = `${data.nombre || ''} ${data.apellido || ''}`.trim() || "Un alumno";
      
      const canceladas = data.clases_canceladas || [];
      const extras = data.clases_extra || [];
      const historial = data.historial_asistencias || [];

      const clasesRestantes = data.clases_restantes ?? 0;

      if (clasesRestantes <= 0) {
        throw new Error("No tenés clases restantes disponibles para intercambiar.");
      }
      if (data.vencimiento_pago && (!isValidIsoDate(data.vencimiento_pago) || fechaOrigen > data.vencimiento_pago || fechaDestino > data.vencimiento_pago)) {
        throw new Error("Tu mensualidad no cubre las fechas del intercambio.");
      }
      if (historial.some(h => h.fecha === fechaOrigen && h.hora === horaOrigen)) {
        throw new Error("No podés intercambiar una clase que ya tiene asistencia o inasistencia registrada.");
      }

      if (canceladas.includes(idTurnoOrigen)) {
        throw new Error("Ya cancelaste el turno de origen anteriormente.");
      }
      if (extras.includes(idTurnoDestino)) {
        throw new Error("Ya estás anotado en el turno de destino.");
      }

      // Intercambio sin modificar clases_restantes (BUG-009)
      transaction.update(userRef, {
        clases_canceladas: [...canceladas, idTurnoOrigen],
        clases_extra: [...extras, idTurnoDestino]
      });
    });

    try {
      const [fO, hO] = idTurnoOrigen.split('_');
      const [fD, hD] = idTurnoDestino.split('_');
      const [, mO, dO] = fO.split('-');
      const [, mD, dD] = fD.split('-');

      const adminMsg = `**${userName}** ha cambiado su horario del día **${dO}/${mO} a las ${hO} hs** por el día **${dD}/${mD} a las ${hD} hs**.`;
      
      await crearNotificacion(db, 'admin', 'cambio_turno', 'Cambio de Horario', adminMsg);
    } catch (notifErr) {
      console.error("Error al enviar notif a admin:", notifErr);
    }

    return { success: true };
  } catch (error) {
    console.error("Error al intercambiar turno:", error);
    return { success: false, error: error.message };
  }
};

/**
 * Marca la asistencia de un alumno (Resta clase y guarda en historial)
 * TODO: Mover la lógica original si hace falta, pero ahora usaremos la nueva.
 */
export const marcarAsistencia = async (db, uid, idSesion) => {
  // ... (keep this for legacy if needed, or we just leave it)
  const userRef = doc(db, 'usuarios', uid);
  const historialRef = doc(db, 'historial_asistencias', `${uid}_${Date.now()}`);

  try {
    await runTransaction(db, async (transaction) => {
      const userDoc = await transaction.get(userRef);
      if (!userDoc.exists()) throw new Error("Usuario no encontrado");

      const userData = userDoc.data();
      const clasesRestantes = userData.clases_restantes ?? userData.clases_restantes_mes ?? 0;
      if (clasesRestantes <= 0) {
        throw new Error("No tienes clases restantes este mes");
      }

      transaction.update(userRef, { clases_restantes: Math.max(0, clasesRestantes - 1) });
      
      transaction.set(historialRef, {
        alumno: uid,
        fecha: new Date().toISOString(),
        idSesion: idSesion
      });
    });
    return { success: true };
  } catch (error) {
    console.error("Error al marcar asistencia:", error);
    return { success: false, error: error.message };
  }
};

/**
 * Nueva lógica de asistencia: Guarda en el array interno del usuario y resta clases_restantes
 */
export const registrarAsistenciaAlumno = async (db, uid, fechaIsoString, horaTurno) => {
  if (!uid || !isValidIsoDate(fechaIsoString) || !isValidHora(horaTurno)) {
    return { success: false, error: "Datos de fecha u horario inválidos." };
  }

  const userRef = doc(db, 'usuarios', uid);
  const feriadoRef = doc(db, 'feriados', fechaIsoString);
  const estudioRef = doc(db, 'configuracion', 'estudio');
  
  try {
    await runTransaction(db, async (transaction) => {
      const userDoc = await transaction.get(userRef);
      const feriadoDoc = await transaction.get(feriadoRef);
      const estudioDoc = await transaction.get(estudioRef);
      if (estudioDoc.exists() && estudioDoc.data()?.enPausa === true) {
        throw new Error("El estudio se encuentra en pausa temporalmente.");
      }
      if (!userDoc.exists()) throw new Error("Usuario no encontrado");

      const data = userDoc.data();
      // Validar rol y estado activo (BUG-038)
      if (data.rol && data.rol !== 'alumno') {
        throw new Error("Solo los alumnos pueden registrar asistencia.");
      }
      if (data.estado === 'inactivo') {
        throw new Error("Tu cuenta se encuentra inactiva.");
      }

      const idTurno = `${fechaIsoString}_${horaTurno}`;

      // Rechazar días feriado y clases ya canceladas para evitar doble descuento (BUG-038)
      if (feriadoDoc.exists() || data.feriados_disfrutados?.includes(fechaIsoString)) {
        throw new Error("No podés registrar asistencia en un día feriado.");
      }
      if ((data.clases_canceladas || []).includes(idTurno)) {
        throw new Error("Esta clase fue cancelada previamente.");
      }

      const clasesRestantes = data.clases_restantes ?? 0;
      const esExtra = data.clases_extra?.includes(idTurno);

      // Validar vigencia de pago (BUG-006)
      if (!data.vencimiento_pago || fechaIsoString > data.vencimiento_pago) {
        throw new Error("Tu mensualidad está vencida. Regularizá tu pago para registrar asistencia.");
      }

      let historial = [...(data.historial_asistencias || [])];
      
      const indexRegistro = historial.findIndex(h => h.fecha === fechaIsoString && h.hora === horaTurno);
      let yaDescontado = false;

      if (indexRegistro !== -1) {
        const registroPrevio = historial[indexRegistro];
        if (registroPrevio.estado === 'presente') {
          throw new Error("Ya registraste tu asistencia para esta clase.");
        }

        // Si ya era 'ausente' definitivo o figura descontada, no volver a descontar (BUG-005)
        yaDescontado = registroPrevio.estado === 'ausente' || registroPrevio.descontada === true;

        if (!esExtra && !yaDescontado && clasesRestantes <= 0) {
          throw new Error("No tenés clases restantes en tu abono actual.");
        }
        
        // Si había avisado que faltaba o se corrige una falta, actualizamos a presente
        historial[indexRegistro] = {
          ...registroPrevio,
          estado: 'presente',
          descontada: true,
          timestamp: new Date().toISOString()
        };
      } else {
        if (!esExtra && clasesRestantes <= 0) {
          throw new Error("No tenés clases restantes en tu abono actual.");
        }

        historial.push({
          fecha: fechaIsoString,
          hora: horaTurno,
          estado: 'presente',
          descontada: true,
          timestamp: new Date().toISOString()
        });
      }

      const updateData = {
        historial_asistencias: historial
      };

      if (!esExtra && !yaDescontado) {
        updateData.clases_restantes = Math.max(0, clasesRestantes - 1);
      }

      transaction.update(userRef, updateData);
    });
    return { success: true };
  } catch (error) {
    console.error("Error registrando asistencia:", error);
    return { success: false, error: error.message };
  }
};

/**
 * Registra un aviso de inasistencia anticipado ('ausente_avisado', descontada: false).
 * Requiere al menos 2 horas de anticipación (hora Argentina UTC-3) y vigencia de pago.
 * El descuento de clases_restantes se ejecuta en el Lazy Sweep cuando la clase finaliza.
 */
export const registrarInasistenciaAlumno = async (db, uid, fechaIsoString, horaTurno) => {
  if (!uid || !isValidIsoDate(fechaIsoString) || !isValidHora(horaTurno)) {
    return { success: false, error: "Datos de fecha u horario inválidos." };
  }

  // Validar límite de anticipación mínima de 2 horas en hora Argentina (UTC-3) (BUG-008)
  const classDate = new Date(`${fechaIsoString}T${horaTurno}:00-03:00`);
  const diffHours = (classDate.getTime() - Date.now()) / (1000 * 60 * 60);
  if (Number.isNaN(diffHours) || diffHours < 2) {
    return { success: false, error: "Solo podés avisar tu inasistencia hasta 2 horas antes del inicio de la clase." };
  }

  const userRef = doc(db, 'usuarios', uid);
  const feriadoRef = doc(db, 'feriados', fechaIsoString);
  const estudioRef = doc(db, 'configuracion', 'estudio');
  
  try {
    await runTransaction(db, async (transaction) => {
      const userDoc = await transaction.get(userRef);
      const feriadoDoc = await transaction.get(feriadoRef);
      const estudioDoc = await transaction.get(estudioRef);
      if (estudioDoc.exists() && estudioDoc.data()?.enPausa === true) {
        throw new Error("El estudio se encuentra en pausa temporalmente.");
      }
      if (!userDoc.exists()) throw new Error("Usuario no encontrado");

      const data = userDoc.data();
      // Validar rol, estado activo, saldo disponible y feriados/cancelaciones (BUG-039)
      if (data.rol && data.rol !== 'alumno') {
        throw new Error("Solo los alumnos pueden avisar inasistencias.");
      }
      if (data.estado === 'inactivo') {
        throw new Error("Tu cuenta se encuentra inactiva.");
      }

      const idTurno = `${fechaIsoString}_${horaTurno}`;
      const esExtra = data.clases_extra?.includes(idTurno);
      if (!esExtra && (data.clases_restantes ?? 0) <= 0) {
        throw new Error("No tenés clases restantes disponibles en tu abono.");
      }
      if (feriadoDoc.exists() || data.feriados_disfrutados?.includes(fechaIsoString)) {
        throw new Error("No podés avisar inasistencia en un día feriado.");
      }
      if ((data.clases_canceladas || []).includes(idTurno)) {
        throw new Error("Esta clase ya fue cancelada previamente.");
      }

      // Validar vigencia de pago para la fecha de la clase (BUG-008)
      if (!data.vencimiento_pago || fechaIsoString > data.vencimiento_pago) {
        throw new Error("No podés avisar inasistencia para una clase posterior a tu fecha de vencimiento.");
      }

      const historial = data.historial_asistencias || [];
      
      // Para evitar dobles registros en la misma clase
      const yaRegistrado = historial.some(h => h.fecha === fechaIsoString && h.hora === horaTurno);
      if (yaRegistrado) {
        throw new Error("Ya hay un registro para esta clase.");
      }

      const nuevoRegistro = {
        fecha: fechaIsoString,
        hora: horaTurno,
        estado: 'ausente_avisado',
        descontada: false,
        timestamp: new Date().toISOString()
      };

      const updateData = {
        historial_asistencias: [...historial, nuevoRegistro]
      };

      // Ya no descontamos clases_restantes por adelantado. Lo hará el lazy sweep.

      transaction.update(userRef, updateData);
    });

    // Notificar al admin
    try {
      const userSnap = await getDoc(userRef);
      const nombreAlumno = userSnap.exists() ? `${userSnap.data().nombre} ${userSnap.data().apellido || ''}`.trim() : 'Un alumno';
      const [yy, mm, dd] = fechaIsoString.split('-');
      const adminMsg = `**${nombreAlumno}** avisó que no asistirá a la clase del día **${dd}/${mm} a las ${horaTurno} hs**.`;
      await crearNotificacion(db, 'admin', 'inasistencia', 'Aviso de Inasistencia', adminMsg);
    } catch (notifErr) {
      console.error("Error al enviar notif a admin:", notifErr);
    }

    return { success: true };
  } catch (error) {
    console.error("Error registrando inasistencia:", error);
    return { success: false, error: error.message };
  }
};

/**
 * Cancela el turno devolviendo un crédito de recuperación.
 */
export const cancelarConAnticipacion = async (db, uid, idSesion) => {
  const userRef = doc(db, 'usuarios', uid);
  const sesionRef = doc(db, 'sesiones', idSesion);

  try {
    await runTransaction(db, async (transaction) => {
      const userDoc = await transaction.get(userRef);
      const sesionDoc = await transaction.get(sesionRef);

      if (!userDoc.exists() || !sesionDoc.exists()) {
        throw new Error("Documento no encontrado");
      }

      // Remover de la sesión
      const anotados = sesionDoc.data().alumnos_anotados || [];
      transaction.update(sesionRef, { 
        alumnos_anotados: anotados.filter(id => id !== uid) 
      });

      // Remover de próximos turnos
      const proximos = userDoc.data().proximos_turnos || [];
      transaction.update(userRef, { 
        proximos_turnos: proximos.filter(id => id !== idSesion)
      });
    });
    return { success: true };
  } catch (error) {
    console.error("Error al cancelar turno:", error);
    return { success: false, error: error.message };
  }
};

/**
 * Barrido Perezoso (Lazy Sweep) para inasistencias automáticas.
 * Busca clases pasadas (más de 1h) en el día actual que no tengan presente ni ausente,
 * y les asigna "ausente" descontando la clase sin dar créditos.
 */
export const ejecutarBarridoInasistencias = async (db, usuariosActivos) => {
  const d = new Date();
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const argDate = new Date(utc + (3600000 * -3));

  const currentHourDecimal = argDate.getHours() + (argDate.getMinutes() / 60);
  const diasMapLargo = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

  let pausasHistorial = [];
  try {
    const estudioSnap = await getDoc(doc(db, 'configuracion', 'estudio'));
    if (estudioSnap.exists()) {
      const estudioData = estudioSnap.data();
      if (estudioData?.enPausa === true) {
        console.log("[Lazy Sweep] Estudio en pausa — barrido omitido.");
        return;
      }
      pausasHistorial = estudioData?.pausasHistorial || [];
    }
  } catch (e) {
    console.error("Error al leer estado de pausa en el barrido — abortando ejecución", e);
    return;
  }

  let feriadosGlobales = [];
  try {
    const snapFeriados = await getDocs(collection(db, 'feriados'));
    feriadosGlobales = snapFeriados.docs.map(doc => doc.id);
  } catch (e) {
    // Fail-closed: si no podemos validar feriados, abortar el barrido para no penalizar injustamente (BUG-042)
    console.error("Error al buscar feriados en el barrido — abortando ejecución", e);
    return;
  }

  const operations = [];
  let modificaciones = 0;

  for (const usuario of usuariosActivos) {
    if (usuario.rol !== 'alumno' || usuario.estado === 'inactivo') continue;
    // Sin vencimiento vigente no corresponde barrer clases (BUG-012)
    if (!usuario.vencimiento_pago) continue;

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
      // No descontar clases del nuevo ciclo pagado por clases previas al último pago (BUG-035)
      limiteInferiorMs = limiteInferiorMs === null ? ultimoPagoMs : Math.max(limiteInferiorMs, ultimoPagoMs);
    }

    let clasesRestantes = usuario.clases_restantes ?? 0;
    let historial = (usuario.historial_asistencias || []).map(h => ({ ...h }));
    let userModified = false;
    let nuevasInasistencias = [];

    // Chequear los últimos 7 días en orden cronológico (más antiguo primero: i=7 -> i=0) (BUG-042)
    for (let i = 7; i >= 0; i--) {
      const iterDate = new Date(argDate);
      iterDate.setDate(iterDate.getDate() - i);
      
      const dayIndex = iterDate.getDay();
      const iterStringLargo = diasMapLargo[dayIndex];
      const fechaIsoString = `${iterDate.getFullYear()}-${String(iterDate.getMonth()+1).padStart(2,'0')}-${String(iterDate.getDate()).padStart(2,'0')}`;

      // Omitir fechas posteriores al vencimiento del abono (BUG-012)
      if (fechaIsoString > usuario.vencimiento_pago) continue;
      
      const fijosDelDia = usuario.turnos_fijos?.filter(t => t.dia === iterStringLargo).map(t => ({ hora: t.hora, esExtra: false })) || [];
      const extrasDelDia = usuario.clases_extra?.filter(e => e.startsWith(fechaIsoString + '_')).map(e => ({ hora: e.split('_')[1], esExtra: true })) || [];
      
      const clasesDelDia = [...fijosDelDia, ...extrasDelDia].sort((a, b) => a.hora.localeCompare(b.hora));
      
      for (const clase of clasesDelDia) {
        const classStartDate = new Date(`${fechaIsoString}T${clase.hora}:00-03:00`);
        const classStartMs = classStartDate.getTime();

        // Omitir clases que cayeron durante una pausa/vacaciones del estudio
        if (claseCaeEnPausaHistorial(fechaIsoString, classStartMs, pausasHistorial)) {
          continue;
        }

        // Omitir clases anteriores a la fecha/hora de registro o al último pago que reinició el ciclo (BUG-011 / BUG-035)
        if (limiteInferiorMs !== null) {
          if (!Number.isNaN(classStartMs) && classStartMs < limiteInferiorMs) {
            continue;
          }
        }

        // Incluir minutos reales en el cálculo de +1h (BUG-016)
        const [classHourPart, classMinPart] = clase.hora.split(':');
        const classStartDecimal = parseInt(classHourPart, 10) + ((parseInt(classMinPart, 10) || 0) / 60);
        
        let claseYaPaso = false;
        if (i === 0) {
          // Si es hoy, verificamos si ya pasó 1 HORA desde el comienzo de la clase
          if (currentHourDecimal >= classStartDecimal + 1) {
            claseYaPaso = true;
          }
        } else {
          // Si es un día anterior, la clase ya pasó definitivamente
          claseYaPaso = true;
        }

        if (claseYaPaso) {
          const idTurnoUnico = `${fechaIsoString}_${clase.hora}`;
          
          // Respetar feriados globales y cancelaciones tanto para turnos fijos como extra (BUG-014 / BUG-037)
          if (feriadosGlobales.includes(fechaIsoString)) continue;
          if (usuario.clases_canceladas?.includes(idTurnoUnico)) continue;

          // Si es fijo, verificamos si ya figura en feriados_disfrutados
          if (!clase.esExtra) {
            if (usuario.feriados_disfrutados?.includes(fechaIsoString)) continue;
          }
          
          // Verificar si ya hay un registro para esta clase
          const registroExistente = historial.find(h => h.fecha === fechaIsoString && h.hora === clase.hora);
          
          if (registroExistente && registroExistente.estado === 'ausente_avisado' && !registroExistente.descontada) {
            // El alumno avisó con anticipación. Ahora que la clase pasó, efectuamos el descuento con piso en 0 (BUG-013).
            registroExistente.estado = 'ausente';
            registroExistente.descontada = true;
            if (!clase.esExtra) {
              clasesRestantes = Math.max(0, clasesRestantes - 1);
            }
            userModified = true;
            // No creamos notificación porque el alumno ya sabía que iba a faltar
          } else if (!registroExistente) {
            // Si es extra o le quedan clases, marcamos el ausente automático
            if (clase.esExtra || clasesRestantes > 0) {
              historial.push({
                fecha: fechaIsoString,
                hora: clase.hora,
                estado: 'ausente',
                descontada: true,
                motivo: 'automatico_lazy_sweep',
                timestamp: new Date().toISOString()
              });
              
              // Solo restamos clases_restantes si es turno fijo (piso defensivo en 0)
              if (!clase.esExtra) {
                clasesRestantes = Math.max(0, clasesRestantes - 1);
              }
              userModified = true;
              nuevasInasistencias.push({ fecha: fechaIsoString, dia: iterStringLargo });
            }
          }
        }
      }
    }

    if (userModified) {
      const userRef = doc(db, 'usuarios', usuario.id);
      operations.push({
        type: 'update',
        ref: userRef,
        data: {
          clases_restantes: clasesRestantes,
          historial_asistencias: historial
        }
      });
      
      // Crear notificaciones individuales para cada inasistencia retroactiva o actual detectada
      for (const inasistencia of nuevasInasistencias) {
        const [yy, mm, dd] = inasistencia.fecha.split('-');
        const fechaFormateada = `${dd}-${mm}-${yy}`;

        const notifRef = doc(collection(db, 'notificaciones'));
        operations.push({
          type: 'set',
          ref: notifRef,
          data: {
            usuarioId: usuario.id,
            tipo: 'inasistencia',
            titulo: 'Inasistencia Automática',
            mensaje: `Se ha registrado una inasistencia a tu clase del día ${inasistencia.dia} (${fechaFormateada}).`,
            leida: false,
            fecha: new Date().toISOString()
          }
        });
      }
      
      modificaciones++;
    }
  }

  if (operations.length > 0) {
    try {
      // Particionar en lotes <= 450 operaciones para no exceder límite de 500 de Firestore (BUG-015)
      await commitBatchedOperations(db, operations);
      console.log(`[Lazy Sweep] Se aplicaron inasistencias a ${modificaciones} usuarios.`);
    } catch (error) {
      console.error("[Lazy Sweep] Error al ejecutar el batch:", error);
    }
  }
};

// ============================================================================
// MODULO DE PAGOS Y FACTURACIÓN
// ============================================================================

/**
 * Registra un pago para un alumno, extiende su vencimiento 30 días y guarda el recibo.
 * @param {Object} db - Firestore
 * @param {string} uid - ID del alumno
 * @param {number} monto - Monto abonado
 * @param {string} nombreAdmin - Nombre del admin que cobra
 */
export const registrarPagoAlumno = async (db, uid, monto, nombreAdmin = "Admin") => {
  // Validación estricta de parámetros de entrada (BUG-017)
  if (!uid || typeof uid !== 'string') {
    return { success: false, error: "ID de alumno inválido." };
  }
  if (typeof monto !== 'number' || !Number.isFinite(monto) || monto <= 0) {
    return { success: false, error: "El monto del pago debe ser un número mayor a 0." };
  }

  const userRef = doc(db, 'usuarios', uid);
  const nuevoPagoRef = doc(collection(db, 'pagos_historial'));

  try {
    await runTransaction(db, async (transaction) => {
      const userDoc = await transaction.get(userRef);
      if (!userDoc.exists()) throw new Error("Usuario no encontrado");

      const data = userDoc.data();

      // Validar que sea un alumno activo (BUG-017)
      if (data.rol !== 'alumno') {
        throw new Error("Solo se pueden registrar pagos para usuarios con rol alumno.");
      }
      if (data.estado === 'inactivo') {
        throw new Error("No se puede registrar un pago para un alumno inactivo.");
      }

      // Protección de idempotencia anti doble cobro consecutivo (ventana 60s) (BUG-018)
      const ahoraMs = Date.now();
      if (data.ultimo_pago_timestamp && (ahoraMs - data.ultimo_pago_timestamp) < 60000) {
        throw new Error("Ya se registró un pago hace instantes para este alumno. Evitá duplicar el cobro.");
      }

      // Calcular hoy en Argentina (UTC-3) independiente del TZ del runtime (BUG-020)
      const argNow = new Date(ahoraMs - (3 * 3600000));
      const hoyStr = `${argNow.getUTCFullYear()}-${String(argNow.getUTCMonth() + 1).padStart(2, '0')}-${String(argNow.getUTCDate()).padStart(2, '0')}`;

      // Si ya tiene vencimiento futuro en calendario ARG, sumamos 30 días a ese. Si no o está vencido/vence hoy, sumamos 30 días a HOY (ARG).
      const baseDateStr = (data.vencimiento_pago && isValidIsoDate(data.vencimiento_pago) && data.vencimiento_pago > hoyStr)
        ? data.vencimiento_pago
        : hoyStr;

      const [baseY, baseM, baseD] = baseDateStr.split('-').map(Number);
      const vencUtc = new Date(Date.UTC(baseY, baseM - 1, baseD + 30));

      // Formato YYYY-MM-DD (aritmética UTC pura, inmune a TZ)
      const mesAbonadoStr = `${vencUtc.getUTCFullYear()}-${String(vencUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(vencUtc.getUTCDate()).padStart(2, '0')}`;
      const fechaVencNotif = `${vencUtc.getUTCDate()}/${vencUtc.getUTCMonth() + 1}/${vencUtc.getUTCFullYear()}`;

      // 1. Actualizar usuario
      // Al pagar se reinician las clases restantes. Asumimos 8 o 12 según su plan
      const clasesNuevas = data.plan || 8; 

      const clasesCanceladasFuturas = (data.clases_canceladas || []).filter(c => c >= hoyStr);
      const clasesExtraFuturas = (data.clases_extra || []).filter(c => c >= hoyStr);
      // Marcar feriados de ciclos anteriores como sin reembolso al reiniciar cupo por renovación (BUG-040)
      const feriadosSinDescuentoActualizados = Array.from(
        new Set([...(data.feriados_sin_descuento || []), ...(data.feriados_disfrutados || [])])
      );

      transaction.update(userRef, {
        vencimiento_pago: mesAbonadoStr,
        clases_restantes: clasesNuevas,
        clases_canceladas: clasesCanceladasFuturas,
        clases_extra: clasesExtraFuturas,
        feriados_sin_descuento: feriadosSinDescuentoActualizados,
        ultimo_pago_timestamp: ahoraMs
      });

      // 2. Registrar el historial financiero
      transaction.set(nuevoPagoRef, {
        alumnoId: uid,
        alumnoNombre: data.nombre,
        monto: monto,
        fecha_pago: new Date().toISOString(),
        vencimiento_otorgado: mesAbonadoStr,
        registrado_por: nombreAdmin
      });

      // 3. Crear notificación
      const notifRef = doc(collection(db, 'notificaciones'));
      transaction.set(notifRef, {
        usuarioId: uid,
        tipo: 'pago',
        titulo: 'Pago Recibido',
        mensaje: `Tu pago de $${monto} fue registrado exitosamente. Tu próximo vencimiento es el ${fechaVencNotif}.`,
        leida: false,
        fecha: new Date().toISOString()
      });
    });
    return { success: true };
  } catch (error) {
    console.error("Error al registrar pago:", error);
    return { success: false, error: error.message };
  }
};

const ALLOWED_PRICE_KEYS = ['plan_4_clases', 'plan_8_clases', 'plan_12_clases'];

/**
 * Actualiza los precios globales de los planes.
 * @param {Object} db - Firestore
 * @param {Object} nuevosPrecios - { plan_4_clases: 8000, plan_8_clases: 15000, plan_12_clases: 20000 }
 */
export const actualizarPrecios = async (db, nuevosPrecios) => {
  // Validación de esquema estricto y montos positivos (BUG-019)
  if (!nuevosPrecios || typeof nuevosPrecios !== 'object' || Array.isArray(nuevosPrecios)) {
    return { success: false, error: "Formato de precios inválido." };
  }

  const entries = Object.entries(nuevosPrecios);
  if (entries.length === 0) {
    return { success: false, error: "No se recibieron precios para actualizar." };
  }

  const preciosValidados = {};
  for (const [key, value] of entries) {
    if (!ALLOWED_PRICE_KEYS.includes(key)) {
      return { success: false, error: `Campo de precio no permitido: ${key}` };
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return { success: false, error: `El precio para ${key} debe ser un número positivo válido.` };
    }
    preciosValidados[key] = value;
  }

  const configRef = doc(db, 'configuracion', 'precios');
  try {
    await setDoc(configRef, preciosValidados, { merge: true });
    return { success: true };
  } catch (error) {
    console.error("Error al actualizar precios:", error);
    return { success: false, error: error.message };
  }
};

/**
 * Declara un feriado y cancela las clases de ese día.
 * Al declarar feriado NO se otorgan créditos, simplemente el alumno pierde la clase.
 * @param {Object} db - Firestore
 * @param {string} fecha - Fecha del feriado 'YYYY-MM-DD'
 */
export const declararFeriado = async (db, fecha) => {
  try {
    // Validar formato estricto YYYY-MM-DD real (BUG-023)
    if (!isValidIsoDate(fecha)) {
      return { success: false, error: 'Formato de fecha inválido. Debe ser YYYY-MM-DD.' };
    }

    // 1. Identificar el día de la semana (UTC puro, independiente de TZ)
    const [year, month, day] = fecha.split('-').map(Number);
    const dateObj = new Date(Date.UTC(year, month - 1, day));
    const diasMapLargo = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const diaSemana = diasMapLargo[dateObj.getUTCDay()];

    if (['Domingo', 'Sábado'].includes(diaSemana)) {
      return { success: false, error: 'No se puede declarar feriado un fin de semana.' };
    }

    // 2. Comprobar si el feriado ya existe
    const feriadoRef = doc(db, 'feriados', fecha);
    const feriadoSnap = await getDoc(feriadoRef);
    if (feriadoSnap.exists()) {
      return { success: false, error: 'Este día ya ha sido declarado como feriado.' };
    }

    const operations = [];

    // Registrar el feriado en la colección 'feriados'
    operations.push({
      type: 'set',
      ref: feriadoRef,
      data: {
        fecha,
        diaSemana,
        creadoEn: new Date().toISOString()
      }
    });

    // 3. Buscar alumnos activos con turno fijo ese día
    const q = query(
      collection(db, 'usuarios'),
      where('rol', '==', 'alumno'),
      where('estado', '==', 'activo')
    );
    const querySnapshot = await getDocs(q);

    querySnapshot.forEach((userDoc) => {
      const data = userDoc.data();
      const turnosFijos = data.turnos_fijos || data.turnosFijos || [];
      const clasesCanceladas = data.clases_canceladas || [];
      const historial = data.historial_asistencias || [];

      // Validar vigencia de pago para la fecha del feriado (BUG-022)
      const vencidoParaFeriado = !data.vencimiento_pago || fecha > data.vencimiento_pago;
      if (vencidoParaFeriado) return;

      // Turnos fijos de ese día que no estén ya cancelados ni ya descontados en historial (BUG-022 / BUG-036)
      const turnosFijosActivosEseDia = turnosFijos.filter(t => {
        if (t.dia !== diaSemana) return false;
        const idTurno = `${fecha}_${t.hora}`;
        const yaCancelado = clasesCanceladas.includes(idTurno);
        const yaDescontado = historial.some(
          h => h.fecha === fecha && h.hora === t.hora && (h.estado === 'presente' || h.estado === 'ausente' || h.descontada === true)
        );
        return !yaCancelado && !yaDescontado;
      });

      const tieneTurnoFijo = turnosFijosActivosEseDia.length > 0;
      const clasesExtra = data.clases_extra || [];
      const tieneClaseExtra = clasesExtra.some(extra => extra.startsWith(fecha));
      
      let afectado = false;

      if (tieneTurnoFijo) {
        afectado = true;
        const feriadosDisfrutados = data.feriados_disfrutados || [];
        const feriadosSinDescuento = data.feriados_sin_descuento || [];
        const clasesRestantes = data.clases_restantes || 0;

        const updateData = {
          feriados_disfrutados: [...feriadosDisfrutados, fecha],
          clases_restantes: Math.max(0, clasesRestantes - 1) // Pierde la clase
        };

        // Limpiar avisos ausente_avisado pendientes (descontada: false) de ese día feriado (BUG-036)
        const horasActivas = new Set(turnosFijosActivosEseDia.map(t => t.hora));
        const tieneAvisoPendiente = historial.some(
          h => h.fecha === fecha && horasActivas.has(h.hora) && h.estado === 'ausente_avisado' && !h.descontada
        );
        if (tieneAvisoPendiente) {
          updateData.historial_asistencias = historial.filter(
            h => !(h.fecha === fecha && horasActivas.has(h.hora) && h.estado === 'ausente_avisado' && !h.descontada)
          );
        }

        // Registrar si no hubo descuento real para no inflar +1 al revertir (BUG-021)
        if (clasesRestantes <= 0) {
          updateData.feriados_sin_descuento = [...feriadosSinDescuento, fecha];
        }
        
        operations.push({
          type: 'update',
          ref: userDoc.ref,
          data: updateData
        });
      } else if (tieneClaseExtra) {
        afectado = true;
      }

      if (afectado) {
        // Crear notificación de feriado
        const notifRef = doc(collection(db, 'notificaciones'));
        const [y, m, d] = fecha.split('-');
        operations.push({
          type: 'set',
          ref: notifRef,
          data: {
            usuarioId: userDoc.id,
            tipo: 'feriado',
            titulo: 'Día Feriado Declarado',
            mensaje: `Se declaró feriado el día ${d}/${m}/${y}. La clase queda suspendida.`,
            leida: false,
            fecha: new Date().toISOString()
          }
        });
      }
    });

    await commitBatchedOperations(db, operations);
    return { success: true };
  } catch (error) {
    console.error('Error al declarar feriado:', error);
    return { success: false, error: error.message };
  }
};

/**
 * Borra un feriado declarado y devuelve la clase a los alumnos afectados.
 * @param {Object} db - Firestore
 * @param {string} fecha - Fecha del feriado 'YYYY-MM-DD'
 */
export const borrarFeriado = async (db, fecha) => {
  try {
    if (!isValidIsoDate(fecha)) {
      return { success: false, error: 'Formato de fecha inválido. Debe ser YYYY-MM-DD.' };
    }

    const feriadoRef = doc(db, 'feriados', fecha);
    const feriadoSnap = await getDoc(feriadoRef);
    
    if (!feriadoSnap.exists()) {
      return { success: false, error: 'El feriado no existe o ya fue eliminado.' };
    }

    const [year, month, day] = fecha.split('-').map(Number);

    const operations = [{ type: 'delete', ref: feriadoRef }];

    // Buscar solo alumnos ACTIVOS que "disfrutaron" este feriado (BUG-024)
    const q = query(
      collection(db, 'usuarios'),
      where('rol', '==', 'alumno'),
      where('estado', '==', 'activo')
    );
    const querySnapshot = await getDocs(q);

    querySnapshot.forEach((userDoc) => {
      const data = userDoc.data();
      const feriadosDisfrutados = data.feriados_disfrutados || [];
      const clasesExtra = data.clases_extra || [];
      
      const esFijoAfectado = feriadosDisfrutados.includes(fecha);
      const esExtraAfectado = clasesExtra.some(extra => extra.startsWith(fecha));

      let afectado = false;
      let mensajeNotif = "";

      // Si a este alumno se le aplicó el feriado
      if (esFijoAfectado) {
        afectado = true;
        const feriadosSinDescuento = data.feriados_sin_descuento || [];
        const fueSinDescuento = feriadosSinDescuento.includes(fecha);
        const clasesRestantes = data.clases_restantes || 0;

        // Solo restaurar +1 si efectivamente se descontó en el ciclo vigente y sin exceder el plan (BUG-021 / BUG-040)
        const clasesRestauradas = fueSinDescuento
          ? clasesRestantes
          : (typeof data.plan === 'number' && data.plan > 0
              ? Math.min(data.plan, clasesRestantes + 1)
              : clasesRestantes + 1);

        const updateData = {
          feriados_disfrutados: feriadosDisfrutados.filter(f => f !== fecha),
          clases_restantes: clasesRestauradas
        };

        if (fueSinDescuento) {
          updateData.feriados_sin_descuento = feriadosSinDescuento.filter(f => f !== fecha);
        }

        mensajeNotif = `El feriado del ${day}/${month}/${year} ha sido cancelado y tu calendario ha vuelto a la normalidad. Se ha restaurado tu clase del abono.`;
        
        operations.push({
          type: 'update',
          ref: userDoc.ref,
          data: updateData
        });
      } else if (esExtraAfectado) {
        afectado = true;
        mensajeNotif = `El feriado del ${day}/${month}/${year} ha sido cancelado y tu calendario ha vuelto a la normalidad. Tu clase extra/recupero vuelve a estar vigente.`;
      }

      if (afectado) {
        // Crear notificación de reversión
        const notifRef = doc(collection(db, 'notificaciones'));
        operations.push({
          type: 'set',
          ref: notifRef,
          data: {
            usuarioId: userDoc.id,
            tipo: 'feriado_revertido',
            titulo: 'Feriado Cancelado',
            mensaje: mensajeNotif,
            leida: false,
            fecha: new Date().toISOString()
          }
        });
      }
    });

    await commitBatchedOperations(db, operations);
    return { success: true };
  } catch (error) {
    console.error('Error al borrar feriado:', error);
    return { success: false, error: error.message };
  }
};

// ============================================================================
// MODULO DE PAUSA / VACACIONES DEL ESTUDIO
// ============================================================================

/**
 * Activa el Modo Pausa / Vacaciones del estudio en `configuracion/estudio`.
 * Frena crons automáticos (WhatsApp, recordatorios Push y barrido de inasistencias)
 * y congela el estado visual de vencimientos en la fecha de inicio de la pausa.
 */
export const pausarEstudio = async (db, { fechaRegresoEstimada = '', mensaje = '', pausadoPor = 'SuperAdmin' } = {}) => {
  try {
    const hoyArg = getHoyArgentinaIso();
    const regresoLimpio = typeof fechaRegresoEstimada === 'string' ? fechaRegresoEstimada.trim() : '';

    if (regresoLimpio && (!isValidIsoDate(regresoLimpio) || regresoLimpio < hoyArg)) {
      return { success: false, error: 'La fecha estimada de regreso debe ser igual o posterior a hoy.' };
    }

    const estudioRef = doc(db, 'configuracion', 'estudio');
    const estudioSnap = await getDoc(estudioRef);
    const prevData = estudioSnap.exists() ? estudioSnap.data() : {};

    if (prevData.enPausa === true) {
      return { success: false, error: 'El estudio ya se encuentra en pausa.' };
    }

    const nuevoEstado = {
      enPausa: true,
      fechaInicio: hoyArg,
      fechaRegresoEstimada: regresoLimpio || null,
      mensaje: (typeof mensaje === 'string' && mensaje.trim())
        ? mensaje.trim()
        : 'El estudio se encuentra cerrado temporalmente por vacaciones.',
      pausadoEn: Date.now(),
      pausadoPor,
      pausasHistorial: Array.isArray(prevData.pausasHistorial) ? prevData.pausasHistorial : []
    };

    await setDoc(estudioRef, nuevoEstado, { merge: true });
    return { success: true, fechaInicio: hoyArg };
  } catch (error) {
    console.error('Error al pausar el estudio:', error);
    return { success: false, error: error.message };
  }
};

/**
 * Reanuda las actividades del estudio.
 * - Opcionalmente extiende `vencimiento_pago` (+diasAExtender) a todos los alumnos activos
 *   que estaban vigentes al iniciar la pausa (`vencimiento_pago >= fechaInicio`).
 * - Registra la pausa en `pausasHistorial` para que el barrido de últimos 7 días no descuente clases cerradas.
 * - Envía notificación Push + in-app a los alumnos activos avisando que se retomaron las clases.
 */
export const reanudarEstudio = async (db, { extenderVencimientos = true, diasAExtender = null, notificarAlumnos = true } = {}) => {
  try {
    const estudioRef = doc(db, 'configuracion', 'estudio');
    const estudioSnap = await getDoc(estudioRef);

    if (!estudioSnap.exists() || estudioSnap.data()?.enPausa !== true) {
      return { success: false, error: 'El estudio no se encuentra en pausa.' };
    }

    const estudioData = estudioSnap.data();
    const fechaInicio = estudioData.fechaInicio;
    const pausadoEn = typeof estudioData.pausadoEn === 'number' ? estudioData.pausadoEn : null;
    const ahoraMs = Date.now();
    const hoyArg = getHoyArgentinaIso(ahoraMs);
    const ayerArg = sumarDiasIso(hoyArg, -1);

    const diasCalculados = calcularDiasPausadosInclusivo(fechaInicio, hoyArg);
    const diasFinal = (typeof diasAExtender === 'number' && Number.isFinite(diasAExtender) && diasAExtender >= 0)
      ? Math.floor(diasAExtender)
      : diasCalculados;

    const diasEfectivos = extenderVencimientos ? diasFinal : 0;

    // Registrar período pausado en historial (conservando últimos 20) para proteger el barrido de 7 días
    const prevHistorial = Array.isArray(estudioData.pausasHistorial) ? estudioData.pausasHistorial : [];
    const nuevaPausaRegistro = {
      inicio: fechaInicio,
      fin: hoyArg > fechaInicio ? ayerArg : null,
      fechaReanudacion: hoyArg,
      pausadoEn,
      reanudadoEn: ahoraMs,
      diasExtendidos: diasEfectivos
    };
    const pausasHistorialActualizado = [...prevHistorial, nuevaPausaRegistro].slice(-20);

    // Consultar todos los alumnos activos
    const q = query(
      collection(db, 'usuarios'),
      where('rol', '==', 'alumno'),
      where('estado', '==', 'activo')
    );
    const querySnapshot = await getDocs(q);

    const updateOps = [
      {
        type: 'set',
        ref: estudioRef,
        data: {
          ...estudioData,
          enPausa: false,
          fechaInicio: null,
          fechaRegresoEstimada: null,
          pausadoEn: null,
          ultimaReanudacion: new Date(ahoraMs).toISOString(),
          pausasHistorial: pausasHistorialActualizado
        }
      }
    ];

    const alumnosNotif = [];
    let alumnosActualizados = 0;

    querySnapshot.forEach((userDoc) => {
      const data = userDoc.data();
      let diasParaAlumno = 0;
      let nuevoVencimiento = null;

      if (diasEfectivos > 0 && isValidIsoDate(data.vencimiento_pago) && data.vencimiento_pago >= fechaInicio) {
        // Caso borde: si el alumno abonó manualmente DURANTE la pausa, solo sumar los días transcurridos desde ese pago
        if (typeof data.ultimo_pago_timestamp === 'number' && pausadoEn !== null && data.ultimo_pago_timestamp > pausadoEn) {
          const fechaPagoArg = getHoyArgentinaIso(data.ultimo_pago_timestamp);
          const diasDesdePago = calcularDiasPausadosInclusivo(fechaPagoArg, hoyArg) - 1;
          diasParaAlumno = Math.min(diasEfectivos, Math.max(0, diasDesdePago));
        } else {
          diasParaAlumno = diasEfectivos;
        }

        if (diasParaAlumno > 0) {
          nuevoVencimiento = sumarDiasIso(data.vencimiento_pago, diasParaAlumno);
          if (nuevoVencimiento) {
            updateOps.push({
              type: 'update',
              ref: userDoc.ref,
              data: { vencimiento_pago: nuevoVencimiento }
            });
            alumnosActualizados++;
          }
        }
      }

      alumnosNotif.push({
        uid: userDoc.id,
        diasAgregados: diasParaAlumno,
        nuevoVencimiento
      });
    });

    // 1) Persistir reactivación del estudio + extensión de vencimientos primero (en lotes <= 450)
    await commitBatchedOperations(db, updateOps);

    // 2) Una vez reactivado (`enPausa: false`), enviar notificaciones de reanudación a los alumnos activos
    if (notificarAlumnos && alumnosNotif.length > 0) {
      const notifOps = alumnosNotif.map(({ uid, diasAgregados, nuevoVencimiento }) => {
        let mensajeNotif = '¡Volvimos! Se retomaron las clases en Loto Pilates. ¡Te esperamos en el estudio!';
        if (diasAgregados > 0 && nuevoVencimiento) {
          const [ny, nm, nd] = nuevoVencimiento.split('-');
          mensajeNotif = `¡Volvimos! Se retomaron las clases en Loto Pilates. Tu vencimiento se extendió ${diasAgregados} ${diasAgregados === 1 ? 'día' : 'días'} hasta el ${nd}/${nm}/${ny}.`;
        }
        const notifRef = doc(collection(db, 'notificaciones'));
        return {
          type: 'set',
          ref: notifRef,
          data: {
            usuarioId: uid,
            tipo: 'reanudacion_estudio',
            titulo: '¡Retomamos las clases!',
            mensaje: mensajeNotif,
            leida: false,
            fecha: new Date(ahoraMs).toISOString()
          }
        };
      });

      await commitBatchedOperations(db, notifOps);
    }

    return {
      success: true,
      diasAplicados: diasEfectivos,
      alumnosActualizados,
      notificados: notificarAlumnos ? alumnosNotif.length : 0
    };
  } catch (error) {
    console.error('Error al reanudar el estudio:', error);
    return { success: false, error: error.message };
  }
};
