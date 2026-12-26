import { test } from "node:test";
import assert from "node:assert/strict";
import { detectRecovery, hasRecoverySession, requestPasswordReset, setRecoveredPassword } from "./passwordRecovery.js";

const storage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
const token = (sub) => `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;
const at = (search, hash = "") => ({ search, hash, pathname: "/", origin: "https://app.example.test" });

test("a recovery link is detected and survives a reload", () => {
  const s = storage();
  assert.deepEqual(detectRecovery(at("?reset=1", `#access_token=${token("u1")}&type=recovery`), s), { userId: "u1" });
  assert.deepEqual(detectRecovery(at("?reset=1"), s), { userId: "u1" });
});

test("normal loads, signup confirmations and a bare ?reset=1 open the app", () => {
  assert.equal(detectRecovery(at(""), storage()), null);
  assert.equal(detectRecovery(at("", `#access_token=${token("u1")}&type=signup`), storage()), null);
  assert.equal(detectRecovery(at("?reset=1"), storage()), null);
});

test("an expired link never reaches the form, even with another session open", async () => {
  const s = storage();
  const found = detectRecovery(at("?reset=1", "#error=access_denied&error_code=otp_expired"), s);
  assert.deepEqual(found, { userId: null });
  const client = { auth: { getSession: async () => ({ data: { session: { user: { id: "other" } } } }) } };
  assert.equal(await hasRecoverySession(client, found.userId), false);
  assert.equal(await hasRecoverySession(client, "u1"), false);
  assert.equal(await hasRecoverySession(client, "other"), true);
});

test("the email request returns to ?reset=1 and never says whether the account exists", async () => {
  const calls = [];
  const client = { auth: { resetPasswordForEmail: async (...a) => { calls.push(a); return { error: null }; } } };
  assert.equal((await requestPasswordReset({ client, email: "nope", location: at("") })).ok, false);
  const result = await requestPasswordReset({ client, email: " a@example.test ", location: at("?invite=x") });
  assert.match(result.message, /^Si a@example\.test tiene una cuenta/);
  assert.deepEqual(calls, [["a@example.test", { redirectTo: "https://app.example.test/?reset=1" }]]);
});

test("the new password is validated, saved, and other devices are signed out", async () => {
  const calls = [];
  const client = { auth: { updateUser: async () => { calls.push("update"); return { error: null }; }, signOut: async (a) => { calls.push(a.scope); } } };
  assert.equal((await setRecoveredPassword({ client, newPassword: "abcdef", confirmPassword: "abcdeg" })).ok, false);
  assert.equal((await setRecoveredPassword({ client, newPassword: "abc", confirmPassword: "abc" })).ok, false);
  assert.deepEqual(calls, []);
  assert.equal((await setRecoveredPassword({ client, newPassword: "abcdef", confirmPassword: "abcdef" })).ok, true);
  assert.deepEqual(calls, ["update", "others"]);
});
