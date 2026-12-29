import * as Sentry from "@sentry/react";

// Shown instead of a blank page when a screen fails to render.
function ErrorScreen() {
  return (
    <div role="alert" style={{ minHeight: "100dvh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 14, padding: 24, textAlign: "center", background: "linear-gradient(135deg,#0D1B4B,#1A3DB5)", color: "#fff", fontFamily: "system-ui, sans-serif" }}>
      <div style={{ fontSize: 22, fontWeight: 900 }}>Algo salió mal</div>
      <div style={{ fontSize: 14, opacity: 0.85, maxWidth: 280 }}>Recargá la app para continuar. Si vuelve a pasar, escribinos a soporte@izicoach.app.</div>
      <button onClick={() => window.location.reload()} style={{ padding: "13px 28px", borderRadius: 14, border: "none", background: "#fff", color: "#1565C0", fontSize: 15, fontWeight: 800, cursor: "pointer" }}>Recargar</button>
    </div>
  );
}

export function AppErrorBoundary({ children }) {
  return <Sentry.ErrorBoundary fallback={<ErrorScreen />}>{children}</Sentry.ErrorBoundary>;
}
