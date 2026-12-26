import { create } from 'zustand';
import { db } from '../config/firebase';
import { doc, onSnapshot } from 'firebase/firestore';

const INITIAL_ESTUDIO = {
  enPausa: false,
  fechaInicio: null,
  fechaRegresoEstimada: null,
  mensaje: '',
  pausadoEn: null,
  pausasHistorial: [],
};

export const useStudioStore = create((set, get) => ({
  estudio: INITIAL_ESTUDIO,
  isLoaded: false,
  unsubscribeEstudio: null,

  initializeStudioListener: () => {
    const prev = get().unsubscribeEstudio;
    if (prev) prev();

    const unsub = onSnapshot(
      doc(db, 'configuracion', 'estudio'),
      (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data() || {};
          set({
            estudio: {
              ...INITIAL_ESTUDIO,
              ...data,
              enPausa: data.enPausa === true,
            },
            isLoaded: true,
          });
        } else {
          set({ estudio: INITIAL_ESTUDIO, isLoaded: true });
        }
      },
      (error) => {
        console.error('Error escuchando configuracion/estudio:', error);
        set({ isLoaded: true });
      }
    );

    set({ unsubscribeEstudio: unsub });
  },

  cleanup: () => {
    const prev = get().unsubscribeEstudio;
    if (prev) prev();
    set({
      estudio: INITIAL_ESTUDIO,
      isLoaded: false,
      unsubscribeEstudio: null,
    });
  },
}));
