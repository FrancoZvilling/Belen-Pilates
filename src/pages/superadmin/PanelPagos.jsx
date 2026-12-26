import { useState, useMemo } from 'react';
import { useAdminStore } from '../../store/adminStore';
import { useAuthStore } from '../../store/authStore';
import { useStudioStore } from '../../store/studioStore';
import { db } from '../../config/firebase';
import { registrarPagoAlumno, actualizarPrecios, pausarEstudio, reanudarEstudio } from '../../services/turnosService';
import { calcularEstadoPago, calcularDiasPausadosInclusivo, getHoyArgentinaIso } from '../../utils/calendarUtils';
import { DollarSign, AlertTriangle, XCircle, Search, Filter, CreditCard, CheckCircle, LogOut, Settings, Users, Edit3, PauseCircle, PlayCircle, Bell } from 'lucide-react';
import Modal from '../../components/common/Modal';

const formatFechaArg = (iso) => {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '-';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
};

export default function PanelPagos() {
  const logout = useAuthStore(state => state.logout);
  const { usuarios, pagosHistorial, precios } = useAdminStore();
  const estudio = useStudioStore(state => state.estudio);
  const enPausa = estudio?.enPausa === true;

  const [searchTerm, setSearchTerm] = useState('');
  const [filterStatus, setFilterStatus] = useState('todos');
  const [isProcessing, setIsProcessing] = useState(false);

  // Modal de Pago
  const [isPagoModalOpen, setIsPagoModalOpen] = useState(false);
  const [alumnoSeleccionado, setAlumnoSeleccionado] = useState(null);

  // Modal de Configuracion
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [nuevoPrecio4, setNuevoPrecio4] = useState(precios?.plan_4_clases || 0);
  const [nuevoPrecio8, setNuevoPrecio8] = useState(precios?.plan_8_clases || 0);
  const [nuevoPrecio12, setNuevoPrecio12] = useState(precios?.plan_12_clases || 0);

  // Modal de Notas
  const [isNotaModalOpen, setIsNotaModalOpen] = useState(false);
  const [alumnoNota, setAlumnoNota] = useState(null);
  const [textoNota, setTextoNota] = useState('');

  // Modal Pausar / Reanudar Estudio (Vacaciones)
  const [isPausaModalOpen, setIsPausaModalOpen] = useState(false);
  const [fechaRegresoInput, setFechaRegresoInput] = useState('');
  const [mensajePausaInput, setMensajePausaInput] = useState('El estudio se encuentra cerrado por vacaciones.');

  const [isReanudarModalOpen, setIsReanudarModalOpen] = useState(false);
  const [extenderVencimientos, setExtenderVencimientos] = useState(true);
  const [diasExtenderInput, setDiasExtenderInput] = useState(1);

  const hoyArgIso = getHoyArgentinaIso();
  const diasPausadosActuales = enPausa && estudio?.fechaInicio
    ? calcularDiasPausadosInclusivo(estudio.fechaInicio, hoyArgIso)
    : 0;

  // Calcular fechas para filtros de mes
  const d = new Date();
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const todayDate = new Date(utc + (3600000 * -3));
  todayDate.setHours(0, 0, 0, 0);

  const mesActualNumber = todayDate.getMonth();
  const anioActualNumber = todayDate.getFullYear();

  // Stats y Mapeo Dinamico (congelado en fechaInicio si el estudio está en pausa)
  const alumnosProcesados = useMemo(() => {
    const fechaRef = enPausa && estudio?.fechaInicio ? estudio.fechaInicio : null;
    return usuarios.filter(u => u.rol === 'alumno').map(u => {
      const { estado, diasRestantes } = calcularEstadoPago(u.vencimiento_pago, fechaRef);
      const estadoVisual = enPausa && estado !== 'vencido' ? 'pausado' : estado;

      return {
        ...u,
        estado_pago: estado,
        estado_visual: estadoVisual,
        diasRestantes
      };
    });
  }, [usuarios, enPausa, estudio?.fechaInicio]);

  const alumnosElegiblesExtension = useMemo(() => {
    if (!enPausa || !estudio?.fechaInicio) return 0;
    return usuarios.filter(
      u => u.rol === 'alumno' && u.estado !== 'inactivo' && u.vencimiento_pago && /^\d{4}-\d{2}-\d{2}$/.test(u.vencimiento_pago) && u.vencimiento_pago >= estudio.fechaInicio
    ).length;
  }, [usuarios, enPausa, estudio?.fechaInicio]);

  const pendientesCount = alumnosProcesados.filter(a => a.estado_pago === 'pendiente').length;
  const vencidosCount = alumnosProcesados.filter(a => a.estado_pago === 'vencido').length;

  const totalCobrado = useMemo(() => {
    return pagosHistorial.reduce((acc, pago) => {
      const pagoDate = new Date(pago.fecha_pago);
      if (pagoDate.getMonth() === mesActualNumber && pagoDate.getFullYear() === anioActualNumber) {
        return acc + (pago.monto || 0);
      }
      return acc;
    }, 0);
  }, [pagosHistorial, mesActualNumber, anioActualNumber]);

  // Filtrado final
  const alumnosFiltrados = alumnosProcesados.filter(a => {
    const matchesSearch = a.nombre.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesStatus = filterStatus === 'todos' || a.estado_pago === filterStatus || (filterStatus === 'con_notas' && a.observaciones_pago && a.observaciones_pago.trim() !== '');
    return matchesSearch && matchesStatus;
  });

  const handlePagarClick = (alumno) => {
    setAlumnoSeleccionado(alumno);
    setIsPagoModalOpen(true);
  };

  const handleAbrirNota = (alumno) => {
    setAlumnoNota(alumno);
    setTextoNota(alumno.observaciones_pago || '');
    setIsNotaModalOpen(true);
  };

  const handleGuardarNota = async () => {
    if (alumnoNota) {
      setIsProcessing(true);
      try {
        const { doc, updateDoc } = await import('firebase/firestore');
        const userRef = doc(db, 'usuarios', alumnoNota.id);
        await updateDoc(userRef, { observaciones_pago: textoNota });
        setIsNotaModalOpen(false);
        setAlumnoNota(null);
      } catch (error) {
        console.error("Error guardando nota:", error);
        alert("Hubo un error al guardar la nota.");
      } finally {
        setIsProcessing(false);
      }
    }
  };

  const handleConfirmarPago = async () => {
    if (alumnoSeleccionado) {
      setIsProcessing(true);
      const montoAcobrar = (alumnoSeleccionado.plan === 4) ? precios.plan_4_clases : (alumnoSeleccionado.plan === 12) ? precios.plan_12_clases : precios.plan_8_clases;
      const res = await registrarPagoAlumno(db, alumnoSeleccionado.id, montoAcobrar, "SuperAdmin");
      setIsProcessing(false);
      if (res.success) {
        setIsPagoModalOpen(false);
        setAlumnoSeleccionado(null);
      } else {
        alert("Error al registrar pago: " + res.error);
      }
    }
  };

  const handleGuardarConfig = async () => {
    setIsProcessing(true);
    const res = await actualizarPrecios(db, {
      plan_4_clases: parseInt(nuevoPrecio4),
      plan_8_clases: parseInt(nuevoPrecio8),
      plan_12_clases: parseInt(nuevoPrecio12)
    });
    setIsProcessing(false);
    if (res.success) {
      setIsConfigModalOpen(false);
    } else {
      alert("Error al guardar precios: " + res.error);
    }
  };

  const handleAbrirPausa = () => {
    setFechaRegresoInput('');
    setMensajePausaInput('El estudio se encuentra cerrado por vacaciones.');
    setIsPausaModalOpen(true);
  };

  const handleConfirmarPausa = async () => {
    setIsProcessing(true);
    const res = await pausarEstudio(db, {
      fechaRegresoEstimada: fechaRegresoInput,
      mensaje: mensajePausaInput,
      pausadoPor: 'SuperAdmin'
    });
    setIsProcessing(false);
    if (res.success) {
      setIsPausaModalOpen(false);
    } else {
      alert('Error al pausar el estudio: ' + res.error);
    }
  };

  const handleAbrirReanudar = () => {
    const dias = calcularDiasPausadosInclusivo(estudio?.fechaInicio, getHoyArgentinaIso());
    setDiasExtenderInput(dias);
    setExtenderVencimientos(true);
    setIsReanudarModalOpen(true);
  };

  const handleConfirmarReanudar = async () => {
    setIsProcessing(true);
    const diasNum = Math.max(0, parseInt(diasExtenderInput, 10) || 0);
    const res = await reanudarEstudio(db, {
      extenderVencimientos,
      diasAExtender: diasNum,
      notificarAlumnos: true
    });
    setIsProcessing(false);
    if (res.success) {
      setIsReanudarModalOpen(false);
      const resumenExt = res.diasAplicados > 0
        ? `Se extendieron ${res.diasAplicados} ${res.diasAplicados === 1 ? 'día' : 'días'} a ${res.alumnosActualizados} alumnos vigentes.`
        : 'No se modificaron fechas de vencimiento.';
      alert(`¡Estudio reanudado con éxito!\n${resumenExt}\nSe notificó a ${res.notificados} alumnos activos.`);
    } else {
      alert('Error al reanudar el estudio: ' + res.error);
    }
  };

  const getStatusColor = (status) => {
    switch (status) {
      case 'pausado': return 'bg-sky-100 text-sky-800';
      case 'pagado': return 'bg-green-100 text-green-700';
      case 'pendiente': return 'bg-yellow-100 text-yellow-700';
      case 'vencido': return 'bg-red-100 text-red-700';
      default: return 'bg-gray-100 text-gray-700';
    }
  };

  return (
    <div className="bg-gray-50 min-h-screen pb-24 font-sans">
      
      {/* Header */}
      <header className="px-5 pt-8 pb-6 bg-white shadow-[0_4px_20px_-10px_rgba(0,0,0,0.05)] sticky top-0 z-10 flex items-center justify-between">
        <div className="flex items-center">
          <div className="bg-primary-pagos bg-opacity-10 p-3 rounded-full text-primary-pagos mr-4">
            <DollarSign size={24} />
          </div>
          <div>
            <h1 className="text-2xl font-black text-gray-800">Panel de Pagos</h1>
            <p className="text-sm font-semibold text-gray-500 mt-1">Gestión financiera</p>
          </div>
        </div>
        <div className="flex items-center space-x-2">
          {enPausa ? (
            <button
              onClick={handleAbrirReanudar}
              className="flex items-center space-x-1.5 px-3 py-2 bg-emerald-600 text-white rounded-xl text-xs font-bold shadow-sm active:scale-95 transition-transform"
              title="Reanudar estudio"
            >
              <PlayCircle size={18} />
              <span>Reanudar</span>
            </button>
          ) : (
            <button
              onClick={handleAbrirPausa}
              className="flex items-center space-x-1.5 px-3 py-2 bg-sky-50 text-sky-700 border border-sky-200 rounded-xl text-xs font-bold active:scale-95 transition-transform"
              title="Pausar estudio por vacaciones"
            >
              <PauseCircle size={18} />
              <span>Pausar</span>
            </button>
          )}
          <button 
            onClick={() => {
              setNuevoPrecio4(precios?.plan_4_clases || 0);
              setNuevoPrecio8(precios?.plan_8_clases || 0);
              setNuevoPrecio12(precios?.plan_12_clases || 0);
              setIsConfigModalOpen(true);
            }}
            className="p-2 bg-gray-100 rounded-full text-gray-600 active:scale-95 transition-transform"
          >
            <Settings size={24} />
          </button>
        </div>
      </header>

      <div className="px-5 mt-6 space-y-6">

        {/* Banner de Estudio en Pausa */}
        {enPausa && (
          <section className="bg-sky-50 border border-sky-200 rounded-2xl p-4 sm:p-5 shadow-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start space-x-3">
              <div className="bg-sky-100 p-2.5 rounded-full text-sky-700 flex-shrink-0">
                <PauseCircle size={24} />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-black text-sky-900 text-base">Estudio en Pausa (Vacaciones)</h2>
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-sky-200 text-sky-900">
                    {diasPausadosActuales} {diasPausadosActuales === 1 ? 'día' : 'días'}
                  </span>
                </div>
                <p className="text-sm text-sky-800 mt-1">
                  Pausado desde el <strong>{formatFechaArg(estudio.fechaInicio)}</strong>
                  {estudio.fechaRegresoEstimada ? ` · Regreso estimado: ${formatFechaArg(estudio.fechaRegresoEstimada)}` : ''}.
                </p>
                <p className="text-xs text-sky-700 mt-1">
                  WhatsApps, Push automáticos y barrido de inasistencias detenidos. Vencimientos congelados para {alumnosElegiblesExtension} alumnos vigentes.
                </p>
              </div>
            </div>
            <button
              onClick={handleAbrirReanudar}
              className="px-4 py-2.5 bg-emerald-600 text-white font-bold text-sm rounded-xl shadow-sm active:scale-95 transition-transform flex items-center justify-center space-x-2 flex-shrink-0"
            >
              <PlayCircle size={18} />
              <span>Reanudar Estudio</span>
            </button>
          </section>
        )}
        
        {/* Dashboard Resumen */}
        <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="bg-white p-5 rounded-2xl shadow-sm border border-gray-100 flex items-center">
            <div className="bg-green-50 p-3 rounded-full text-green-600 mr-4">
              <DollarSign size={28} />
            </div>
            <div>
              <p className="text-xs font-bold text-gray-500 uppercase tracking-wider">Total Mes Actual</p>
              <h2 className="text-2xl font-black text-gray-800">${totalCobrado.toLocaleString('es-AR')}</h2>
            </div>
          </div>

          <div className="bg-white p-5 rounded-2xl shadow-sm border border-gray-100 flex items-center">
            <div className="bg-yellow-50 p-3 rounded-full text-yellow-600 mr-4">
              <AlertTriangle size={28} />
            </div>
            <div>
              <p className="text-xs font-bold text-gray-500 uppercase tracking-wider">Pendientes (Próximos a vencer)</p>
              <h2 className="text-2xl font-black text-gray-800">{pendientesCount} alumnos</h2>
            </div>
          </div>

          <div className="bg-white p-5 rounded-2xl shadow-sm border border-gray-100 flex items-center">
            <div className="bg-red-50 p-3 rounded-full text-red-600 mr-4">
              <XCircle size={28} />
            </div>
            <div>
              <p className="text-xs font-bold text-gray-500 uppercase tracking-wider">Vencidos</p>
              <h2 className="text-2xl font-black text-gray-800">{vencidosCount} alumnos</h2>
            </div>
          </div>
        </section>

        {/* Buscador y Filtros */}
        <section className="bg-white p-4 rounded-2xl shadow-sm border border-gray-100 flex flex-col md:flex-row gap-4">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-3 text-gray-400" size={20} />
            <input 
              type="text" 
              placeholder="Buscar alumno..." 
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-primary-pagos"
            />
          </div>
          <div className="relative md:w-64">
            <Filter className="absolute left-3 top-3 text-gray-400" size={20} />
            <select 
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              className="w-full pl-10 pr-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-primary-pagos appearance-none font-semibold text-gray-700"
            >
              <option value="todos">Todos los estados</option>
              <option value="pagado">Pagado</option>
              <option value="pendiente">Pendiente</option>
              <option value="vencido">Vencido</option>
              <option value="con_notas">Con Notas</option>
            </select>
          </div>
        </section>

        {/* Tabla de Gestión */}
        <section className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse whitespace-nowrap">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-100">
                  <th className="p-4 text-xs font-bold text-gray-500 uppercase tracking-wider">Alumno</th>
                  <th className="p-4 text-xs font-bold text-gray-500 uppercase tracking-wider">Plan</th>
                  <th className="p-4 text-xs font-bold text-gray-500 uppercase tracking-wider">Vencimiento</th>
                  <th className="p-4 text-xs font-bold text-gray-500 uppercase tracking-wider">Estado</th>
                  <th className="p-4 text-xs font-bold text-gray-500 uppercase tracking-wider text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {alumnosFiltrados.length === 0 ? (
                  <tr>
                    <td colSpan="5" className="p-12 text-center">
                      <Users className="mx-auto text-gray-300 mb-3" size={40} />
                      <p className="font-bold text-gray-600">No hay alumnos registrados</p>
                      <p className="text-sm text-gray-400 mt-1">Todavía no hay alumnos cargados en el sistema o no coinciden con la búsqueda.</p>
                    </td>
                  </tr>
                ) : (
                  alumnosFiltrados.map((alumno) => (
                    <tr key={alumno.id} className="hover:bg-gray-50 transition-colors">
                      <td className="p-4 font-bold text-gray-800">{alumno.nombre}</td>
                      <td className="p-4 text-sm text-gray-600 font-semibold">{alumno.plan || 8} clases</td>
                      <td className="p-4 text-sm font-semibold text-gray-700">{alumno.vencimiento_pago || 'No registrado'}</td>
                      <td className="p-4">
                        <span className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wider ${getStatusColor(alumno.estado_visual)}`}>
                          {alumno.estado_visual === 'pausado' ? 'en pausa' : alumno.estado_visual}
                        </span>
                      </td>
                      <td className="p-4 text-right">
                        <div className="flex items-center justify-end space-x-2">
                          <button
                            onClick={() => handleAbrirNota(alumno)}
                            title={alumno.observaciones_pago ? "Ver Nota" : "Añadir Nota"}
                            className={`p-2 rounded-lg transition-colors relative ${alumno.observaciones_pago ? 'bg-amber-100 text-amber-700 hover:bg-amber-200' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}
                          >
                            <Edit3 size={16} />
                            {alumno.observaciones_pago && (
                              <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-red-500 rounded-full border-2 border-white"></span>
                            )}
                          </button>
                          
                          {(alumno.estado_pago === 'pendiente' || alumno.estado_pago === 'vencido') ? (
                            <button 
                              onClick={() => handlePagarClick(alumno)}
                              className="bg-primary-pagos text-white px-4 py-2 rounded-lg text-xs font-bold shadow-sm active:scale-95 transition-transform"
                            >
                              Registrar Pago
                            </button>
                          ) : (
                            <span className="text-gray-400 font-semibold text-xs flex items-center h-8">
                              <CheckCircle size={14} className="mr-1" /> Al día
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

      </div>

      {/* Modal de Pago */}
      <Modal 
        isOpen={isPagoModalOpen} 
        onClose={() => setIsPagoModalOpen(false)}
        title="Registrar Pago"
      >
        {alumnoSeleccionado && (
          <div className="py-2 space-y-5">
            <div className="bg-gray-50 p-4 rounded-xl border border-gray-200">
              <p className="text-sm text-gray-500 mb-1">Alumno</p>
              <p className="font-bold text-lg text-gray-800">{alumnoSeleccionado.nombre}</p>
            </div>

            <div className="bg-gray-50 p-4 rounded-xl border border-gray-200 flex justify-between items-center">
              <div>
                <p className="text-sm text-gray-500 mb-1">Plan</p>
                <p className="font-bold text-gray-800">{alumnoSeleccionado.plan || 8} Clases</p>
              </div>
              <div className="text-right">
                <p className="text-sm text-gray-500 mb-1">Monto a cobrar</p>
                <p className="font-black text-2xl text-primary-pagos">
                  ${(alumnoSeleccionado.plan === 4 ? precios?.plan_4_clases : alumnoSeleccionado.plan === 12 ? precios?.plan_12_clases : precios?.plan_8_clases)?.toLocaleString('es-AR')}
                </p>
              </div>
            </div>

            <div className="bg-blue-50 p-4 rounded-xl border border-blue-100 flex items-start">
              <CheckCircle className="text-blue-500 mt-0.5 mr-3 flex-shrink-0" size={20} />
              <p className="text-sm text-blue-800 font-medium">
                Al confirmar, el sistema sumará <span className="font-bold">30 días</span> al vencimiento del alumno y reiniciará sus clases disponibles.
              </p>
            </div>

            <div className="pt-4 flex gap-3">
              <button 
                onClick={() => setIsPagoModalOpen(false)}
                className="flex-1 py-3 text-gray-600 font-bold rounded-xl bg-gray-100 hover:bg-gray-200 transition-colors"
                disabled={isProcessing}
              >
                Cancelar
              </button>
              <button 
                onClick={handleConfirmarPago}
                className="flex-1 py-3 bg-primary-pagos text-white font-bold rounded-xl hover:bg-opacity-90 transition-colors"
                disabled={isProcessing}
              >
                {isProcessing ? 'Procesando...' : 'Confirmar Pago'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Modal de Configuración */}
      <Modal 
        isOpen={isConfigModalOpen} 
        onClose={() => setIsConfigModalOpen(false)}
        title="Configuración de Precios"
      >
        <div className="py-2 space-y-5">
          <div>
            <label className="block text-sm font-bold text-gray-700 mb-1">Precio Plan 4 Clases (1x sem)</label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <DollarSign className="h-5 w-5 text-gray-400" />
              </div>
              <input
                type="number"
                value={nuevoPrecio4}
                onChange={(e) => setNuevoPrecio4(e.target.value)}
                className="w-full pl-10 pr-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-primary-pagos outline-none"
              />
            </div>
          </div>
          <div>
            <label className="block text-sm font-bold text-gray-700 mb-1">Precio Plan 8 Clases (2x sem)</label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <DollarSign className="h-5 w-5 text-gray-400" />
              </div>
              <input
                type="number"
                value={nuevoPrecio8}
                onChange={(e) => setNuevoPrecio8(e.target.value)}
                className="w-full pl-10 pr-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-primary-pagos outline-none"
              />
            </div>
          </div>
          <div>
            <label className="block text-sm font-bold text-gray-700 mb-1">Precio Plan 12 Clases (3x sem)</label>
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <DollarSign className="h-5 w-5 text-gray-400" />
              </div>
              <input
                type="number"
                value={nuevoPrecio12}
                onChange={(e) => setNuevoPrecio12(e.target.value)}
                className="w-full pl-10 pr-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-primary-pagos outline-none"
              />
            </div>
          </div>
          <div className="pt-4">
            <button 
              onClick={handleGuardarConfig}
              className="w-full py-3 bg-primary-pagos text-white font-bold rounded-xl hover:bg-opacity-90 transition-colors"
              disabled={isProcessing}
            >
              {isProcessing ? 'Guardando...' : 'Guardar Precios'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Modal de Notas */}
      <Modal
        isOpen={isNotaModalOpen}
        onClose={() => setIsNotaModalOpen(false)}
        title={alumnoNota ? `Nota: ${alumnoNota.nombre}` : 'Nota del Alumno'}
      >
        <div className="space-y-4 py-2">
          <div>
            <label className="block text-sm font-bold text-gray-700 mb-2">Observaciones</label>
            <textarea
              value={textoNota}
              onChange={(e) => setTextoNota(e.target.value)}
              placeholder="Ej. Viene a pagar el día 10..."
              rows={4}
              className="w-full p-4 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-primary-pagos outline-none resize-none font-medium text-gray-700"
            />
          </div>
          <div className="pt-4 flex space-x-3">
            <button 
              onClick={() => { setTextoNota(''); }}
              className="flex-1 py-3 bg-red-50 text-red-600 font-bold rounded-xl hover:bg-red-100 transition-colors"
            >
              Borrar Nota
            </button>
            <button 
              onClick={handleGuardarNota}
              className="flex-1 py-3 bg-primary-pagos text-white font-bold rounded-xl hover:bg-opacity-90 transition-colors"
              disabled={isProcessing}
            >
              {isProcessing ? 'Guardando...' : 'Guardar Nota'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Modal Pausar Estudio */}
      <Modal
        isOpen={isPausaModalOpen}
        onClose={() => !isProcessing && setIsPausaModalOpen(false)}
        title="Pausar Estudio (Vacaciones)"
      >
        <div className="py-2 space-y-4">
          <div className="bg-sky-50 border border-sky-200 rounded-xl p-4 text-sm text-sky-900 space-y-1.5">
            <p className="font-bold">¿Qué pasa al activar la pausa?</p>
            <ul className="list-disc pl-5 space-y-1 text-xs text-sky-800">
              <li>Se congelan los vencimientos de todos los alumnos al día (no pasarán a Vencido ni perderán clases).</li>
              <li>Se detienen los WhatsApps automáticos, recordatorios Push y descuentos por inasistencias.</li>
              <li>Al tocar <strong>Reanudar</strong>, podrás sumar automáticamente los días pausados (incluyendo hoy {formatFechaArg(hoyArgIso)}).</li>
            </ul>
          </div>

          <div>
            <label className="block text-sm font-bold text-gray-700 mb-1">
              Fecha estimada de regreso <span className="text-gray-400 font-normal">(opcional)</span>
            </label>
            <input
              type="date"
              min={hoyArgIso}
              value={fechaRegresoInput}
              onChange={(e) => setFechaRegresoInput(e.target.value)}
              className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-sky-500 outline-none font-medium text-gray-700"
            />
          </div>

          <div>
            <label className="block text-sm font-bold text-gray-700 mb-1">Mensaje para alumnos</label>
            <textarea
              value={mensajePausaInput}
              onChange={(e) => setMensajePausaInput(e.target.value)}
              rows={3}
              placeholder="Ej. El estudio se encuentra cerrado por vacaciones..."
              className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:ring-2 focus:ring-sky-500 outline-none resize-none text-sm font-medium text-gray-700"
            />
          </div>

          <div className="pt-2 flex gap-3">
            <button
              onClick={() => setIsPausaModalOpen(false)}
              disabled={isProcessing}
              className="flex-1 py-3 bg-gray-100 text-gray-600 font-bold rounded-xl hover:bg-gray-200 transition-colors"
            >
              Cancelar
            </button>
            <button
              onClick={handleConfirmarPausa}
              disabled={isProcessing}
              className="flex-1 py-3 bg-sky-600 text-white font-bold rounded-xl hover:bg-sky-700 transition-colors"
            >
              {isProcessing ? 'Pausando...' : 'Confirmar Pausa'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Modal Reanudar Estudio */}
      <Modal
        isOpen={isReanudarModalOpen}
        onClose={() => !isProcessing && setIsReanudarModalOpen(false)}
        title="Reanudar Estudio"
      >
        <div className="py-2 space-y-4">
          <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 text-sm space-y-1">
            <p className="text-gray-600">
              Pausado desde: <strong className="text-gray-800">{formatFechaArg(estudio?.fechaInicio)}</strong> hasta hoy <strong className="text-gray-800">{formatFechaArg(hoyArgIso)}</strong>
            </p>
            <p className="text-gray-600">
              Días pausados (inclusivo): <strong className="text-sky-700">{diasPausadosActuales} {diasPausadosActuales === 1 ? 'día' : 'días'}</strong>
            </p>
            <p className="text-xs text-gray-500 pt-1">
              Alumnos activos vigentes al pausar: <strong>{alumnosElegiblesExtension}</strong>
            </p>
          </div>

          <div className="space-y-3">
            <label className={`block p-4 rounded-xl border-2 cursor-pointer transition-colors ${extenderVencimientos ? 'border-emerald-500 bg-emerald-50/50' : 'border-gray-200 bg-white'}`}>
              <div className="flex items-start space-x-3">
                <input
                  type="radio"
                  name="modoReanudacion"
                  checked={extenderVencimientos}
                  onChange={() => setExtenderVencimientos(true)}
                  className="mt-1 accent-emerald-600"
                />
                <div className="flex-1">
                  <p className="font-bold text-gray-800 text-sm">Extender vencimientos automáticamente (Recomendado)</p>
                  <p className="text-xs text-gray-600 mt-0.5">
                    Suma los días pausados a los {alumnosElegiblesExtension} alumnos que estaban al día al pausar. No modifica alumnos que ya estaban vencidos antes.
                  </p>
                  {extenderVencimientos && (
                    <div className="mt-3 flex items-center space-x-2">
                      <span className="text-xs font-bold text-gray-700">Días a sumar:</span>
                      <button
                        type="button"
                        onClick={() => setDiasExtenderInput(prev => Math.max(0, (parseInt(prev, 10) || 0) - 1))}
                        className="w-8 h-8 rounded-lg bg-white border border-gray-300 font-bold text-gray-700 hover:bg-gray-100"
                      >
                        -
                      </button>
                      <input
                        type="number"
                        min={0}
                        value={diasExtenderInput}
                        onChange={(e) => setDiasExtenderInput(e.target.value)}
                        className="w-16 text-center py-1.5 bg-white border border-gray-300 rounded-lg font-black text-gray-800"
                      />
                      <button
                        type="button"
                        onClick={() => setDiasExtenderInput(prev => (parseInt(prev, 10) || 0) + 1)}
                        className="w-8 h-8 rounded-lg bg-white border border-gray-300 font-bold text-gray-700 hover:bg-gray-100"
                      >
                        +
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </label>

            <label className={`block p-4 rounded-xl border-2 cursor-pointer transition-colors ${!extenderVencimientos ? 'border-emerald-500 bg-emerald-50/50' : 'border-gray-200 bg-white'}`}>
              <div className="flex items-start space-x-3">
                <input
                  type="radio"
                  name="modoReanudacion"
                  checked={!extenderVencimientos}
                  onChange={() => setExtenderVencimientos(false)}
                  className="mt-1 accent-emerald-600"
                />
                <div>
                  <p className="font-bold text-gray-800 text-sm">Reanudar sin modificar fechas</p>
                  <p className="text-xs text-gray-600 mt-0.5">
                    Reactiva el estudio, crons y notificaciones manteniendo los vencimientos actuales.
                  </p>
                </div>
              </div>
            </label>
          </div>

          <div className="bg-blue-50 border border-blue-100 rounded-xl p-3 flex items-start space-x-2.5">
            <Bell className="text-blue-600 flex-shrink-0 mt-0.5" size={16} />
            <p className="text-xs text-blue-800 font-medium">
              Al confirmar, se enviará una notificación Push a todos los alumnos activos avisando que se retomaron las clases.
            </p>
          </div>

          <div className="pt-2 flex gap-3">
            <button
              onClick={() => setIsReanudarModalOpen(false)}
              disabled={isProcessing}
              className="flex-1 py-3 bg-gray-100 text-gray-600 font-bold rounded-xl hover:bg-gray-200 transition-colors"
            >
              Cancelar
            </button>
            <button
              onClick={handleConfirmarReanudar}
              disabled={isProcessing}
              className="flex-1 py-3 bg-emerald-600 text-white font-bold rounded-xl hover:bg-emerald-700 transition-colors"
            >
              {isProcessing ? 'Reanudando...' : 'Confirmar y Reanudar'}
            </button>
          </div>
        </div>
      </Modal>

    </div>
  );
}
