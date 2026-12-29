import { test } from "node:test";
import assert from "node:assert/strict";
import { fitWithin } from "./resizePhoto.js";

test("large landscape and portrait photos are limited on their long side", () => {
  assert.deepEqual(fitWithin(4032, 3024), { width: 512, height: 384 });
  assert.deepEqual(fitWithin(3024, 4032), { width: 384, height: 512 });
});

test("small photos are not enlarged", () => {
  assert.deepEqual(fitWithin(200, 100), { width: 200, height: 100 });
});

test("extreme ratios never reach zero", () => {
  assert.deepEqual(fitWithin(10000, 2), { width: 512, height: 1 });
});
