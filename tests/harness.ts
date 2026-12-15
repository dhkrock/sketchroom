// Tiny expect() on top of node:test, so tests run with no extra test framework.
import assert from "node:assert/strict";
export { describe, it } from "node:test";

export function expect(actual: unknown) {
  const api = {
    toBe: (expected: unknown) => assert.equal(actual, expected),
    toMatch: (re: RegExp) => assert.match(String(actual), re),
    not: {
      toBeNull: () => assert.notEqual(actual, null),
    },
  };
  return api;
}
