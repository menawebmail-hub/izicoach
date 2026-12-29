import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, scrubEvent } from "./scrub.js";

test("tokens in links never leave the browser", () => {
  const event = scrubEvent({
    request: { url: "https://app.izicoach.app/?invite=abc#access_token=secret", headers: { Referer: "x?invite=abc", "User-Agent": "UA" } },
  });
  assert.deepEqual(event.request, { url: "https://app.izicoach.app/", headers: { "User-Agent": "UA" } });
  assert.equal(redact("fetch failed https://x.supabase.co/rest/v1/coaches?email=eq.a%40b.com"), "fetch failed https://x.supabase.co/rest/v1/coaches");
});

test("emails, phones, user data and breadcrumbs are removed", () => {
  const event = scrubEvent({
    user: { ip_address: "1.2.3.4" },
    breadcrumbs: [{ message: "Juan" }],
    extra: { student: "Juan" },
    exception: { values: [{ type: "Error", value: "no se pudo guardar juan@correo.com (0981 123 456)" }] },
  });
  assert.equal(event.user, undefined);
  assert.equal(event.breadcrumbs, undefined);
  assert.equal(event.extra, undefined);
  assert.equal(event.exception.values[0].value, "no se pudo guardar [email] ([número])");
});
