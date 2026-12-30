import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { AuthProvider } from './auth/AuthProvider.jsx'
import { AdminApp } from './admin/AdminApp.jsx'
import { ResetPasswordScreen } from './auth/PasswordRecovery.jsx'
import { detectRecovery } from './auth/passwordRecovery.js'
import { supabase } from './services/supabaseClient.js'
import { startErrorReporting } from './monitoring/sentry.js'
import { AppErrorBoundary } from './monitoring/ErrorScreen.jsx'

startErrorReporting()

// Admin-1: static path check at mount only, no client-side navigation yet —
// that's an Admin-2 routing decision. AdminApp owns its own auth listener,
// independent of AuthProvider/resolveSession (coach/student identity).
// Matches only /admin and /admin/... — startsWith('/admin') alone would
// also match /administrator or /adminXYZ.
const path = window.location.pathname
const isAdminPath = path === '/admin' || path.startsWith('/admin/')

// Read before the Supabase client clears the link's URL hash. A recovery link shows only the new-password
// screen: the app (and its identity resolution) is not mounted until it is done.
const recovery = isAdminPath ? null : detectRecovery(window.location, window.sessionStorage)

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AppErrorBoundary>
    {isAdminPath ? (
      <AdminApp />
    ) : recovery ? (
      <ResetPasswordScreen client={supabase} userId={recovery.userId} />
    ) : (
      <AuthProvider>
        <App />
      </AuthProvider>
    )}
    </AppErrorBoundary>
  </StrictMode>,
)
