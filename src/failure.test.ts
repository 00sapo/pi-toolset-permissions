import assert from "node:assert/strict";
import { test } from "node:test";
import { describeInnerFailure, failedExtension, failureCause, isBenignDiagnostic } from "./failure.ts";

// The real stderr of a launch that lost a mount. The extension warning comes first, so the
// old behaviour, which kept only the first line, reported the warning and hid the cause.
const NOISE = "[pi-subagents] proxy-aware HTTP dispatcher not installed: undici.install is not a function. (In 'undici.install()', 'undici.install' is undefined)";
const MISSING_MODULE = `Error: Failed to load extension "/pkg/src/inner-model.ts": Failed to load extension: Cannot find module './reason.ts'`;

test("the cause of a load failure survives the warning that precedes it", () => {
	const stderr = `${NOISE}\n${MISSING_MODULE}`;
	assert.equal(isBenignDiagnostic(NOISE), true);
	assert.match(failureCause(stderr) ?? "", /Cannot find module/);

	const message = describeInnerFailure(stderr, "exit code 1");
	// The first sentence names the module and the file, so a caller that keeps one line is right.
	assert.match(message.split(/(?<=\.)\s/u)[0], /inner-model\.ts/u);
	assert.match(message, /\(\.\/reason\.ts\)/u);
	assert.match(message, /not a permission denial/u);
	// The warning is not presented as the cause.
	assert.doesNotMatch(message, /undici/u);
});

test("a missing mount is described as a launcher fault, not a denied permission", () => {
	const message = describeInnerFailure(MISSING_MODULE, "exit code 1");
	assert.match(message, /launcher fault in pi-toolset-permissions/u);
	assert.match(message, /No tool call was refused/u);
	// The phrase that used to mislead: nothing here blames a permission or a policy.
	assert.doesNotMatch(message, /permission denied|denied by|blocked by the toolset/u);
});

test("the failed extension is read from the raw output, not from the rewritten report", () => {
	const stderr = `${NOISE}\n${MISSING_MODULE}`;
	assert.equal(failedExtension(stderr), "/pkg/src/inner-model.ts");
	// The report rewrites the loader line, so the launcher must not search the report for it.
	assert.doesNotMatch(describeInnerFailure(stderr, "exit code 1"), /Failed to load extension "/u);
	assert.equal(failedExtension("nothing to report"), undefined);
});

test("a sandbox that never started says so, and does not blame a permission", () => {
	const message = describeInnerFailure("bwrap: Can't mount proc on /proc: Operation not permitted", "exit code 1");
	assert.match(message, /bwrap/u);
	assert.match(message, /never started/u);
	assert.match(message, /no permission was denied/iu);
});

test("an extension that fails for another reason keeps its own diagnostic", () => {
	const message = describeInnerFailure('Failed to load extension "/pkg/ext.ts": Failed to load extension: Expected a default export', "exit code 1");
	assert.match(message, /Expected a default export/u);
	assert.match(message, /not a permission denial/u);
});

test("a stop with no useful diagnostic reports the exit status instead of inventing a cause", () => {
	for (const stderr of ["", NOISE, `\n\n${NOISE}\n`]) {
		const message = describeInnerFailure(stderr, "signal SIGKILL");
		assert.match(message, /signal SIGKILL/u);
		assert.match(message, /No tool ran/u);
		// A warning must never be presented as the cause of the stop.
		assert.doesNotMatch(message, /undici[^.]*because/u);
	}
	const noisy = describeInnerFailure(NOISE, "exit code 1");
	assert.match(noisy, /only diagnostics that an extension prints on a successful load/u);
});

test("an empty cause list still yields a readable message", () => {
	const message = describeInnerFailure("some unrelated output", "exit code 1");
	assert.match(message, /inner Pi stopped \(exit code 1\)/u);
	assert.match(message, /no permission was denied/iu);
});

test("a diagnostic split across two lines is still recognised", () => {
	// Pi and Node both wrap a long loader error, so the module name can land on its own line.
	const split = "Failed to load extension \"/pkg/src/inner-model.ts\": Failed to load extension:\nCannot find module './reason.ts'";
	assert.match(failureCause(split) ?? "", /inner-model\.ts/u);
	assert.match(describeInnerFailure(split, "exit code 1"), /\(\.\/reason\.ts\)/u);
});

test("a cause is reported once, in words, and left terminated", () => {
	const message = describeInnerFailure(MISSING_MODULE, "exit code 1");
	// The raw loader line is rewritten, not pasted, so it must not appear twice.
	assert.equal(message.match(/inner-model\.ts/gu)?.length, 1);
	assert.equal(message.match(/reason\.ts/gu)?.length, 1);
	assert.equal(message.endsWith(" "), false);
	assert.match(message, /[.;]$/u);
});
