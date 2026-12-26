import { test } from "node:test";
import assert from "node:assert/strict";
import { changePassword } from "./changePassword.js";

function setup({ checkError = null, updateError = null } = {}) {
  const calls = [];
  const client = {
    auth: {
      getUser: async () => ({ data: { user: { email: "coach@example.test" } }, error: null }),
      updateUser: async (args) => { calls.push(["update", args]); return { error: updateError }; },
    },
  };
  const makeVerifier = () => ({
    auth: {
      signInWithPassword: async (args) => { calls.push(["check", args]); return { error: checkError }; },
      signOut: async (args) => { calls.push(["signOut", args]); },
    },
  });
  const run = (fields) => changePassword({ client, makeVerifier, currentPassword: "old-123", newPassword: "new-456", confirmPassword: "new-456", ...fields });
  return { calls, run };
}

test("invalid fields never reach the server", async () => {
  const { calls, run } = setup();
  for (const fields of [{ currentPassword: "" }, { confirmPassword: "other" }, { newPassword: "abc", confirmPassword: "abc" }, { newPassword: "old-123", confirmPassword: "old-123" }]) {
    assert.equal((await run(fields)).ok, false);
  }
  assert.deepEqual(calls, []);
});

test("a wrong current password does not change anything", async () => {
  const { calls, run } = setup({ checkError: { code: "invalid_credentials" } });
  assert.deepEqual(await run(), { ok: false, message: "La contraseña actual no es correcta." });
  assert.deepEqual(calls.map((c) => c[0]), ["check"]);
});

test("a correct current password updates it and closes only the temporary session", async () => {
  const { calls, run } = setup();
  assert.equal((await run()).ok, true);
  assert.deepEqual(calls, [
    ["check", { email: "coach@example.test", password: "old-123" }],
    ["signOut", { scope: "local" }],
    ["update", { password: "new-456" }],
  ]);
});

test("a server rejection is reported as a failure", async () => {
  const { run } = setup({ updateError: { code: "weak_password" } });
  assert.equal((await run()).ok, false);
});
