import { test } from "node:test";
import assert from "node:assert/strict";
import { encode } from "uqr";
import { inviteQrPath } from "./inviteQr.js";

const URL = "https://app.izicoach.app/?invite=ABC123";

test("inviteQrPath: one unit square per dark module of the uqr matrix, quiet zone included", () => {
  const { size, d } = inviteQrPath(URL);
  const ref = encode(URL, { ecc: "M", border: 4 });
  assert.equal(size, ref.size);
  const dark = ref.data.flat().filter(Boolean).length;
  assert.equal((d.match(/M/g) || []).length, dark);
  // quiet zone: no module drawn in the outer 4 rows/cols
  for (const [, x, y] of d.matchAll(/M(\d+) (\d+)/g)) {
    assert.ok(+x >= 4 && +y >= 4 && +x < size - 4 && +y < size - 4, `module ${x},${y} inside the quiet zone`);
  }
  // top-left finder pattern starts right after the quiet zone
  assert.ok(d.startsWith("M4 4h1v1h-1z"));
});

test("inviteQrPath: different invite codes give different QR", () => {
  assert.notEqual(inviteQrPath(URL).d, inviteQrPath(URL.replace("ABC123", "XYZ789")).d);
});
