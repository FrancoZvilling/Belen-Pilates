// Fuente única de verdad para la grilla horaria del estudio (BUG-028)
export const HORARIOS_POR_DIA = {
  'Lunes':     ['08:00', '09:00', '10:00', '11:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00'],
  'Martes':    ['08:00', '09:00', '10:00', '11:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00'],
  'Miércoles': ['08:00', '09:00', '10:00', '11:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00'],
  'Jueves':    ['08:00', '09:00', '10:00', '11:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00'],
  'Viernes':   ['08:00', '09:00', '10:00', '11:00', '15:00', '18:00', '19:00', '20:00'],
};

const isValidIsoDate = (fecha) => {
  if (typeof fecha !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const [y, m, d] = fecha.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

/**
 * Devuelve la fecha de HOY en Argentina (UTC-3) en formato 'YYYY-MM-DD', inmune al TZ local.
 */
export const getHoyArgentinaIso = (nowMs = Date.now()) => {
  const argNow = new Date(nowMs - (3 * 3600000));
  return `${argNow.getUTCFullYear()}-${String(argNow.getUTCMonth() + 1).padStart(2, '0')}-${String(argNow.getUTCDate()).padStart(2, '0')}`;
};

/**
 * Suma (o resta) días calendario a una fecha ISO 'YYYY-MM-DD' usando aritmética UTC pura.
 */
export const sumarDiasIso = (fechaIso, dias) => {
  if (!isValidIsoDate(fechaIso) || typeof dias !== 'number' || !Number.isFinite(dias)) return null;
  const [y, m, d] = fechaIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Math.trunc(dias)));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
};

/**
 * Calcula los días calendario pausados de forma INCLUSIVA (el día de inicio de pausa cuenta como día 1).
 * Ej.: inicio 24/12 y fin 24/12 -> 1 día; inicio 24/12 y fin 31/12 -> 8 días.
 */
export const calcularDiasPausadosInclusivo = (fechaInicioIso, fechaFinIso = null) => {
  if (!isValidIsoDate(fechaInicioIso)) return 0;
  const finIso = fechaFinIso && isValidIsoDate(fechaFinIso) ? fechaFinIso : getHoyArgentinaIso();
  const [sy, sm, sd] = fechaInicioIso.split('-').map(Number);
  const [ey, em, ed] = finIso.split('-').map(Number);
  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  if (endUtc < startUtc) return 0;
  const diffDays = Math.round((endUtc - startUtc) / (1000 * 60 * 60 * 24));
  return diffDays + 1;
};

/**
 * Calcula el estado de pago y los días restantes en calendario Argentina (UTC-3),
 * sin desfases por huso horario local ni redondeos erróneos.
 * Si se pasa `fechaReferenciaIso` (ej. `fechaInicio` cuando el estudio está en pausa),
 * congela el cálculo respecto de esa fecha en lugar de HOY.
 * @param {string|null|undefined} vencimientoPago - Fecha en formato 'YYYY-MM-DD'
 * @param {string|null|undefined} fechaReferenciaIso - Fecha base opcional 'YYYY-MM-DD'
 * @returns {{ estado: 'pagado'|'pendiente'|'vencido', diasRestantes: number, isVencido: boolean }}
 */
export const calcularEstadoPago = (vencimientoPago, fechaReferenciaIso = null) => {
  // Validación estricta de fecha calendario real (evita rollover de 2026-02-31 o 2026-15-45) (BUG-046)
  if (!isValidIsoDate(vencimientoPago)) {
    return { estado: 'vencido', diasRestantes: -1, isVencido: true };
  }

  let hoyUtcMs;
  if (fechaReferenciaIso && isValidIsoDate(fechaReferenciaIso)) {
    const [ry, rm, rd] = fechaReferenciaIso.split('-').map(Number);
    hoyUtcMs = Date.UTC(ry, rm - 1, rd);
  } else {
    const argNow = new Date(Date.now() - (3 * 3600000));
    hoyUtcMs = Date.UTC(argNow.getUTCFullYear(), argNow.getUTCMonth(), argNow.getUTCDate());
  }

  const [y, m, d] = vencimientoPago.split('-').map(Number);
  const vencUtcMs = Date.UTC(y, m - 1, d);
  if (Number.isNaN(vencUtcMs)) {
    return { estado: 'vencido', diasRestantes: -1, isVencido: true };
  }

  const diasRestantes = Math.round((vencUtcMs - hoyUtcMs) / (1000 * 60 * 60 * 24));

  let estado = 'vencido';
  if (diasRestantes > 5) estado = 'pagado';
  else if (diasRestantes >= 0) estado = 'pendiente';

  return {
    estado,
    diasRestantes,
    isVencido: diasRestantes < 0
  };
};

