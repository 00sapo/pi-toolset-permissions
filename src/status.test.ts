import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultState } from "./state.ts";
import { statusLine, statusText } from "./status.ts";
test("reports permissions without isolation controls or promises", () => {
 const s = defaultState();
 assert.match(statusLine(s), /project/);
 assert.match(statusText(s), /without OS isolation/);
 assert.doesNotMatch(statusText(s), /custom mounts:|sandbox coverage:/);
});
