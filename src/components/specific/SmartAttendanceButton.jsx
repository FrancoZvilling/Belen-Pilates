import { useState, useEffect } from 'react';
import { useAuthStore } from '../../store/authStore';
import { useStudioStore } from '../../store/studioStore';
import { db } from '../../config/firebase';
import { collection, getDocs } from 'firebase/firestore';
import { registrarAsistenciaAlumno } from '../../services/turnosService';
import { calcularEstadoPago } from '../../utils/calendarUtils';
import Modal from '../common/Modal';
import { CheckCircle, MapPin, Clock, Loader2, AlertCircle, Calendar, PauseCircle } from 'lucide-react';

export default function SmartAttendanceButton() {
  const [isSuccessOpen, setIsSuccessOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feriadosGlobales, setFeriadosGlobales] = useState([]);
  const { userData, user } = useAuthStore(state => state);
  const estudio = useStudioStore(state => state.estudio);
  
  const [timeState, setTimeState] = useState({
    isEnabled: false,
    mainText: 'Buscando clase...',
    subText: 'Verificando tus horarios...',
    statusType: 'clock',
    claseAsignada: null
  });

  useEffect(() => {
    const fetchFeriados = async () => {
      try {
        const snapFeriados = await getDocs(collection(db, 'feriados'));
        setFeriadosGlobales(snapFeriados.docs.map(d => d.id));
      } catch (e) {
        console.error('Error fetching feriados en SmartAttendanceButton:', e);
      }
    };
    fetchFeriados();
  }, []);

  useEffect(() => {
    const checkTime = () => {
      if (estudio?.enPausa) {
        setTimeState({
          isEnabled: false,
          mainText: 'ESTUDIO EN PAUSA',
          subText: estudio.mensaje || 'Las clases están suspendidas temporalmente por vacaciones',
          statusType: 'paused',
          claseAsignada: null
        });
        return;
      }

      if (!userData) {
        setTimeState({
          isEnabled: false,
          mainText: 'SIN TURNOS',
          subText: 'No tienes turnos asignados',
          statusType: 'clock',
          claseAsignada: null
        });
        return;
      }

      // 1. Obtener la hora actual exacta de Argentina (UTC-3)
      const argDate = new Date(Date.now() - (3 * 3600000));

      const dayIndex = argDate.getUTCDay();
      const daysMap = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
      const todayCode = daysMap[dayIndex];

      const fechaIsoString = `${argDate.getUTCFullYear()}-${String(argDate.getUTCMonth() + 1).padStart(2, '0')}-${String(argDate.getUTCDate()).padStart(2, '0')}`;
      const currentHour = argDate.getUTCHours();
      const currentMinute = argDate.getUTCMinutes();
      const currentTimeDecimal = currentHour + (currentMinute / 60);

      // 2. Combinar turnos fijos (no cancelados) y clases extra de hoy
      const turnosFijos = userData.turnos_fijos || userData.turnosFijos || [];
      const clasesCanceladas = userData.clases_canceladas || [];
      const clasesExtra = userData.clases_extra || [];

      const fijosHoy = turnosFijos
        .filter(t => t.dia === todayCode && !clasesCanceladas.includes(`${fechaIsoString}_${t.hora}`))
        .map(t => ({ dia: t.dia, hora: t.hora, esExtra: false }));

      const extrasHoy = clasesExtra
        .filter(e => e.startsWith(`${fechaIsoString}_`))
        .map(e => ({ dia: todayCode, hora: e.split('_')[1], esExtra: true }));

      const clasesHoy = [...fijosHoy, ...extrasHoy];

      if (clasesHoy.length === 0) {
        setTimeState({
          isEnabled: false,
          mainText: 'SIN CLASES HOY',
          subText: 'No tienes clases programadas para este día',
          statusType: 'clock',
          claseAsignada: null
        });
        return;
      }

      // 3. Verificar si hoy es feriado
      const esFeriadoHoy =
        feriadosGlobales.includes(fechaIsoString) ||
        (userData.feriados_disfrutados || []).includes(fechaIsoString);

      if (esFeriadoHoy) {
        setTimeState({
          isEnabled: false,
          mainText: 'CLASE SUSPENDIDA',
          subText: 'Hoy es día feriado en el estudio',
          statusType: 'holiday',
          claseAsignada: null
        });
        return;
      }

      // Ordenar clases de hoy cronológicamente (horas y minutos)
      const clasesOrdenadas = [...clasesHoy].sort((a, b) => a.hora.localeCompare(b.hora));

      // 4. Buscar la clase activa o próxima (la que expira 1 hora después de su inicio)
      let claseActiva = null;
      for (const clase of clasesOrdenadas) {
        const classHourInt = parseInt(clase.hora.split(':')[0], 10);
        const classMinInt = parseInt(clase.hora.split(':')[1], 10) || 0;
        const classStartDecimal = classHourInt + (classMinInt / 60);
        
        // Si la hora actual es menor a 1 hora después del inicio, esta es la clase relevante
        if (currentTimeDecimal < classStartDecimal + 1) {
          claseActiva = { clase, classStartDecimal, classHourInt };
          break;
        }
      }

      // Si no encontramos ninguna, es porque ya pasaron todas las de hoy
      if (!claseActiva) {
        setTimeState({
          isEnabled: false,
          mainText: 'CLASES FINALIZADAS',
          subText: 'El horario para dar presente de hoy ha expirado',
          statusType: 'clock',
          claseAsignada: null
        });
        return;
      }

      // 5. Verificar historial real de hoy distinguiendo presente vs ausente_avisado vs ausente
      const historial = userData.historial_asistencias || [];
      const registroHoy = historial.find(h => h.fecha === fechaIsoString && h.hora === claseActiva.clase.hora);

      if (registroHoy?.estado === 'presente') {
        setTimeState({
          isEnabled: false,
          mainText: 'ASISTENCIA CONFIRMADA',
          subText: `Presente en la clase de las ${claseActiva.clase.hora} hs`,
          statusType: 'confirmed',
          claseAsignada: null
        });
        return;
      }

      if (registroHoy?.estado === 'ausente_avisado') {
        setTimeState({
          isEnabled: false,
          mainText: 'FALTA CON AVISO',
          subText: `Avisaste inasistencia para la clase de las ${claseActiva.clase.hora} hs`,
          statusType: 'alert',
          claseAsignada: null
        });
        return;
      }

      if (registroHoy?.estado === 'ausente') {
        setTimeState({
          isEnabled: false,
          mainText: 'INASISTENCIA REGISTRADA',
          subText: `Ausente en la clase de las ${claseActiva.clase.hora} hs`,
          statusType: 'alert',
          claseAsignada: null
        });
        return;
      }

      // 6. Validar vigencia de mensualidad y clases restantes (alineado con backend BUG-006)
      const { isVencido } = calcularEstadoPago(userData.vencimiento_pago);
      if (isVencido) {
        setTimeState({
          isEnabled: false,
          mainText: 'MENSUALIDAD VENCIDA',
          subText: 'Regularizá tu pago para habilitar la asistencia',
          statusType: 'alert',
          claseAsignada: null
        });
        return;
      }

      const clasesRestantes = userData.clases_restantes ?? 0;
      if (!claseActiva.clase.esExtra && clasesRestantes <= 0) {
        setTimeState({
          isEnabled: false,
          mainText: 'SIN CLASES RESTANTES',
          subText: 'Ya utilizaste todas las clases de tu abono actual',
          statusType: 'alert',
          claseAsignada: null
        });
        return;
      }

      // 7. Lógica de habilitación: 2 horas antes hasta 1 hora después
      const { clase, classStartDecimal, classHourInt } = claseActiva;
      const horaAperturaFormat = `${String(Math.max(0, classHourInt - 2)).padStart(2, '0')}:${clase.hora.split(':')[1] || '00'}`;

      if (currentTimeDecimal >= (classStartDecimal - 2) && currentTimeDecimal <= (classStartDecimal + 1)) {
        setTimeState({
          isEnabled: true,
          mainText: 'DAR PRESENTE',
          subText: `Clase de hoy a las ${clase.hora} hs`,
          statusType: 'enabled',
          claseAsignada: clase
        });
      } else if (currentTimeDecimal < (classStartDecimal - 2)) {
        setTimeState({
          isEnabled: false,
          mainText: 'PRÓXIMO TURNO',
          subText: `Se habilitará a partir de las ${horaAperturaFormat} hs`,
          statusType: 'clock',
          claseAsignada: null
        });
      }
    };

    checkTime();
    // Re-chequear cada minuto
    const interval = setInterval(checkTime, 60000);
    return () => clearInterval(interval);
  }, [userData, feriadosGlobales, estudio]);

  const handleDarPresente = async () => {
    if (!timeState.isEnabled || !timeState.claseAsignada || isSubmitting) return;
    
    setIsSubmitting(true);
    
    const argDate = new Date(Date.now() - (3 * 3600000));
    const fechaIsoString = `${argDate.getUTCFullYear()}-${String(argDate.getUTCMonth() + 1).padStart(2, '0')}-${String(argDate.getUTCDate()).padStart(2, '0')}`;
    
    const res = await registrarAsistenciaAlumno(db, user.uid, fechaIsoString, timeState.claseAsignada.hora);
    
    setIsSubmitting(false);
    
    if (res.success) {
      setIsSuccessOpen(true);
    } else {
      alert(res.error || "Hubo un error al registrar la asistencia.");
    }
  };

  return (
    <>
      <button 
        onClick={handleDarPresente}
        disabled={!timeState.isEnabled}
        className={`w-full py-6 rounded-2xl shadow-sm transition-transform flex flex-col items-center justify-center relative overflow-hidden ${
          timeState.isEnabled && !isSubmitting
            ? 'bg-primary-asistencia text-white active:scale-95 cursor-pointer shadow-lg' 
            : 'bg-white border-2 border-dashed border-gray-200 text-gray-400 cursor-not-allowed'
        }`}
      >
        <div className={`absolute top-0 right-0 p-4 opacity-10 ${timeState.isEnabled ? 'text-white opacity-20' : 'text-gray-300'}`}>
          {isSubmitting ? <Loader2 size={64} className="animate-spin" /> : 
           timeState.statusType === 'paused' ? <PauseCircle size={64} /> :
           timeState.statusType === 'confirmed' ? <CheckCircle size={64} /> :
           timeState.statusType === 'holiday' ? <Calendar size={64} /> :
           timeState.statusType === 'alert' ? <AlertCircle size={64} /> :
           timeState.isEnabled ? <MapPin size={64} /> : <Clock size={64} />}
        </div>
        <span className={`text-2xl font-black tracking-wide mb-2 relative z-10 ${!timeState.isEnabled && timeState.statusType !== 'confirmed' ? 'text-gray-500' : 'text-gray-800'}`}>
          {isSubmitting ? 'REGISTRANDO...' : timeState.mainText}
        </span>
        <span className="text-sm font-medium relative z-10 px-4 text-center">
          {timeState.subText}
        </span>
      </button>

      <Modal 
        isOpen={isSuccessOpen} 
        onClose={() => setIsSuccessOpen(false)}
        title=""
      >
        <div className="flex flex-col items-center justify-center py-6 text-center">
          <CheckCircle size={80} className="text-green-500 mb-4 bg-green-50 rounded-full p-2" />
          <h2 className="text-2xl font-black text-gray-800 mb-2">¡Asistencia Confirmada!</h2>
          <p className="text-gray-600 text-lg">Tu presencia fue registrada exitosamente en el sistema.</p>
          <p className="text-primary-asistencia font-bold mt-4">¡Que disfrutes tu clase de Pilates!</p>
          
          <button 
            onClick={() => setIsSuccessOpen(false)}
            className="mt-8 w-full py-4 bg-gray-100 text-gray-800 font-bold rounded-xl active:bg-gray-200 transition-colors"
          >
            Volver al inicio
          </button>
        </div>
      </Modal>
    </>
  );
}
