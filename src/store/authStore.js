import { create } from 'zustand';
import { auth, db } from '../config/firebase';
import { onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc, onSnapshot } from 'firebase/firestore';
import { loginWithGoogle, logout as logoutFirebase, loginWithEmail as loginEmailService, registerWithEmail as registerEmailService, resetPassword as resetPasswordService } from '../services/authService';
import { useAdminStore } from './adminStore';

export const useAuthStore = create((set, get) => ({
  user: null, // null | { uid, nombre, email, role }
  isAuthenticated: false,
  role: null, // 'alumno' | 'admin' | 'superadmin'
  userData: null, // Real-time user document data
  isInitializing: true, // Para mostrar un loading mientras Firebase revisa la sesión
  unsubscribeSnapshot: null, // Store the unsubscribe function

  _attachSessionListeners: (uid, role, initialData = null) => {
    const prevUnsub = get().unsubscribeSnapshot;
    if (prevUnsub) {
      prevUnsub();
    }

    const userRef = doc(db, 'usuarios', uid);
    const unsubscribe = onSnapshot(userRef, async (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (data.estado === 'inactivo') {
          if (typeof alert === 'function') {
            alert("Tu cuenta ha sido dada de baja o archivada. Serás desconectado.");
          }
          useAuthStore.getState().logout();
          return;
        }
        set({ userData: data });
      }
    });

    set((state) => ({
      userData: initialData ?? state.userData,
      unsubscribeSnapshot: unsubscribe
    }));

    if (role === 'admin' || role === 'superadmin') {
      useAdminStore.getState().initializeAdminListeners(role);
    }

    if (role === 'superadmin' || role === 'admin' || role === 'alumno') {
      import('../services/notificacionesService').then(module => {
        module.requestPushNotificationPermission(db, uid);
      });
    }
  },

  initializeAuth: () => {
    onAuthStateChanged(auth, async (firebaseUser) => {
      // Clear previous snapshot listener if exists
      set((state) => {
        if (state.unsubscribeSnapshot) {
          state.unsubscribeSnapshot();
        }
        return { unsubscribeSnapshot: null };
      });

      if (firebaseUser) {
        try {
          // Buscar el perfil en Firestore y validar existencia y estado activo (BUG-051)
          const userRef = doc(db, 'usuarios', firebaseUser.uid);
          const userSnap = await getDoc(userRef);

          if (!userSnap.exists()) {
            set({
              user: null,
              userData: null,
              isAuthenticated: false,
              role: null,
              isInitializing: false
            });
            return;
          }

          const initialData = userSnap.data();
          if (initialData.estado === 'inactivo') {
            await logoutFirebase();
            useAdminStore.getState().cleanup();
            set({
              user: null,
              userData: null,
              isAuthenticated: false,
              role: null,
              isInitializing: false
            });
            return;
          }

          const role = initialData.rol || 'alumno';

          set({
            user: {
              uid: firebaseUser.uid,
              nombre: initialData.nombre || firebaseUser.displayName,
              email: firebaseUser.email,
              role: role
            },
            userData: initialData,
            isAuthenticated: true,
            role: role,
            isInitializing: false
          });

          get()._attachSessionListeners(firebaseUser.uid, role, initialData);
        } catch (error) {
          console.error("Error validando sesión en Firestore:", error);
          set({
            user: null,
            userData: null,
            isAuthenticated: false,
            role: null,
            isInitializing: false
          });
        }
      } else {
        useAdminStore.getState().cleanup();
        set({
          user: null,
          userData: null,
          isAuthenticated: false,
          role: null,
          isInitializing: false
        });
      }
    });
  },

  login: async () => {
    const userData = await loginWithGoogle();
    set({
      user: userData,
      isAuthenticated: true,
      role: userData.role
    });
    if (!get().unsubscribeSnapshot && userData?.uid) {
      get()._attachSessionListeners(userData.uid, userData.role);
    }
  },

  loginWithEmail: async (email, password, rememberMe) => {
    const userData = await loginEmailService(email, password, rememberMe);
    set({
      user: userData,
      isAuthenticated: true,
      role: userData.role
    });
    if (!get().unsubscribeSnapshot && userData?.uid) {
      get()._attachSessionListeners(userData.uid, userData.role);
    }
  },

  registerWithEmail: async (email, password, nombre) => {
    const userData = await registerEmailService(email, password, nombre);
    set({
      user: userData,
      isAuthenticated: true,
      role: userData.role
    });
    if (!get().unsubscribeSnapshot && userData?.uid) {
      get()._attachSessionListeners(userData.uid, userData.role);
    }
  },
  
  logout: async () => {
    await logoutFirebase();
    useAdminStore.getState().cleanup();
    set((state) => {
      if (state.unsubscribeSnapshot) {
        state.unsubscribeSnapshot();
      }
      return { 
        user: null, 
        userData: null,
        isAuthenticated: false, 
        role: null,
        unsubscribeSnapshot: null
      };
    });
  },

  sendPasswordReset: async (email) => {
    try {
      await resetPasswordService(email);
      return true;
    } catch (error) {
      throw error;
    }
  }
}));