export const generarBolsaDeTurnos = (usuariosActivos, diasHaciaFuturo = 14, currentUserUid = null, feriadosActivos = []) => {
  const d = new Date();
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const argDate = new Date(utc + (3600000 * -3)); // UTC-3 (Argentina)
  
  const diasMapLargo = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  
  const horariosBase = HORARIOS_POR_DIA;

  const bolsa = [];

  // Empezar a buscar desde mañana (i=1). Opcional: desde hoy (i=0) si la hora aún no pasó.
  // Lo haremos desde mañana para simplificar la recuperación/cambio.
  for (let i = 1; i <= diasHaciaFuturo; i++) {
    const checkDate = new Date(argDate);
    checkDate.setDate(argDate.getDate() + i);

    // No cortamos por mes calendario, permitimos buscar los días pedidos (ej: 7 o 14 días)

    const diaSemanaNombre = diasMapLargo[checkDate.getDay()];
    const horasDisponibles = horariosBase[diaSemanaNombre];

    // Si es Sábado o Domingo no hay horarios base (undefined)
    if (!horasDisponibles) continue;

    const fechaIsoString = `${checkDate.getFullYear()}-${String(checkDate.getMonth() + 1).padStart(2, '0')}-${String(checkDate.getDate()).padStart(2, '0')}`;

    if (feriadosActivos.includes(fechaIsoString)) continue;

    // Para cada hora del día
    horasDisponibles.forEach(hora => {
      const idUnico = `${fechaIsoString}_${hora}`;

      let ocupacionBase = 0;
      let cancelaciones = 0;
      let extraOcupantes = 0;
      let esClaseDelUsuario = false;

      usuariosActivos.forEach(user => {
        // Ignorar no-alumnos e inactivos/archivados (BUG-045)
        if (user.rol !== 'alumno' || user.estado === 'inactivo') return;

        // 1. Ocupación Base (tiene el turno fijo)
        const turnos = user.turnos_fijos || user.turnosFijos;
        const tieneFijo = turnos?.some(t => t.dia === diaSemanaNombre && t.hora === hora);
        if (tieneFijo) ocupacionBase++;

        // 2. Cancelaciones para esta fecha exacta, aviso de inasistencia o morosidad (BUG-027 / BUG-045)
        const canceloEstaManual = user.clases_canceladas?.includes(idUnico);
        const avisoAusencia = Boolean(
          user.historial_asistencias?.some(
            h => h.fecha === fechaIsoString && h.hora === hora && (h.estado === 'ausente_avisado' || h.estado === 'ausente')
          )
        );
        const tieneVencValido = isValidIsoDate(user.vencimiento_pago);
        const sinVencEnActivo = user.estado === 'activo' && !user.vencimiento_pago;
        const vencCorrupto = Boolean(user.vencimiento_pago) && !tieneVencValido;
        const estaVencido = sinVencEnActivo || vencCorrupto || (tieneVencValido && fechaIsoString > user.vencimiento_pago);
        const estaMoroso = (user.clases_restantes ?? 0) <= 0 || estaVencido;
        const canceloEsta = canceloEstaManual || avisoAusencia || estaMoroso;
        
        if (canceloEsta && tieneFijo) cancelaciones++;

        // 3. Extras para esta fecha exacta (excluyendo canceladas o con aviso) (BUG-037 / BUG-045)
        const sumoEsta = Boolean(user.clases_extra?.includes(idUnico)) && !canceloEstaManual && !avisoAusencia;
        if (sumoEsta && !estaMoroso) extraOcupantes++;

        // 4. Chequear si esta clase pertenece al usuario que está buscando en la bolsa
        if (currentUserUid && user.id === currentUserUid) {
          if (canceloEstaManual || avisoAusencia) esClaseDelUsuario = true; // La canceló o avisó falta, no puede volver a anotarse
          if (tieneFijo && !canceloEsta) esClaseDelUsuario = true; // Ya va fijo a esta clase
          if (sumoEsta && !estaMoroso) esClaseDelUsuario = true; // Ya va como extra
        }
      });

      // Regla 1: Debe haber al menos 1 alumno fijo para que la clase "exista"
      // Regla Nueva: No debe ser una clase del usuario actual
      if (ocupacionBase > 0 && !esClaseDelUsuario) {
        // Regla 2 y 3: Matemática dinámica
        const ocupacionReal = ocupacionBase - cancelaciones + extraOcupantes;
        
        // Si hay lugar (máximo 7 alumnos, por ende ocupación real < 8)
        if (ocupacionReal < 8) {
          const mesesAbrev = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
          const fechaFormateada = `${diaSemanaNombre} ${checkDate.getDate()} de ${mesesAbrev[checkDate.getMonth()]}`;

          bolsa.push({
            id: idUnico,
            fechaIso: fechaIsoString,
            fecha: fechaFormateada, // Ej: "Jueves 15 de Oct"
            hora: hora,
            ocupacion: ocupacionReal,
            capacidad: 8
          });
        }
      }
    });
  }

  return bolsa;
};

