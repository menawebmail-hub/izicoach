import { createClient } from "@supabase/supabase-js";

export const MIN_PASSWORD_LENGTH = 6;

// The current password is checked on a throwaway client with no persisted session, so the check never touches
// the app's own session (a sign-in on the shared client would replace it and fire its auth listener).
function createVerifier(client) {
  return createClient(client.supabaseUrl, client.supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: "izi-password-check" },
  });
}

const fail = (message) => ({ ok: false, message });
const CONNECTION = "No pudimos cambiar la contraseña. Revisá tu conexión e intentá de nuevo.";

export async function changePassword({ client, currentPassword, newPassword, confirmPassword, makeVerifier = createVerifier }) {
  if (!currentPassword || !newPassword || !confirmPassword) return fail("Completá los tres campos.");
  if (newPassword !== confirmPassword) return fail("Las contraseñas nuevas no coinciden.");
  if (newPassword.length < MIN_PASSWORD_LENGTH) return fail(`La nueva contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  if (newPassword === currentPassword) return fail("La nueva contraseña tiene que ser distinta de la actual.");
  try {
    const { data, error: userError } = await client.auth.getUser();
    const email = data?.user?.email;
    if (userError || !email) return fail(CONNECTION);

    const verifier = makeVerifier(client);
    const { error: checkError } = await verifier.auth.signInWithPassword({ email, password: currentPassword });
    if (checkError) {
      return fail(checkError.code === "invalid_credentials" ? "La contraseña actual no es correcta." : CONNECTION);
    }
    // Ends only the temporary session; a failure here must not block the change.
    await verifier.auth.signOut({ scope: "local" }).catch(() => {});

    const { error } = await client.auth.updateUser({ password: newPassword });
    if (!error) return { ok: true, message: "Contraseña actualizada." };
    if (error.code === "weak_password") return fail("Esa contraseña es muy débil. Probá con una más larga.");
    if (error.code === "reauthentication_needed") return fail("Por seguridad, cerrá sesión, volvé a entrar e intentá de nuevo.");
    return fail(CONNECTION);
  } catch {
    return fail(CONNECTION);
  }
}
