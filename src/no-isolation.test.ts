import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { test } from "node:test";

test("runtime imports resolve and isolation backends are absent", () => {
 const root = new URL("./", import.meta.url);
 for (const name of readdirSync(root).filter(n => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
  const source = readFileSync(new URL(name, root), "utf8");
  for (const match of source.matchAll(/from ["'](\.\/[^"']+)["']/g)) {
   assert.ok(existsSync(new URL(match[1],root)), `${name}: missing ${match[1]}`);
  }
  assert.doesNotMatch(source, /PI_TOOLSET_INNER|registerProvider\(|ExtensionRunner|bwrap|sandbox-exec/);
 }
 for (const name of ["isolated.ts","isolated-launcher.ts","sandboxes.ts","inner-relay.mjs","inner-model.ts","bridge.ts"]) {
  assert.equal(existsSync(new URL(name,root)),false,name);
 }
});