/**
 * Genera la agenda real y proyectada de un usuario específico.
 * Combina sus turnos fijos, resta las cancelaciones y suma los extras.
 * @param {Object} userData - Datos del usuario desde Firebase
 * @param {number} diasHaciaFuturo - Días a proyectar (por defecto 14)
 * @returns {Array} - Array de objetos turno listos para UI
 */
export const generarAgendaUsuario = (userData, diasHaciaFuturo = 14, feriadosActivos = [], limitByClasses = false) => {
  if (!userData || userData.estado === 'inactivo') return [];

  let venc = null;
  // Validar vencimiento_pago estricto; fechas corruptas o imposibles se tratan como vencidas (BUG-046)
  if (isValidIsoDate(userData.vencimiento_pago)) {
    venc = new Date(userData.vencimiento_pago + 'T12:00:00Z');
    // Normalizamos el vencimiento a medianoche para comparaciones
    venc.setHours(0, 0, 0, 0);
  }

  const d = new Date();
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const argDate = new Date(utc + (3600000 * -3)); // UTC-3 (Argentina)
  argDate.setHours(0, 0, 0, 0);

  const diasMapLargo = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  
  const agenda = [];
  let clasesEncontradas = 0;
  const clasesObjetivo = Math.max(0, userData.clases_restantes || 0);
  const maxDias = limitByClasses ? 60 : diasHaciaFuturo;

  // Recorrer los próximos días
  for (let i = 0; i <= maxDias; i++) {
    const checkDate = new Date(argDate);
    checkDate.setDate(argDate.getDate() + i);

    const diaSemanaNombre = diasMapLargo[checkDate.getDay()];
    const fechaIsoString = `${checkDate.getFullYear()}-${String(checkDate.getMonth() + 1).padStart(2, '0')}-${String(checkDate.getDate()).padStart(2, '0')}`;
    const esHoy = i === 0;
    const esManana = i === 1;
    const diaMes = `${checkDate.getDate()}/${checkDate.getMonth() + 1}`;
    const etiquetaDia = esHoy ? 'Hoy' : esManana ? 'Mañana' : `${diaSemanaNombre} ${diaMes}`;

    // Buscar si tiene un turno fijo este día de la semana
    const turnos = userData.turnos_fijos || userData.turnosFijos || [];
    const turnosFijosHoy = turnos.filter(t => t.dia === diaSemanaNombre);

    turnosFijosHoy.forEach(fijo => {
      const idTurnoUnico = `${fechaIsoString}_${fijo.hora}`;
      
      // Si está en la lista de canceladas, lo saltamos (fue borrado)
      if (userData.clases_canceladas?.includes(idTurnoUnico)) {
        return;
      }

      // Si el día fue feriado (ya sea guardado históricamente o en la lista activa global)
      if (userData.feriados_disfrutados?.includes(fechaIsoString) || feriadosActivos.includes(fechaIsoString)) {
        if (limitByClasses && clasesEncontradas >= clasesObjetivo && !esHoy) {
          return;
        }
        agenda.push({
          id: idTurnoUnico,
          fechaOriginal: fijo.dia,
          fechaIsoString: fechaIsoString,
          fecha: etiquetaDia,
          fechaPura: checkDate,
          hora: fijo.hora,
          tipo: 'Fijo',
          isPresente: false,
          isAusente: false,
          estadoEspecial: 'feriado',
          isCancelado: true,
          esIntercambiable: false 
        });
        return;
      }

      // Chequear si hay historial marcado real (presente/ausente)
      const registroHistorial = userData.historial_asistencias?.find(h => h.fecha === fechaIsoString && h.hora === fijo.hora);

      const isAvisado = registroHistorial?.estado === 'ausente_avisado';
      const isPresente = registroHistorial?.estado === 'presente';
      const isAusenteDefinitivo = registroHistorial?.estado === 'ausente';

      // En modo limitado por clases, acotar turnos fijos pendientes sin cortar las clases_extra (BUG-025 / BUG-026)
      if (limitByClasses && !isPresente && !isAusenteDefinitivo) {
        if (clasesEncontradas >= clasesObjetivo) {
          return;
        }
        clasesEncontradas++;
      }

      // Verificamos si esta clase específica cae después de su fecha de vencimiento
      const isClaseVencida = !venc || checkDate.getTime() > venc.getTime();

      agenda.push({
        id: idTurnoUnico,
        fechaOriginal: fijo.dia,
        fechaIsoString: fechaIsoString,
        fecha: etiquetaDia,
        fechaPura: checkDate, // para ordenamiento duro
        hora: fijo.hora,
        tipo: 'Fijo',
        isPresente: isPresente,
        isAusente: isAusenteDefinitivo,
        estadoEspecial: isClaseVencida ? 'ausente_pago' : null,
        isCancelado: isAvisado, // Muestra el badge "Falta con Aviso"
        esIntercambiable: true // Los turnos fijos se pueden cambiar
      });
    });

    // Ahora buscar si tiene clases extra este día exacto
    userData.clases_extra?.forEach(extra => {
      if (extra.startsWith(fechaIsoString)) {
        // Defensa ante clases_extra canceladas (BUG-037)
        if (userData.clases_canceladas?.includes(extra)) return;
        const horaExtra = extra.split('_')[1];
        
        // Chequear historial
        const registroHistorial = userData.historial_asistencias?.find(h => h.fecha === fechaIsoString && h.hora === horaExtra);

        // Si el día es feriado, la marcamos como suspendida
        if (feriadosActivos.includes(fechaIsoString)) {
          agenda.push({
            id: extra,
            fechaOriginal: diaSemanaNombre,
            fechaIsoString: fechaIsoString,
            fecha: etiquetaDia,
            fechaPura: checkDate,
            hora: horaExtra,
            tipo: 'Recupero / Extra',
            isPresente: false,
            isAusente: false,
            estadoEspecial: 'feriado',
            isCancelado: true,
            esIntercambiable: false 
          });
          return; // skip pushing the normal class below
        }

        const isAvisado = registroHistorial?.estado === 'ausente_avisado';
        const isPresente = registroHistorial?.estado === 'presente';
        const isAusenteDefinitivo = registroHistorial?.estado === 'ausente';

        const isClaseVencida = !venc || checkDate.getTime() > venc.getTime();

        agenda.push({
          id: extra,
          fechaOriginal: diaSemanaNombre,
          fechaIsoString: fechaIsoString,
          fecha: etiquetaDia,
          fechaPura: checkDate,
          hora: horaExtra,
          tipo: 'Recupero / Extra',
          isPresente: isPresente,
          isAusente: isAusenteDefinitivo,
          estadoEspecial: isClaseVencida ? 'ausente_pago' : null,
          isCancelado: isAvisado,
          esIntercambiable: false // Los turnos extra no se pueden volver a cambiar
        });
      }
    });
  }

  // Ordenar cronológicamente (respetando horas y minutos) (BUG-029)
  agenda.sort((a, b) => {
    if (a.fechaPura.getTime() !== b.fechaPura.getTime()) {
      return a.fechaPura.getTime() - b.fechaPura.getTime();
    }
    return a.hora.localeCompare(b.hora);
  });

  return agenda;
};
