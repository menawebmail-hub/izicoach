import { MIN_PASSWORD_LENGTH } from "./changePassword.js";

// "Olvidé mi contraseña". Supabase emails a link that returns to the app with a recovery session in the URL hash.
const MARKER = "izi_password_recovery"; // sessionStorage: user id of the recovery link, so a reload keeps the form
const CONNECTION = "Revisá tu conexión e intentá de nuevo.";
const fail = (message) => ({ ok: false, message });

function tokenUserId(token) {
  try {
    return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub || null;
  } catch {
    return null;
  }
}

// Must run before the Supabase client clears the hash. null = a normal app load.
export function detectRecovery(location, storage) {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const asked = new URLSearchParams(location.search).get("reset") === "1";
  if (hash.get("type") === "recovery" && hash.get("access_token")) {
    const userId = tokenUserId(hash.get("access_token"));
    storage.setItem(MARKER, userId || "");
    return { userId };
  }
  if (!asked) return null;
  if (hash.get("error") || hash.get("error_code")) {
    storage.removeItem(MARKER);
    return { userId: null };
  }
  const userId = storage.getItem(MARKER);
  return userId ? { userId } : null;
}

export const clearRecovery = (storage) => storage.removeItem(MARKER);

// The form is offered only for the account the link belongs to, never for another session left in the browser.
export async function hasRecoverySession(client, userId) {
  if (!userId) return false;
  const { data } = await client.auth.getSession();
  return data?.session?.user?.id === userId;
}

export async function requestPasswordReset({ client, email, location }) {
  const address = (email || "").trim();
  if (!/^\S+@\S+\.\S+$/.test(address)) return fail("Escribí un correo válido.");
  const redirect = new URL(location.pathname, location.origin);
  redirect.searchParams.set("reset", "1");
  try {
    const { error } = await client.auth.resetPasswordForEmail(address, { redirectTo: redirect.toString() });
    if (error) {
      return fail(error.status === 429 ? "Pediste varios enlaces seguidos. Esperá unos minutos." : `No pudimos enviar el correo. ${CONNECTION}`);
    }
    // Same answer whether or not the address has an account.
    return { ok: true, message: `Si ${address} tiene una cuenta, te enviamos un enlace para crear una contraseña nueva. Revisá también el correo no deseado.` };
  } catch {
    return fail(`No pudimos enviar el correo. ${CONNECTION}`);
  }
}

export async function setRecoveredPassword({ client, newPassword, confirmPassword }) {
  if (!newPassword || !confirmPassword) return fail("Completá los dos campos.");
  if (newPassword !== confirmPassword) return fail("Las contraseñas no coinciden.");
  if (newPassword.length < MIN_PASSWORD_LENGTH) return fail(`La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  try {
    const { error } = await client.auth.updateUser({ password: newPassword });
    if (error) {
      if (error.code === "same_password") return fail("La nueva contraseña tiene que ser distinta de la anterior.");
      if (error.code === "weak_password") return fail("Esa contraseña es muy débil. Probá con una más larga.");
      return fail(`No pudimos cambiar la contraseña. ${CONNECTION}`);
    }
    // Signs out other devices; a failure here does not undo the change.
    await client.auth.signOut({ scope: "others" }).catch(() => {});
    return { ok: true, message: "Contraseña actualizada." };
  } catch {
    return fail(`No pudimos cambiar la contraseña. ${CONNECTION}`);
  }
}
