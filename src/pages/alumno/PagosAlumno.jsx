import { useState, useEffect, useMemo } from 'react';
import { CreditCard, CheckCircle, AlertCircle, Building, Copy, ChevronDown, ChevronLeft, AlertTriangle, XCircle, PauseCircle } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAuthStore } from '../../store/authStore';
import { useStudioStore } from '../../store/studioStore';
import { db } from '../../config/firebase';
import { collection, query, where, getDocs, orderBy } from 'firebase/firestore';
import { crearNotificacion } from '../../services/notificacionesService';
import { calcularEstadoPago } from '../../utils/calendarUtils';

export default function PagosAlumno() {
  const navigate = useNavigate();
  const { userData, user } = useAuthStore(state => state);
  const estudio = useStudioStore(state => state.estudio);
  const enPausa = estudio?.enPausa === true;
  const [visibleHistory, setVisibleHistory] = useState(6);
  const [pagosHistorial, setPagosHistorial] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isNotifying, setIsNotifying] = useState(false);
  const [hasNotified, setHasNotified] = useState(false);

  const handleAvisoPago = async () => {
    setIsNotifying(true);
    try {
      const nombreAlumno = userData?.nombre || user?.displayName || 'Un alumno';
      await crearNotificacion(
        db,
        'admin',
        'aviso_pago',
        'Aviso de Pago',
        `${nombreAlumno} ha avisado un pago.`
      );
      setHasNotified(true);
    } catch (error) {
      console.error("Error al avisar pago:", error);
      alert('Hubo un error al enviar el aviso. Intentá de nuevo.');
    } finally {
      setIsNotifying(false);
    }
  };

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    const fetchPagos = async () => {
      if (!user?.uid) return;
      try {
        const q = query(
          collection(db, 'pagos_historial'), 
          where("alumnoId", "==", user.uid)
        );
        const querySnapshot = await getDocs(q);
        const pagos = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        // Ordenar localmente por fecha (descendente)
        pagos.sort((a, b) => new Date(b.fecha_pago) - new Date(a.fecha_pago));
        setPagosHistorial(pagos);
      } catch (error) {
        console.error("Error fetching pagos:", error);
      } finally {
        setIsLoading(false);
      }
    };
    fetchPagos();
  }, [userData]);

  const estadoDePago = useMemo(() => {
    const fechaRef = enPausa && estudio?.fechaInicio ? estudio.fechaInicio : null;
    const { estado, diasRestantes } = calcularEstadoPago(userData?.vencimiento_pago, fechaRef);
    const estadoVisual = enPausa && estado !== 'vencido' ? 'pausado' : estado;
    let vencimientoFormat = 'No registrado';

    if (userData?.vencimiento_pago && /^\d{4}-\d{2}-\d{2}$/.test(userData.vencimiento_pago)) {
      const [, vm, vd] = userData.vencimiento_pago.split('-').map(Number);
      const meses = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
      vencimientoFormat = `${vd} de ${meses[vm - 1]}`;
    }

    return { estado: estadoVisual, diasRestantes, vencimiento: vencimientoFormat };
  }, [userData, enPausa, estudio?.fechaInicio]);

  const handleCopy = (text) => {
    navigator.clipboard.writeText(text);
    alert('¡Copiado al portapapeles!');
  };

  const handleLoadMore = () => {
    setVisibleHistory(pagosHistorial.length);
  };

  const isPausado = estadoDePago.estado === 'pausado';
  const isPagado = estadoDePago.estado === 'pagado';
  const isPendiente = estadoDePago.estado === 'pendiente';
  const isVencido = estadoDePago.estado === 'vencido';

  return (
    <div className="bg-gray-50 min-h-screen pb-24 font-sans">
      
      {/* Header Fijo */}
      <header className="px-5 pt-8 pb-4 bg-white shadow-[0_4px_20px_-10px_rgba(0,0,0,0.05)] sticky top-0 z-10 flex items-center">
        <button 
          onClick={() => navigate('/alumno/dashboard')}
          className="mr-3 p-2 bg-gray-100 rounded-full text-gray-600 active:scale-95 transition-transform"
        >
          <ChevronLeft size={20} />
        </button>
        <div className="bg-primary-pagos bg-opacity-10 p-2.5 rounded-full text-primary-pagos mr-3">
          <CreditCard size={20} />
        </div>
        <div>
          <h1 className="text-xl font-black text-gray-800">Mis Pagos</h1>
        </div>
      </header>

      <div className="px-5 mt-6 space-y-6">
        
        {/* Tarjeta Principal de Estado */}
        <section>
          <div className={`rounded-3xl p-6 shadow-sm border ${
            isPausado ? 'bg-sky-50 border-sky-200' :
            isPagado ? 'bg-green-50 border-green-200' : 
            isPendiente ? 'bg-yellow-50 border-yellow-200' :
            'bg-red-50 border-red-200'
          }`}>
            <div className="flex items-start justify-between mb-4">
              <div className="flex items-center space-x-2">
                {isPausado ? <PauseCircle className="text-sky-600" size={24} /> :
                 isPagado ? <CheckCircle className="text-green-600" size={24} /> : 
                 isPendiente ? <AlertTriangle className="text-yellow-600" size={24} /> :
                 <XCircle className="text-red-500" size={24} />
                }
                <h2 className={`font-black text-xl ${
                  isPausado ? 'text-sky-900' :
                  isPagado ? 'text-green-800' : 
                  isPendiente ? 'text-yellow-800' : 
                  'text-red-800'
                }`}>
                  {isPausado ? 'Abono en Pausa' : isPagado ? '¡Mes al día!' : isPendiente ? 'Vencimiento Próximo' : 'Pago Vencido'}
                </h2>
              </div>
              <span className={`px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider ${
                isPausado ? 'bg-sky-200 text-sky-900' :
                isPagado ? 'bg-green-200 text-green-800' : 
                isPendiente ? 'bg-yellow-200 text-yellow-800' : 
                'bg-red-200 text-red-800'
              }`}>
                {isPausado ? 'en pausa' : estadoDePago.estado}
              </span>
            </div>

            <p className={`text-sm mb-4 font-medium ${
              isPausado ? 'text-sky-800' :
              isPagado ? 'text-green-700' : 
              isPendiente ? 'text-yellow-700' : 
              'text-red-700'
            }`}>
              {isPausado
                ? 'Tu abono y tus clases restantes están congelados mientras el estudio permanece en pausa. Al retomar, se extenderá tu fecha de vencimiento.'
                : isPagado 
                ? 'Tenés la mensualidad abonada correctamente. Podés disfrutar de tus clases con tranquilidad.' 
                : isPendiente
                ? (estadoDePago.diasRestantes === 0
                    ? 'Tu plan actual vence HOY. Te sugerimos abonar cuanto antes.'
                    : `Tu plan actual vence en ${estadoDePago.diasRestantes} ${estadoDePago.diasRestantes === 1 ? 'día' : 'días'}. Te sugerimos abonar con anticipación.`)
                : 'El tiempo para abonar tu mensualidad ya expiró. Por favor, regularizá tu situación.'}
            </p>

            <div className="bg-white bg-opacity-60 rounded-2xl p-4 flex justify-between items-center">
              <div>
                <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">
                  {isPausado ? 'Vencimiento congelado' : isVencido ? 'Venció el' : 'Próximo Vencimiento'}
                </p>
                <p className="font-bold text-gray-800">{estadoDePago.vencimiento}</p>
              </div>
              <div className="text-right">
                <p className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-1">Plan</p>
                <p className="font-black text-xl text-gray-800">{userData?.plan || 8} Clases</p>
              </div>
            </div>
          </div>
        </section>

        {/* Datos de Transferencia */}
        <section>
          <h3 className="text-lg font-bold text-gray-800 mb-3 px-1">Datos para Transferencia</h3>
          <div className="bg-white rounded-2xl p-5 shadow-sm border border-gray-100 space-y-4">
            <div className="flex items-center space-x-3 mb-2">
              <div className="bg-gray-100 p-2 rounded-full text-gray-600">
                <Building size={20} />
              </div>
              <div>
                <p className="text-xs font-bold text-gray-400 uppercase tracking-wider">Banco / Entidad</p>
                <p className="font-bold text-gray-800">Ualá Bank S.A.U.</p>
              </div>
            </div>

            <div className="bg-gray-50 p-3 rounded-xl flex justify-between items-center border border-gray-100">
              <div>
                <p className="text-xs font-bold text-gray-400 uppercase tracking-wider">Titular</p>
                <p className="font-bold text-gray-700 capitalize">Maria Belen Sanchez Tobares</p>
              </div>
            </div>
            
            <div className="bg-gray-50 p-3 rounded-xl flex justify-between items-center border border-gray-100">
              <div>
                <p className="text-xs font-bold text-gray-400 uppercase tracking-wider">Alias</p>
                <p className="font-bold text-gray-700">Belenpilates</p>
              </div>
              <button onClick={() => handleCopy('Belenpilates')} className="p-2 text-primary-pagos hover:bg-primary-pagos hover:bg-opacity-10 rounded-lg transition-colors">
                <Copy size={18} />
              </button>
            </div>

            <div className="bg-gray-50 p-3 rounded-xl flex justify-between items-center border border-gray-100">
              <div>
                <p className="text-xs font-bold text-gray-400 uppercase tracking-wider">CVU / CBU</p>
                <p className="font-bold text-gray-700">3840200500000005631225</p>
              </div>
              <button onClick={() => handleCopy('3840200500000005631225')} className="p-2 text-primary-pagos hover:bg-primary-pagos hover:bg-opacity-10 rounded-lg transition-colors">
                <Copy size={18} />
              </button>
            </div>

            <div className="pt-2">
              <button 
                onClick={handleAvisoPago}
                disabled={isNotifying || hasNotified}
                className={`w-full py-3.5 rounded-xl font-bold flex justify-center items-center transition-all ${
                  hasNotified 
                    ? 'bg-green-100 text-green-700' 
                    : isNotifying 
                      ? 'bg-gray-200 text-gray-500' 
                      : 'bg-primary-pagos text-white shadow-sm active:scale-95'
                }`}
              >
                {hasNotified ? (
                  <>
                    <CheckCircle size={20} className="mr-2" />
                    Aviso enviado al administrador
                  </>
                ) : isNotifying ? (
                  'Enviando aviso...'
                ) : (
                  'Avisar Pago Realizado'
                )}
              </button>
              {!hasNotified && (
                <p className="text-[10px] text-gray-400 text-center mt-2 px-4">
                  Presioná este botón una vez que hayas realizado la transferencia para agilizar la verificación.
                </p>
              )}
            </div>
          </div>
        </section>

        {/* Historial de Pagos */}
        <section>
          <h3 className="text-lg font-bold text-gray-800 mb-3 px-1">Historial de Pagos</h3>
          <div className="space-y-3">
            {isLoading ? (
               <div className="text-center p-6 text-gray-400 font-bold">Cargando pagos...</div>
            ) : pagosHistorial.length > 0 ? (
              pagosHistorial.slice(0, visibleHistory).map((pago) => {
                const f = new Date(pago.fecha_pago);
                const stringFecha = `${f.getDate()}/${f.getMonth()+1}/${f.getFullYear()}`;
                
                return (
                  <div key={pago.id} className="bg-white rounded-2xl p-4 shadow-sm border border-gray-100 flex items-center justify-between">
                    <div>
                      <h4 className="font-bold text-gray-800">Renovación Mensual</h4>
                      <p className="text-xs font-semibold text-gray-500 mt-0.5">{stringFecha}</p>
                    </div>
                    <div className="text-right">
                      <span className="bg-green-50 text-green-700 px-2 py-1 rounded-lg text-xs font-bold mr-3 uppercase">
                        Pagado
                      </span>
                      <span className="font-black text-gray-800">${pago.monto?.toLocaleString('es-AR')}</span>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="bg-white border border-gray-100 rounded-2xl p-6 text-center shadow-sm">
                <CreditCard className="mx-auto text-gray-300 mb-3" size={32} />
                <p className="font-bold text-gray-600">No hay pagos registrados</p>
                <p className="text-sm text-gray-400 mt-1">Acá aparecerá tu historial de abonos a medida que pagues tus cuotas.</p>
              </div>
            )}
          </div>

          {pagosHistorial.length > visibleHistory && (
            <button 
              onClick={handleLoadMore}
              className="w-full mt-4 py-3 flex items-center justify-center text-sm font-bold text-primary-pagos bg-primary-pagos bg-opacity-10 rounded-xl active:scale-95 transition-transform"
            >
              Cargar todos
              <ChevronDown size={16} className="ml-2" />
            </button>
          )}
        </section>

      </div>
    </div>
  );
}
