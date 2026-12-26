import { useEffect, useState } from "react";
import { clearRecovery, hasRecoverySession, requestPasswordReset, setRecoveredPassword } from "./passwordRecovery.js";

const inputStyle = { width: "100%", padding: "14px 16px", borderRadius: 14, border: "1.5px solid rgba(255,255,255,0.45)", background: "rgba(255,255,255,0.12)", color: "#fff", fontSize: 16, boxSizing: "border-box", outline: "none", marginBottom: 12 };
const mainButton = (busy) => ({ width: "100%", padding: "14px", borderRadius: 14, border: "none", background: "#65CE5A", color: "#fff", fontSize: 15, cursor: busy ? "default" : "pointer", fontWeight: 800, opacity: busy ? 0.6 : 1 });
const linkButton = { display: "block", margin: "8px auto 0", background: "none", border: "none", color: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer", minHeight: 40 };
const placeholderCss = ".izi-recovery-input::placeholder{color:rgba(255,255,255,0.75);font-size:14px}";

const Notice = ({ ok, children }) => (
  <div role="status" style={{ background: ok ? "rgba(255,255,255,0.15)" : "rgba(229,57,53,0.3)", borderRadius: 12, padding: "12px 14px", fontSize: 13, lineHeight: 1.5, color: ok ? "#fff" : "#FFCDD2", marginBottom: 12 }}>{children}</div>
);

// Shown inside the login screen.
export function ForgotPasswordForm({ client, initialEmail, onBack }) {
  const [email, setEmail] = useState(initialEmail || "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setResult(null);
    setResult(await requestPasswordReset({ client, email, location: window.location }));
    setBusy(false);
  };

  return (
    <form onSubmit={submit} noValidate>
      <style>{placeholderCss}</style>
      {result && <Notice ok={result.ok}>{result.message}</Notice>}
      {!result?.ok && (
        <>
          <input className="izi-recovery-input" type="email" autoComplete="username" autoCapitalize="none" aria-label="Correo" placeholder="TU CORREO" value={email} onChange={(e) => setEmail(e.target.value)} style={inputStyle} />
          <button type="submit" disabled={busy} style={mainButton(busy)}>{busy ? "Enviando..." : "Enviar enlace"}</button>
        </>
      )}
      <button type="button" onClick={onBack} style={linkButton}>Volver a iniciar sesión</button>
    </form>
  );
}

// Full screen shown when the app is opened from the emailed link, instead of the app itself.
export function ResetPasswordScreen({ client, userId }) {
  const [status, setStatus] = useState("checking"); // checking | ready | invalid | done
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    hasRecoverySession(client, userId)
      .catch(() => false)
      .then((ok) => { if (alive) setStatus(ok ? "ready" : "invalid"); });
    return () => { alive = false; };
  }, [client, userId]);

  const leave = async () => {
    clearRecovery(window.sessionStorage);
    // Cancelling must not leave the browser signed in through the emailed link.
    if (status === "ready") await client.auth.signOut({ scope: "local" }).catch(() => {});
    window.location.replace(window.location.pathname);
  };

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    const result = await setRecoveredPassword({ client, newPassword, confirmPassword });
    setBusy(false);
    if (!result.ok) return setError(result.message);
    clearRecovery(window.sessionStorage);
    setStatus("done");
  };

  return (
    <div style={{ minHeight: "100vh", background: "linear-gradient(135deg,#0D1B4B,#1A3DB5)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24, boxSizing: "border-box" }}>
      <style>{placeholderCss}</style>
      <img src="/izicoach-logo.png" alt="izicoach" style={{ width: 140, height: "auto", marginBottom: 28 }} />
      <div style={{ width: "100%", maxWidth: 380 }}>
        {status === "checking" && <Notice ok>Comprobando el enlace...</Notice>}
        {status === "invalid" && (
          <>
            <Notice>El enlace venció o ya fue usado. Pedí uno nuevo desde «¿Olvidaste tu contraseña?».</Notice>
            <button type="button" onClick={leave} style={mainButton(false)}>Ir al inicio</button>
          </>
        )}
        {status === "ready" && (
          <form onSubmit={submit}>
            <div style={{ color: "#fff", fontSize: 17, fontWeight: 800, textAlign: "center", marginBottom: 16 }}>Creá tu nueva contraseña</div>
            <input className="izi-recovery-input" type="password" autoComplete="new-password" aria-label="Nueva contraseña" placeholder="NUEVA CONTRASEÑA" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} style={inputStyle} />
            <input className="izi-recovery-input" type="password" autoComplete="new-password" aria-label="Confirmar contraseña" placeholder="CONFIRMAR CONTRASEÑA" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} style={inputStyle} />
            {error && <Notice>{error}</Notice>}
            <button type="submit" disabled={busy} style={mainButton(busy)}>{busy ? "Guardando..." : "Guardar contraseña"}</button>
            <button type="button" onClick={leave} style={linkButton}>Cancelar</button>
          </form>
        )}
        {status === "done" && (
          <>
            <Notice ok>Contraseña actualizada.</Notice>
            <button type="button" onClick={() => window.location.replace(window.location.pathname)} style={mainButton(false)}>Entrar</button>
          </>
        )}
      </div>
    </div>
  );
}
