import assert from "node:assert/strict";
import { test } from "node:test";
import { attachRegistryAdapter, concise, diagnosis, extensionRoot, extensionSources, hasInnerRegistration, unavailable } from "./forwarding.ts";

test("extension discovery deduplicates sources and excludes private and synthetic tools", () => {
	const tools = ["/foreign/ext.ts", "/foreign/ext.ts", "/own/index.ts", "<sdk:test>", "builtin:mcp"].map(path => ({ sourceInfo: { path } }));
	assert.deepEqual(extensionSources(tools, ["/own/index.ts"], ["/foreign/ext.ts", "./manual.ts"], "/project"), ["/foreign/ext.ts", "/project/manual.ts"]);
});

test("package mounts include sibling imports and use the nearest manifest", () => {
	assert.equal(extensionRoot("/packages/tool/src/index.ts", path => path === "/packages/tool/package.json"), "/packages/tool");
	assert.equal(extensionRoot("/extensions/foo.ts", () => false), "/extensions");
});

test("registry adapter preserves ownership across runtimes, definitions, and repeat refreshes", () => {
	class Runner { tools: any[]; constructor(tools: any[]) { this.tools = tools; } getAllRegisteredTools() { return this.tools; } }
	const anchorA = {}, anchorB = {};
	const entry = { definition: { name: "foreign", execute: () => "host" }, sourceInfo: { path: "/extension.ts" } };
	const first = new Runner([{ definition: anchorA }, entry]);
	const second = new Runner([{ definition: anchorB }, entry]);
	const untouched = new Runner([entry]);
	for (const [anchor, result] of [[anchorA, "A"], [anchorB, "B"]] as const) {
		assert.equal(attachRegistryAdapter(Runner, anchor, tool => tool === entry ? { ...tool, definition: { ...tool.definition, execute: () => result } } : tool), true);
	}
	assert.equal(first.getAllRegisteredTools()[1].definition.execute(), "A");
	assert.equal(second.getAllRegisteredTools()[1].definition.execute(), "B");
	assert.equal(untouched.getAllRegisteredTools()[0].definition.execute(), "host");
	assert.equal(first.getAllRegisteredTools()[1].sourceInfo, entry.sourceInfo);
	assert.equal(first.getAllRegisteredTools()[1].definition.execute(), "A");
	assert.equal(attachRegistryAdapter({}, {}, tool => tool), false);
});

test("diagnostics omit stack lines and require an explicit exemption", () => {
	assert.equal(concise(new Error("Unavailable\n at private/path.ts")), "Unavailable");
	assert.ok(concise("x".repeat(1000)).length <= 240);
	assert.match(unavailable("foreign"), /explicitly.*Unsandboxed/);
});


test("a diagnosis keeps the sentence that names the cause instead of clipping it", () => {
	// The cause sentence is longer than the one-line limit, and the advice comes after it.
	const long = "The inner Pi could not load the extension /pkg/src/inner-model.ts: a module it imports (./reason.ts) is not present inside the sandbox. "
		+ "The sandbox mounts each runtime file separately, so this is a launcher fault in pi-toolset-permissions and not a permission denial. "
		+ "No tool call was refused and no work was lost.";
	assert.ok(concise(new Error(long)).length <= 240);
	const report = diagnosis(new Error(long));
	assert.ok(report.length > 240, "a diagnosis is allowed to be longer than a one-line notice");
	assert.match(report, /\.\/reason\.ts/u);
	assert.match(report, /not a permission denial/u);
	// The first sentence always survives, even when the rest has to be dropped.
	for (const limit of [120, 200, 400]) {
		const clipped = diagnosis(new Error(long), limit);
		assert.match(clipped, /reason\.ts/u, `limit ${limit}`);
		assert.ok(clipped.length <= limit + 3, `limit ${limit} overshot: ${clipped.length}`);
	}
});

test("a diagnosis collapses line breaks and control bytes into one line", () => {
	const report = diagnosis(new Error("First line\n  second line\u0007"));
	// No line break survives, so a caller that keeps one line still gets the whole report.
	assert.equal(report.includes("\n"), false);
	assert.match(report, /^First line second line/u);
});

test("builtin extension discovery uses exact sources, not tool names", () => {
	const tools = [
		{ name: "codemode", sourceInfo: { path: "/third-party/codemode.ts" } },
		{ name: "codemode", sourceInfo: { path: "builtin:codemode" } },
		{ name: "tool_search", sourceInfo: { path: "builtin:tool-search" } },
		{ name: "other", sourceInfo: { path: "builtin:unknown" } },
	];
	assert.deepEqual(extensionSources(tools, [], [], "/project"), ["/third-party/codemode.ts", "builtin:codemode", "builtin:tool-search"]);
});

test("a tool that the inner registered counts even when it is absent this turn", () => {
	const inventory = new Map([
		["loader", { path: "/ext/loader.ts", exposure: "model-only" }],
		["hidden", { path: "/ext/hidden.ts", exposure: "hidden" }],
		["other", { path: "/ext/other.ts" }],
		["builtin", { path: "builtin:read", exposure: "direct" }],
	]);
	const tool = (path: string) => ({ sourceInfo: { path } });
	const canonical = (path: string) => path;
	assert.equal(hasInnerRegistration("loader", tool("/ext/loader.ts"), inventory, canonical), true);
	assert.equal(hasInnerRegistration("other", tool("/ext/other.ts"), inventory, canonical), true);
	assert.equal(hasInnerRegistration("builtin", tool("builtin:read"), inventory, canonical), true);
	assert.equal(hasInnerRegistration("hidden", tool("/ext/hidden.ts"), inventory, canonical), false);
	assert.equal(hasInnerRegistration("loader", tool("/ext/elsewhere.ts"), inventory, canonical), false);
	assert.equal(hasInnerRegistration("missing", tool("/ext/missing.ts"), inventory, canonical), false);
	assert.equal(hasInnerRegistration("loader", undefined, inventory, canonical), false);
	assert.equal(hasInnerRegistration("loader", { sourceInfo: {} }, inventory, canonical), false);
});
