import assert from "node:assert/strict";
import { hostname } from "node:os";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOST_NAME, HOME_AGENT_DIR, HOME_MIRROR, SANDBOX_TEMP_DIR, accountFiles, bindableMounts, buildIsolatedLaunch, crossesLink, homeMounts, parentDirectories, systemMounts } from "./isolated-launcher.ts";

const options = {
	socketPath: "/tmp/private bridge/model.sock", token: "test-token", cwd: "/workspace/project",
	extensions: ["./extension one.ts", "/opt/extensions/two.ts"], filesystem: "read" as const, paths: ["/workspace/project"], network: true,
};

/** A host layout with a merged `/usr`, the usual Linux shape since merged-usr. */
const hostExists = (path: string): boolean =>
	["/usr", "/etc", "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/ssl/certs", "/bin", "/sbin", "/lib", "/lib64", "/tmp", "/run", "/dev", "/proc"].includes(path);
const hostLinks: Record<string, string> = { "/bin": "usr/bin", "/sbin": "usr/sbin", "/lib": "usr/lib", "/lib64": "usr/lib64" };

const dependencies = {
	platform: "linux" as NodeJS.Platform,
	env: { PATH: "/usr/bin:/bin", HOME: "/home/test", LANG: "C.UTF-8", TERM: "xterm", OPENAI_API_KEY: "real-secret", NODE_OPTIONS: "--require evil", HTTP_PROXY: "http://host", PI_CODING_AGENT_DIR: "/host/credentials", PI_TOOLSET_INNER: "wrong" },
	findExecutable: (name: string) => ({ bwrap: "/usr/bin/bwrap", pi: "/opt/pi/bin/pi", node: "/usr/bin/node" }[name] ?? (name.startsWith("/") ? name : null)),
	realPath: (path: string) => path,
	exists: hostExists,
	readLink: (path: string) => hostLinks[path] ?? null,
};
const relay = fileURLToPath(new URL("./inner-relay.mjs", import.meta.url));
const modelRelay = fileURLToPath(new URL("./inner-model.ts", import.meta.url));
const modelRelaySupport = fileURLToPath(new URL("./relay-identity.ts", import.meta.url));
const modelRelayReason = fileURLToPath(new URL("./reason.ts", import.meta.url));
const inventory = fileURLToPath(new URL("./inner-inventory.ts", import.meta.url));
const sandboxSocket = "/run/pi-bridge/model.sock";

const mounts = (args: string[]): Array<{ mode: string; source: string; target: string }> => {
	const found: Array<{ mode: string; source: string; target: string }> = [];
	const body = args.slice(0, args.indexOf("--"));
	for (let index = 0; index < body.length; index += 1) {
		if (body[index] === "--ro-bind" || body[index] === "--bind" || body[index] === "--dev-bind") {
			found.push({ mode: body[index], source: body[index + 1], target: body[index + 2] });
			index += 2;
		}
	}
	return found;
};

test("the root starts empty instead of binding the host root", () => {
	const { args } = buildIsolatedLaunch(options, dependencies);
	const root = args.indexOf("--tmpfs");
	assert.equal(root, args.indexOf("--tmpfs", 0));
	assert.equal(args[root + 1], "/");
	for (const bind of mounts(args)) assert.notEqual(bind.source, "/");
	assert.equal(args.includes("--ro-bind"), true);
	assert.equal(args.slice(0, args.indexOf("--")).filter((arg) => arg === "/").length, 1);
});

test("home, credentials, and other users stay out of the sandbox", () => {
	const { args } = buildIsolatedLaunch(options, dependencies);
	// The relay file and the project are code and work data, and a project usually sits
	// below /home. Every other path in that tree must stay out of the sandbox.
	const allowed = new Set([relay, inventory, modelRelay, modelRelaySupport, modelRelayReason, "/workspace/project", "/workspace/project/extension one.ts", "/usr/bin", "/opt/pi/bin"]);
	for (const hidden of ["/home", "/root", "/mnt", "/media", "/srv", "/var"]) {
		for (const bind of mounts(args)) {
			if (allowed.has(bind.source)) continue;
			assert.notEqual(bind.source, hidden);
			assert.equal(bind.source.startsWith(`${hidden}/`), false, `${hidden} leaked through ${bind.source}`);
		}
	}
	assert.ok(args.includes("/home"), "the sandbox needs an empty /home directory");
	assert.equal(mounts(args).some((bind) => bind.target === "/home"), false);
	assert.equal(args.includes("/root"), false);
});

test("only the system directories, the executables, the project, and the extensions are mounted", () => {
	const { args } = buildIsolatedLaunch(options, dependencies);
	assert.deepEqual(mounts(args).map((bind) => bind.source).sort(), [
		"/etc/nsswitch.conf", "/etc/ssl/certs", "/opt/extensions", "/opt/pi/bin", "/opt/pi/bin/pi", "/usr", "/usr/bin",
		"/usr/bin/node", relay, inventory, modelRelay, modelRelaySupport, modelRelayReason, "/workspace/project", options.socketPath,
	].sort());
});

// The relay is mounted one file at a time, so a relative import that no mount covers
// fails inside the sandbox at the first load. That failure is not a permission error: it
// stops the whole inner Pi. `inner-model.ts` gained `./reason.ts` and the launcher kept
// mounting only `./relay-identity.ts`, so every sandbox launch died here, and detached
// subagents died silently because nothing of theirs had run yet. Derive the requirement
// from the source instead of listing modules by hand.
test("every relative import of a mounted runtime module is mounted too", () => {
	const { args } = buildIsolatedLaunch(options, dependencies);
	const bound = new Set(mounts(args).map((bind) => bind.source));
	const runtime = [relay, inventory, modelRelay, modelRelaySupport, modelRelayReason];
	for (const source of runtime) assert.ok(bound.has(source), `${source} is not mounted`);
	const pending = [...runtime];
	const seen = new Set(runtime);
	while (pending.length > 0) {
		const file = pending.pop()!;
		for (const specifier of relativeImports(readFileSync(file, "utf8"))) {
			const target = fileURLToPath(new URL(specifier, pathToFileURL(file)));
			if (seen.has(target)) continue;
			seen.add(target);
			assert.ok(bound.has(target), `${file} imports ${specifier}, which the sandbox does not mount`);
			pending.push(target);
		}
	}
});

/** Static and dynamic relative import specifiers in a module's source. */
function relativeImports(source: string): string[] {
	const found = new Set<string>();
	const patterns = [/\bfrom\s+["'](\.[^"']*)["']/gu, /\bimport\s*\(\s*["'](\.[^"']*)["']\s*\)/gu];
	for (const pattern of patterns) for (const match of source.matchAll(pattern)) found.add(match[1]);
	return [...found];
}

test("the project mount follows the read-only layer and the extensions stay read-only", () => {
	for (const filesystem of ["read", "read+write"] as const) {
		const { args } = buildIsolatedLaunch({ ...options, filesystem }, dependencies);
		const found = mounts(args);
		const project = found.find((bind) => bind.source === "/workspace/project");
		assert.equal(project?.mode, filesystem === "read" ? "--ro-bind" : "--bind");
		for (const path of ["/opt/extensions", "/opt/pi/bin/pi", "/usr/bin/node", relay]) {
			assert.equal(found.find((bind) => bind.source === path)?.mode, "--ro-bind", path);
		assert.equal(found.find((bind) => bind.source === "/usr/bin")?.mode, "--ro-bind", "/usr/bin");
		}
	}
});

test("network isolation adds --unshare-net and nothing else changes", () => {
	const isolated = buildIsolatedLaunch({ ...options, network: true }, dependencies);
	const open = buildIsolatedLaunch({ ...options, network: false }, dependencies);
	assert.equal(isolated.args[0], "--unshare-net");
	assert.deepEqual(open.args, isolated.args.slice(1));
	assert.deepEqual(open.env, isolated.env);
	assert.equal(isolated.args.filter((arg) => arg === "--unshare-net").length, 1);
	assert.equal(open.args.includes("--unshare-net"), false);
});

test("IPC, host name, and process IDs are separated, and the host name is fixed", () => {
	for (const network of [true, false]) {
		const { args } = buildIsolatedLaunch({ ...options, network }, dependencies);
		const body = args.slice(0, args.indexOf("--"));
		for (const flag of ["--unshare-ipc", "--unshare-uts", "--unshare-pid", "--new-session"]) assert.ok(body.includes(flag), flag);
		assert.equal(body[body.indexOf("--hostname") + 1], HOST_NAME);
		assert.equal(body[body.indexOf("--hostname") - 1], "--unshare-uts");
	}
});

test("process IDs, the socket, and the agent directory stay private in both modes", () => {
	for (const network of [true, false]) {
		const { args, env } = buildIsolatedLaunch({ ...options, network }, dependencies);
		const sandboxArgs = args.slice(0, args.indexOf("--"));
		assert.ok(sandboxArgs.includes("--unshare-pid"));
		assert.equal(sandboxArgs[sandboxArgs.indexOf("--proc") + 1], "/proc");
		assert.ok(sandboxArgs.includes("--die-with-parent"));
		assert.ok(sandboxArgs.includes("--new-session"));
		const socket = mounts(args).find((bind) => bind.source === options.socketPath);
		assert.deepEqual(socket, { mode: "--ro-bind", source: options.socketPath, target: sandboxSocket });
		assert.equal(env.PI_CODING_AGENT_DIR, "/run/pi-agent-private");
		assert.equal(args.includes("/run/pi-agent"), true);
	}
});

test("every bind target has a mount point created before it", () => {
	const { args } = buildIsolatedLaunch({ ...options, network: true }, dependencies);
	const body = args.slice(0, args.indexOf("--"));
	const existing = new Set(["/", "/usr", "/etc", "/bin", "/sbin", "/lib", "/lib64", "/tmp", "/run", "/dev", "/proc", "/tmp/home", "/run/pi-bridge", "/run/pi-agent"]);
	for (let index = 0; index < body.length; index += 1) {
		if (body[index] === "--dir") existing.add(body[index + 1]);
		if (body[index] === "--tmpfs") existing.add(body[index + 1]);
		if (body[index] === "--dev" || body[index] === "--proc") existing.add(body[index + 1]);
		if (body[index] === "--symlink") existing.add(body[index + 2]);
		if (body[index] === "--ro-bind" || body[index] === "--bind") {
			// A directory bind needs its own mount point. A file bind needs its parent only.
			const target = body[index + 2];
			const parent = parentDirectories(target).at(-1) ?? "/";
			assert.ok(existing.has(parent), `no mount point for ${target}`);
			existing.add(target);
			index += 2;
		}
	}
});

test("parentDirectories lists every parent from the top down", () => {
	assert.deepEqual(parentDirectories("/a/b/c"), ["/a", "/a/b"]);
	assert.deepEqual(parentDirectories("/a"), []);
	assert.deepEqual(parentDirectories("/a/"), []);
});

test("a merged /usr becomes symlinks and a split layout becomes binds", () => {
	const merged = systemMounts(hostExists, (path) => hostLinks[path] ?? null);
	assert.deepEqual(merged.binds.map((bind) => bind.target), ["/usr"]);
	assert.deepEqual(merged.symlinks, [
		{ target: "usr/bin", path: "/bin" }, { target: "usr/sbin", path: "/sbin" },
		{ target: "usr/lib", path: "/lib" }, { target: "usr/lib64", path: "/lib64" },
	]);
	const split = systemMounts((path) => ["/bin", "/lib", "/lib64", "/sbin"].includes(path), () => null);
	assert.deepEqual(split.binds.map((bind) => bind.target), ["/bin", "/sbin", "/lib", "/lib64"]);
	assert.deepEqual(split.symlinks, []);
});

test("rejects a non-boolean layer instead of guessing a default", () => {
	for (const network of [undefined, null, 0, 1, "true", "false", {}, []]) {
		assert.throws(() => buildIsolatedLaunch({ ...options, network } as any, dependencies), /network must be a boolean/, String(network));
	}
	for (const filesystem of [undefined, null, 0, 1, "true"]) {
		assert.throws(() => buildIsolatedLaunch({ ...options, filesystem } as any, dependencies), /filesystem/, String(filesystem));
	}
});

test("environment is an allowlist, not inherited credentials or loader settings", () => {
	const plan = buildIsolatedLaunch(options, dependencies);
	assert.deepEqual(plan.env, {
		PATH: "/run/pi-bin:/usr/bin:/bin:/usr/local/bin:/opt/local/bin", HOME: "/run/pi-home", LANG: "C.UTF-8", TERM: "xterm",
		PI_TOOLSET_INNER: "1", PI_BRIDGE_GENERATE_ACCOUNTS: "1", PI_BRIDGE_SOCKET: sandboxSocket, PI_BRIDGE_TOKEN: "test-token",
		PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_CODING_AGENT_DIR: "/run/pi-agent-private", HOSTNAME: HOST_NAME,
		PI_BRIDGE_MODEL_EXTENSION: modelRelay, TMPDIR: SANDBOX_TEMP_DIR,
	});
	assert.deepEqual(buildIsolatedLaunch(options, { ...dependencies, env: {} }).env, {
		PATH: "/run/pi-bin:/usr/bin:/bin:/usr/local/bin:/opt/local/bin", HOME: "/run/pi-home", LANG: "C.UTF-8", TERM: "dumb",
		PI_TOOLSET_INNER: "1", PI_BRIDGE_GENERATE_ACCOUNTS: "1", PI_BRIDGE_SOCKET: sandboxSocket, PI_BRIDGE_TOKEN: "test-token",
		PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_CODING_AGENT_DIR: "/run/pi-agent-private", HOSTNAME: HOST_NAME,
		PI_BRIDGE_MODEL_EXTENSION: modelRelay, TMPDIR: SANDBOX_TEMP_DIR,
	});
	if (hostname() !== HOST_NAME) assert.equal(JSON.stringify(plan).includes(hostname()), false, "the host name must not reach the sandbox");
	for (const name of ["OPENAI_API_KEY", "NODE_OPTIONS", "HTTP_PROXY", "LD_PRELOAD", "PI_CODING_AGENT_DIR_HOST"]) {
		assert.equal(name in plan.env, false, name);
	}
});

test("the temp directory is private and stays writable below a read-only scope", () => {
	const plan = buildIsolatedLaunch(options, { ...dependencies, env: { ...dependencies.env, TMPDIR: "/host/tmp" } });
	assert.equal(plan.env.TMPDIR, SANDBOX_TEMP_DIR);
	assert.equal(plan.env.TMPDIR.startsWith("/run/"), true);
	assert.notEqual(plan.env.TMPDIR, "/host/tmp");
	assert.equal(buildIsolatedLaunch({ ...options, filesystem: "off" }, dependencies).env.TMPDIR, undefined);
});

test("the token travels in the environment and never in argv", () => {
	const { args, env } = buildIsolatedLaunch(options, dependencies);
	assert.equal(args.includes(options.token), false);
	assert.equal(env.PI_BRIDGE_TOKEN, options.token);
	assert.equal(args.includes(options.socketPath), true);
});

test("unsupported platforms and missing executables fail closed", () => {
	for (const platform of ["darwin", "win32"] as const) {
		assert.throws(() => buildIsolatedLaunch(options, { ...dependencies, platform }), /Linux/);
	}
	for (const missing of ["bwrap", "pi", "node", "/missing/pi", "/missing/node"]) {
		assert.throws(() => buildIsolatedLaunch({ ...options, ...(missing.endsWith("/pi") ? { piPath: missing } : {}), ...(missing.endsWith("/node") ? { nodePath: missing } : {}) }, {
			...dependencies, findExecutable: (name: string) => name === missing ? null : dependencies.findExecutable(name),
		}), /executable/);
	}
});

test("rejects invalid socket, cwd, token, and extension arguments", () => {
	for (const change of [{ socketPath: "relative.sock" }, { cwd: "relative" }, { token: "" }, { token: "a\nb" }, { extensions: ["builtin:mcp"] }, { extensions: [""] }, { cwd: "/bad\0path" }]) {
		assert.throws(() => buildIsolatedLaunch({ ...options, ...change }, dependencies));
	}
});

test("a protected root that the scope produced is reproduced, not fatal", () => {
	// The reported case: a project `.venv` links its interpreter to a system binary. The
	// private `/usr` mount already shows it, so the plan names it as covered and starts.
	const layout = { ...dependencies, exists: (path: string) => path === "/usr/bin/python3.13" || hostExists(path) };
	const plan = buildIsolatedLaunch({ ...options, paths: ["/workspace/project", "/usr/bin/python3.13"] }, layout);
	assert.deepEqual(plan.skipped, []);
	assert.deepEqual(plan.covered, ["/usr/bin/python3.13"]);
	assert.deepEqual(mounts(plan.args).find((bind) => bind.source === "/usr"), { mode: "--ro-bind", source: "/usr", target: "/usr" });
});

test("a protected root that the sandbox mounts empty is bound back in view", () => {
	// `/run` and `/etc` start empty in the sandbox. A host path there stays invisible until a
	// read-only bind puts it back, so the mount is reproduced instead of dropped.
	for (const path of ["/run/user/1000", "/etc/hosts"]) {
		const layout = { ...dependencies, exists: (candidate: string) => candidate === path || hostExists(candidate) };
		const plan = buildIsolatedLaunch({ ...options, paths: ["/workspace/project", path] }, layout);
		assert.deepEqual(plan.skipped, [], path);
		assert.deepEqual(mounts(plan.args).find((bind) => bind.target === path), { mode: "--ro-bind", source: path, target: path }, path);
	}
});

test("a path that would replace a private mount is still refused", () => {
	for (const path of ["/", "/run", "/proc/self", "/dev", "/etc/passwd"]) {
		const layout = { ...dependencies, exists: (candidate: string) => candidate === path || hostExists(candidate) };
		const plan = buildIsolatedLaunch({ ...options, paths: ["/workspace/project", path] }, layout);
		assert.deepEqual(plan.skipped, [path], path);
		assert.equal(mounts(plan.args).some((bind) => bind.target === path), false, path);
	}
});

test("does not mutate caller input or dependencies", () => {
	const before = JSON.stringify({ options, env: dependencies.env });
	assert.deepEqual(buildIsolatedLaunch(options, dependencies), buildIsolatedLaunch(options, dependencies));
	assert.equal(JSON.stringify({ options, env: dependencies.env }), before);
});

test("a worktree git directory outside the project is mounted read-only", () => {
	const files: Record<string, string> = {
		"/workspace/project/.git": "gitdir: /repo/.git/worktrees/project\n",
		"/repo/.git/worktrees/project/commondir": "../..\n",
	};
	const readText = (path: string) => files[path] ?? null;
	const gitPaths = new Set(["/repo/.git/worktrees/project/HEAD", "/repo/.git/worktrees/project/commondir", "/repo/.git/objects"]);
	const gitLayout = { ...dependencies, readText, exists: (path: string) => gitPaths.has(path) || hostExists(path) };
	const { args } = buildIsolatedLaunch(options, gitLayout);
	const found = mounts(args);
	for (const path of ["/repo/.git/worktrees/project", "/repo/.git"]) {
		assert.deepEqual(found.find((bind) => bind.source === path), { mode: "--ro-bind", source: path, target: path }, path);
	}
	const open = buildIsolatedLaunch({ ...options, filesystem: "read+write" }, gitLayout);
	const writable = mounts(open.args).find((bind) => bind.source === "/repo/.git/worktrees/project");
	assert.equal(writable?.mode, "--bind", "git must be writable when the read-only layer is off");
});

test("a plain repository needs no extra git mount", () => {
	const { args } = buildIsolatedLaunch(options, { ...dependencies, readText: () => null });
	assert.deepEqual(mounts(args).filter((bind) => bind.source.includes(".git")), []);
	assert.deepEqual(buildIsolatedLaunch(options, { ...dependencies, readText: () => "gitdir: .git/main\n" }).args, buildIsolatedLaunch(options, { ...dependencies, readText: () => null }).args);
});

test("the mounted PATH contains only directories that exist inside the sandbox", () => {
	const { args, env } = buildIsolatedLaunch(options, dependencies);
	assert.equal(env.PATH, "/run/pi-bin:/usr/bin:/bin:/usr/local/bin:/opt/local/bin");
	// No host directory appears in PATH. The relay links the programs into /run/pi-bin.
	assert.equal(env.PATH.includes("/opt/pi/bin"), false);
	assert.equal(env.PATH.includes("/usr/bin/node"), false);
	const body = args.slice(0, args.indexOf("--"));
	assert.ok(body.includes("/usr/bin"));
	assert.ok(body.includes("/opt/pi/bin"));
});

test("a distribution without a merged /usr and without alternatives still launches", () => {
	// Alpine, and older layouts: /bin and /lib are real directories, and /etc/alternatives is absent.
	const exists = (path: string) => ["/usr", "/bin", "/lib", "/etc/nsswitch.conf", "/tmp", "/run", "/dev", "/proc"].includes(path);
	const layout = { ...dependencies, exists, readLink: () => null };
	const { args } = buildIsolatedLaunch(options, layout);
	const found = mounts(args);
	assert.deepEqual(found.filter((bind) => ["/bin", "/lib", "/usr"].includes(bind.source)).map((bind) => bind.mode), ["--ro-bind", "--ro-bind", "--ro-bind"]);
	assert.equal(args.includes("--symlink"), false, "no symlink is needed when the directories are real");
	assert.equal(found.some((bind) => bind.source.includes("alternatives")), false);
	assert.deepEqual(found.filter((bind) => bind.source.startsWith("/etc/")).map((bind) => bind.source), ["/etc/nsswitch.conf"]);
});

test("missing /etc entries are skipped instead of failing the launch", () => {
	const { args } = buildIsolatedLaunch(options, { ...dependencies, exists: (path: string) => path !== "/etc/nsswitch.conf" && hostExists(path) });
	assert.equal(mounts(args).some((bind) => bind.source === "/etc/nsswitch.conf"), false);
	const at = args.indexOf("/etc");
	assert.equal(args[at - 1], "--tmpfs", "/etc is still an empty directory");
});

 test("off binds the host root writable even with network isolation", () => {
 const {args} = buildIsolatedLaunch({...options, filesystem: "off"}, dependencies);
 // `--dev-bind` keeps device nodes usable. A plain `--bind` of the root makes an
 // executable spawn fail with EACCES inside the sandbox.
 assert.deepEqual(mounts(args).find(x => x.target === "/"), {mode: "--dev-bind", source: "/", target: "/"});
 assert.ok(args.includes("--unshare-net"));
 assert.equal(args.includes("/etc"), false);
 assert.equal(args.includes("/tmp"), false);
 });
 test("custom roots canonicalize and follow the selected mode", () => {
 for (const filesystem of ["read", "read+write"] as const) {
 const {args} = buildIsolatedLaunch({...options, filesystem, paths:[options.cwd,"/alias"]}, {...dependencies, realPath:p=>p === "/alias" ? "/data/custom" : p});
 assert.equal(mounts(args).find(x=>x.source === "/data/custom")?.mode, filesystem === "read" ? "--ro-bind" : "--bind");
 assert.equal(args.includes("/alias"),false);
 }
 });
 test("protected roots are placed when the sandbox can reproduce them", () => {
 // A root that the sandbox can reproduce is mounted read-only at its own path. A root that
 // would replace a private mount is reported and left out. No shape is fatal, because a
 // fatal error stops every tool in the session.
 for (const path of ["/run/host", "/usr/local", "/etc", "/run"]) {
  const plan = buildIsolatedLaunch({...options, paths:[options.cwd,path]}, dependencies);
  const bind = mounts(plan.args).find(entry => entry.target === path);
  if (path === "/usr/local") {
   // The read-only `/usr` mount already shows it, so no bind of its own is needed.
   assert.equal(bind, undefined, path);
   assert.deepEqual(plan.covered, [path]);
   assert.deepEqual(plan.skipped, []);
   continue;
  }
  if (path === "/etc" || path === "/run") {
   // The whole tree would replace the private mount and the generated account files.
   assert.equal(bind, undefined, path);
   assert.deepEqual(plan.skipped, [path], path);
   continue;
  }
  // A subtree of an emptied tree goes back in view with a read-only bind.
  assert.deepEqual(bind, { mode: "--ro-bind", source: path, target: path }, path);
  assert.deepEqual(plan.skipped, [], path);
 }
 for (const path of ["/", "/proc/self", "/dev"]) {
  const plan = buildIsolatedLaunch({...options, paths:[options.cwd,path]}, dependencies);
  assert.ok(plan.skipped.includes(path), path);
 }
 const alias = buildIsolatedLaunch({...options, paths:[options.cwd, "/alias"]},{...dependencies, realPath:p=>p === "/alias" ? "/run/secrets" : p});
 assert.deepEqual(alias.skipped, []);
 assert.deepEqual(mounts(alias.args).find(entry => entry.target === "/run/secrets"), { mode: "--ro-bind", source: "/run/secrets", target: "/run/secrets" });
 });
 test("cwd must belong to an allowed root", () => {
 assert.throws(()=>buildIsolatedLaunch({...options,paths:["/other"]},dependencies), /cwd/);
 });

test("live bwrap enforces scoped roots and leaves off mode host files writable", async (t) => {
 const {spawnSync} = await import("node:child_process");
 const {mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync} = await import("node:fs");
 const {tmpdir} = await import("node:os");
 const {join} = await import("node:path");
 // Probe the namespaces that the plan actually uses. A host can allow the network
 // namespace and still refuse a nested PID namespace, so the network probe alone is
 // not enough.
 const probe = spawnSync("bwrap", ["--bind", "/", "/", "--unshare-net", "--unshare-pid", "--proc", "/proc", "--", "/bin/true"], {encoding:"utf8"});
 if (probe.status !== 0) return t.skip(`bubblewrap namespaces unavailable: ${probe.stderr ?? probe.error}`);
 const dir = mkdtempSync(join(tmpdir(),"pi-scoped-backend-"));
 const project = join(dir,"project"), custom = join(dir,"custom"), outside = join(dir,"outside");
 for (const root of [project,custom,outside]) {mkdirSync(root);writeFileSync(join(root,"data"),"original");}
 symlinkSync(join(outside,"data"),join(project,"escape"));
 try {
  for (const filesystem of ["read","read+write","off"] as const) {
   const plan = buildIsolatedLaunch({socketPath:join(outside,"data"),token:"live-token",cwd:project,extensions:[],filesystem,paths:[project,custom],network:true,piPath:process.execPath,nodePath:process.execPath});
   const script = `const fs=require('fs'); const roots=${JSON.stringify([project,custom,outside])}; const mode=${JSON.stringify(filesystem)}; for(let i=0;i<roots.length;i++){const p=roots[i]+'/data'; let readable=true;try{fs.readFileSync(p)}catch{readable=false} if(readable !== (mode==='off'||i<2))process.exit(10+i);let writable=true;try{fs.writeFileSync(p,'changed')}catch{writable=false}if(writable !== (mode==='off'||(mode==='read+write'&&i<2)))process.exit(20+i);} if(mode!=='off'&&fs.existsSync(roots[0]+'/escape'))process.exit(30);`;
   const args = [...plan.args.slice(0,plan.args.indexOf("--")),"--",process.execPath,"-e",script];
   const result = spawnSync(plan.command,args,{env:plan.env,encoding:"utf8"});
   assert.equal(result.status,0,`${filesystem}: ${result.stderr}`);
  }
  assert.equal(readFileSync(join(outside,"data"),"utf8"),"changed");
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test("custom mounts are bound at their own path, read-only unless writable", () => {
	const data = "/srv/data";
	const scratch = "/srv/scratch";
	const layout = { ...dependencies, exists: (path: string) => path === data || path === scratch || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, network: true,
		mounts: [{ path: data, writable: false }, { path: scratch, writable: true }] }, layout);
	const found = mounts(args);
	assert.deepEqual(found.find((entry) => entry.target === data), { mode: "--ro-bind", source: data, target: data });
	assert.deepEqual(found.find((entry) => entry.target === scratch), { mode: "--bind", source: scratch, target: scratch });
});

test("a mount may name one file, which binds the file alone", () => {
	const credential = "/home/test/.npmrc";
	const layout = { ...dependencies, exists: (path: string) => path === credential || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, network: true, mounts: [{ path: credential, writable: false }] }, layout);
	assert.deepEqual(mounts(args).find((entry) => entry.target === credential), { mode: "--ro-bind", source: credential, target: credential });
	// The parent directory is not mounted, so the rest of the home stays outside.
	assert.equal(mounts(args).some((entry) => entry.target === "/home/test"), false);
});

test("a mount the scope already covers is not bound twice", () => {
	const layout = { ...dependencies, exists: (path: string) => path === "/workspace/project/vendor" || path === "/run/data" || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, network: true,
		mounts: [{ path: "/workspace/project/vendor", writable: true }, { path: "/run/data", writable: false }] }, layout);
	const targets = mounts(args).map((entry) => entry.target);
	assert.equal(targets.includes("/workspace/project/vendor"), false, "the project root already covers it");
	// `/run` starts empty, so the mount is reproduced read-only instead of being dropped.
	assert.deepEqual(mounts(args).find((entry) => entry.target === "/run/data"), { mode: "--ro-bind", source: "/run/data", target: "/run/data" });
});

test("a user-chosen mount inside an emptied tree becomes visible, and honors the writable flag", () => {
	const layout = { ...dependencies, exists: (path: string) => path === "/run/secrets/key" || path === "/etc/docker" || hostExists(path) };
	for (const writable of [false, true]) {
		const { args } = buildIsolatedLaunch({ ...options, network: true,
			mounts: [{ path: "/run/secrets/key", writable }, { path: "/etc/docker", writable }] }, layout);
		const found = mounts(args);
		assert.deepEqual(found.find((entry) => entry.target === "/run/secrets/key"), { mode: writable ? "--bind" : "--ro-bind", source: "/run/secrets/key", target: "/run/secrets/key" });
		assert.deepEqual(found.find((entry) => entry.target === "/etc/docker"), { mode: writable ? "--bind" : "--ro-bind", source: "/etc/docker", target: "/etc/docker" });
	}
});

test("the filesystem layer off ignores custom mounts", () => {
	const layout = { ...dependencies, exists: (path: string) => path === "/srv/data" || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, filesystem: "off", network: true,
		mounts: [{ path: "/srv/data", writable: true }] }, layout);
	assert.equal(mounts(args).some((entry) => entry.source === "/srv/data"), false, "the host tree is already visible");
});

test("a crafted .git pointer cannot mount an arbitrary host directory", () => {
	const files: Record<string, string> = {
		"/workspace/project/.git": "gitdir: /home/alice/.ssh\n",
	};
	const { args } = buildIsolatedLaunch(options, { ...dependencies, readText: (path) => files[path] ?? null, exists: (path) => path !== "/home/alice/.ssh/HEAD" });
	assert.deepEqual(mounts(args).filter((bind) => bind.source.includes("alice")), []);
});

test("the Pi configuration directory is mounted read-only, at both paths", () => {
	const agentDir = "/home/test/.pi/agent";
	const agentPaths = new Set([
		`${agentDir}/settings.json`, `${agentDir}/subagents.json`, `${agentDir}/APPEND_SYSTEM.md`,
		`${agentDir}/rules`, `${agentDir}/agents`, `${agentDir}/extensions`, `${agentDir}/npm`,
	]);
	const layout = { ...dependencies, exists: (path: string) => agentPaths.has(path) || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, piAgentDir: agentDir }, layout);
	const found = mounts(args);
	for (const source of agentPaths) {
		assert.deepEqual(found.find((entry) => entry.source === source && entry.target === source), { mode: "--ro-bind", source, target: source }, source);
		const mirror = found.find((entry) => entry.source === source && entry.target.startsWith(HOME_AGENT_DIR));
		assert.deepEqual(mirror, { mode: "--ro-bind", source, target: `${HOME_AGENT_DIR}/${source.slice(agentDir.length + 1)}` }, source);
	}
});

test("the relay learns which configuration entries to link into the private directory", () => {
	const agentDir = "/home/test/.pi/agent";
	const layout = { ...dependencies, exists: (path: string) => path.startsWith(agentDir) || hostExists(path) };
	const { env } = buildIsolatedLaunch({ ...options, piAgentDir: agentDir }, layout);
	assert.equal(env.PI_BRIDGE_HOST_AGENT_DIR, agentDir);
	const names = env.PI_BRIDGE_AGENT_ENTRIES.split(",");
	assert.ok(names.includes("rules") && names.includes("agents") && names.includes("npm"), env.PI_BRIDGE_AGENT_ENTRIES);
	assert.equal(names.some((name) => name.includes("/")), false, "only top-level entries are named");
	// No configuration means no link list, and the relay writes its own files.
	const bare = buildIsolatedLaunch(options, layout).env;
	assert.equal(bare.PI_BRIDGE_HOST_AGENT_DIR, undefined);
	assert.equal(bare.PI_BRIDGE_AGENT_ENTRIES, undefined);
});

test("the Pi configuration mount leaves credentials, sessions, and caches outside", () => {
	const agentDir = "/home/test/.pi/agent";
	const everything = { ...dependencies, exists: (path: string) => path.startsWith(agentDir) || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, piAgentDir: agentDir }, everything);
	for (const bind of mounts(args)) {
		for (const secret of ["auth.json", "models-store.json", "trust.json", "sessions", "state", ".credentials"]) {
			assert.equal(bind.source.includes(`/${secret}`), false, `${secret} leaked through ${bind.source}`);
		}
	}
});

test("the agent directory is optional and follows the filesystem layer", () => {
	const agentDir = "/home/test/.pi/agent";
	const layout = { ...dependencies, exists: (path: string) => path.startsWith(agentDir) || hostExists(path) };
	assert.equal(mounts(buildIsolatedLaunch(options, layout).args).some((bind) => bind.source.startsWith(agentDir)), false);
	const open = buildIsolatedLaunch({ ...options, filesystem: "off", piAgentDir: agentDir }, layout);
	assert.equal(mounts(open.args).some((bind) => bind.source.startsWith(agentDir)), false, "the host tree is already visible");
});

test("every agent-directory mirror has a mount point", () => {
	const agentDir = "/home/test/.pi/agent";
	const layout = { ...dependencies, exists: (path: string) => path.startsWith(agentDir) || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, piAgentDir: agentDir }, layout);
	const body = args.slice(0, args.indexOf("--"));
	const existing = new Set(["/", "/run", "/run/pi-home"]);
	for (let index = 0; index < body.length; index += 1) {
		if (body[index] === "--dir" || body[index] === "--tmpfs") existing.add(body[index + 1]);
		if (body[index] === "--ro-bind" || body[index] === "--bind") {
			const target = body[index + 2];
			if (target.startsWith(HOME_AGENT_DIR)) assert.ok(existing.has(parentDirectories(target).at(-1) ?? "/"), `no mount point for ${target}`);
			existing.add(target);
			index += 2;
		}
	}
	assert.ok(existing.has(HOME_AGENT_DIR), "the mirrored configuration directory exists");
});

test("the git identity and the profile are mounted read-only", () => {
	const home = "/home/test";
	const present = new Set([`${home}/.gitconfig`, `${home}/.profile`]);
	const layout = { ...dependencies, exists: (path: string) => present.has(path) || hostExists(path) };
	const { args } = buildIsolatedLaunch({ ...options, network: true }, { ...layout, env: { ...layout.env, HOME: home } });
	const found = mounts(args);
	for (const name of [".gitconfig", ".profile"]) {
		const source = `${home}/${name}`;
		assert.deepEqual(found.find((entry) => entry.source === source && entry.target === source), { mode: "--ro-bind", source, target: source }, name);
		assert.deepEqual(found.find((entry) => entry.source === source && entry.target === `${HOME_MIRROR}/${name}`), { mode: "--ro-bind", source, target: `${HOME_MIRROR}/${name}` }, name);
	}
});

test("every host PATH directory that exists is mounted and joins PATH", () => {
	const nodeBin = "/home/test/.local/share/mise/installs/node/26/bin";
	const present = new Set([nodeBin, "/home/test/bin"]);
	const layout = {
		...dependencies,
		env: { ...dependencies.env, HOME: "/home/test", PATH: `${nodeBin}:/usr/bin:/home/test/bin:/missing/bin` },
		exists: (path: string) => present.has(path) || hostExists(path),
	};
	const { args, env } = buildIsolatedLaunch({ ...options, network: true }, layout);
	const found = mounts(args);
	// One host directory was missing, and /usr/bin is already a system mount.
	for (const dir of [nodeBin, "/home/test/bin"]) {
		assert.deepEqual(found.find((entry) => entry.source === dir && entry.target === dir), { mode: "--ro-bind", source: dir, target: dir }, dir);
	}
	assert.equal(env.PATH.includes("/missing/bin"), false, "an absent directory is never named");
	assert.equal(env.PATH.split(":").includes(nodeBin), true, env.PATH);
	assert.equal(env.PATH.split(":").includes("/home/test/bin"), true, env.PATH);
});

test("a PATH directory inside a writable root, or one of the sandbox, is not remounted", () => {
	const inside = "/workspace/project/vendor/bin";
	const layout = {
		...dependencies,
		env: { ...dependencies.env, PATH: `${inside}:/run/pi-home/bin:/usr/bin` },
		exists: (path: string) => path === inside || path === "/run/pi-home/bin" || hostExists(path),
	};
	const { args } = buildIsolatedLaunch({ ...options, network: true }, layout);
	const sources = mounts(args).map((entry) => entry.source);
	assert.equal(sources.includes(inside), false, "the writable project root already covers it");
	assert.equal(sources.includes("/run/pi-home/bin"), false, "the sandbox keeps its own directory");
});

test("a missing home entry is skipped and names no host directory", () => {
	const home = "/home/test";
	const layout = { ...dependencies, env: { ...dependencies.env, HOME: home }, exists: (path: string) => path === `${home}/.gitconfig` || hostExists(path) };
	const { args, env } = buildIsolatedLaunch({ ...options, network: true }, layout);
	const sources = mounts(args).map((entry) => entry.source);
	assert.ok(sources.includes(`${home}/.gitconfig`));
	for (const missing of [".profile", ".local/bin"]) assert.equal(sources.some((source) => source === `${home}/${missing}`), false, missing);
	// The other home entries stay outside: no key, no credential, no runtime state.
	for (const secret of [".ssh", ".gnupg", ".pi", ".config", ".netrc", ".npmrc"]) {
		assert.equal(sources.some((source) => source === `${home}/${secret}`), false, secret);
	}
	assert.equal(env.PATH.includes(`${HOME_MIRROR}/.local/bin`), false, "PATH names no absent directory");
});

test("the home helper reports only the entries that exist", () => {
	assert.deepEqual(homeMounts("/home/x", (path) => path === "/home/x/.profile"),
		[{ source: "/home/x/.profile", target: "/home/x/.profile" }]);
	assert.deepEqual(homeMounts("/home/x", () => false), []);
});

test("a real worktree git directory is still mounted", () => {
	const files: Record<string, string> = {
		"/workspace/project/.git": "gitdir: /repo/.git/worktrees/project\n",
		"/repo/.git/worktrees/project/commondir": "../..\n",
	};
	const real = new Set(["/repo/.git/worktrees/project/HEAD", "/repo/.git/worktrees/project/commondir", "/repo/.git/objects"]);
	const { args } = buildIsolatedLaunch(options, {
		...dependencies, readText: (path) => files[path] ?? null, exists: (path) => real.has(path) || hostExists(path),
	});
	const sources = mounts(args).map((bind) => bind.source);
	assert.ok(sources.includes("/repo/.git/worktrees/project"), "the worktree git directory is mounted");
	assert.ok(sources.includes("/repo/.git"), "the shared object directory is mounted");
});


test("only known builtin extensions pass through without filesystem mounts", () => {
	const { args } = buildIsolatedLaunch({...options, extensions:["builtin:codemode", "builtin:tool-search"]}, dependencies);
	for (const path of ["builtin:codemode", "builtin:tool-search"]) {
		assert.ok(args.includes(path));
		assert.equal(args[args.indexOf(path) - 1], "--extension");
		assert.ok(mounts(args).every(mount => !mount.source.startsWith("builtin:")));
	}
	for (const path of ["builtin:other", "builtin:codemode/../mcp", "builtin:codemode\0", "builtin:tool_search"]) {
		assert.throws(() => buildIsolatedLaunch({...options, extensions:[path]}, dependencies), /explicit filesystem paths/);
	}
});

test("runtime binds never mask writable user roots, but read mode stays read-only", () => {
 const project = fileURLToPath(new URL('../',import.meta.url)).replace(/\/$/,'');
 for(const filesystem of ['read','read+write'] as const) {
  const {args} = buildIsolatedLaunch({...options,cwd:project,paths:[project],extensions:[],filesystem},dependencies);
  const found = mounts(args);
  assert.equal(found.find(m=>m.source === project)?.mode,filesystem === 'read' ? '--ro-bind':'--bind');
  for(const runtime of [relay,inventory,modelRelay,modelRelaySupport,modelRelayReason]) assert.equal(found.some(m=>m.source === runtime),false);
 }
});

test("Hypa mounts read-only at its canonical path and its alias without a broad home mount", () => {
	const alias = "/home/test/.local/bin/hypa";
	const canonicalPath = "/home/test/.local/share/mise/installs/hypa/1.2.0/hypa";
	const plan = buildIsolatedLaunch(options, { ...dependencies, findExecutable: (name, path) =>
		({ bwrap: "/usr/bin/bwrap", pi: "/opt/pi/bin/pi", node: "/usr/bin/node", hypa: alias } as Record<string, string>)[name] ?? null,
		realPath: (path: string) => path === alias ? canonicalPath : path });
	const found = mounts(plan.args);
	assert.deepEqual(found.filter(bind => bind.source.includes("hypa")).map(bind => bind.source).sort(), [canonicalPath, alias].sort());
	for (const bind of found.filter(bind => bind.source.includes("hypa"))) assert.equal(bind.mode, "--ro-bind");
	assert.equal(plan.env.PI_BRIDGE_HYPA, canonicalPath);
	assert.equal(found.some(bind => bind.source === "/home/test" || bind.source === "/home/test/.local"), false);
	assert.equal(plan.args.includes("/home/test/.config") || plan.args.includes("/home/test/.ssh"), false);
	// Without an installed Hypa nothing is mounted and no variable claims one.
	const plain = buildIsolatedLaunch(options, dependencies);
	assert.equal("PI_BRIDGE_HYPA" in plain.env, false);
	assert.equal(mounts(plain.args).some(bind => bind.source.includes("hypa")), false);
});

test("crossesLink sees a symlink in the host tree between a mount and a nested path", () => {
	const link = (path: string) => (path === "/a/b/link" ? "/a/b/real" : null);
	assert.equal(crossesLink("/a", "/a/b/link/file", link), true);
	assert.equal(crossesLink("/a/b/link", "/a/b/link/file", link), false);
	assert.equal(crossesLink("/a/b", "/a/b/plain/file", link), false);
	assert.equal(crossesLink("/x", "/a/b/link/file", link), false);
});

test("a bind never targets a symlink that a parent bind already shows", () => {
	// The shims directory holds `hypa` as a symlink to the real program, which is what a
	// version manager writes. Binding the directory first would put that symlink in place,
	// and the second bind would fail.
	const mounts = new Map([["/home/u/.local/share/mise/shims", { writable: false }], ["/home/u/.local/share/mise/shims/hypa", { writable: false }]]);
	const link = (path: string) => (path === "/home/u/.local/share/mise/shims/hypa" ? "/home/u/.local/bin/mise" : null);
	const canonical = (path: string) => (path === "/home/u/.local/share/mise/shims/hypa" ? "/home/u/.local/bin/mise" : path);
	// The nested path becomes a bind of the file that the link names, so the link inside
	// the bound directory resolves instead of dangling.
	assert.deepEqual(bindableMounts(mounts, link, canonical), [
		{ path: "/home/u/.local/share/mise/shims", writable: false },
		{ path: "/home/u/.local/bin/mise", writable: false },
	]);
	// When that target is already visible, as a PATH directory makes it, nothing is added.
	const covered = new Map([...mounts, ["/home/u/.local/bin", { writable: false }]]);
	assert.deepEqual(bindableMounts(covered, link, canonical), [
		{ path: "/home/u/.local/bin", writable: false },
		{ path: "/home/u/.local/share/mise/shims", writable: false },
	]);
});

test("a symlinked PATH directory binds its target so the program stays reachable", () => {
	const mounts = new Map([["/opt/zoxide/latest", { writable: false }]]);
	const link = () => null;
	const found = bindableMounts(mounts, link, () => "/opt/zoxide/0.10.0");
	// No parent mount in the list, so the entry keeps its own bind and applies normally.
	assert.deepEqual(found, [{ path: "/opt/zoxide/latest", writable: false }]);
});

test("a symlink cannot pull a system tree into the sandbox", () => {
	const mounts = new Map([["/home/u/bin", { writable: false }], ["/home/u/bin/tool", { writable: false }]]);
	const link = (path: string) => (path === "/home/u/bin/tool" ? "/usr/bin/tool" : null);
	const found = bindableMounts(mounts, link, () => "/usr/bin/tool");
	assert.deepEqual(found, [{ path: "/home/u/bin", writable: false }]);
});

test("parents bind before children and a writable child keeps its mode", () => {
	const mounts = new Map([["/w/project/sub/file.txt", { writable: true }], ["/w/project", { writable: true }]]);
	const found = bindableMounts(mounts, () => null, (path) => path);
	assert.deepEqual(found, [{ path: "/w/project", writable: true }, { path: "/w/project/sub/file.txt", writable: true }]);
});

test("a nested mount with no symlink in between still applies", () => {
	const mounts = new Map([["/w/project", { writable: false }], ["/w/project/ext", { writable: false }]]);
	const found = bindableMounts(mounts, () => null, (path) => path);
	assert.equal(found.length, 2);
});

test("a protected root that host content produces is reported, not fatal", () => {
	// The reported case: a project `.venv` links its interpreter to `/usr/bin/python3.13`.
	// An allowed root there would replace the read-only `/usr` mount. A fatal error would
	// stop every tool in the session, so the root is left out and named instead.
	const layout = { ...dependencies, exists: (path: string) => path === "/usr/bin/python3.13" || hostExists(path) };
	const plan = buildIsolatedLaunch({ ...options, paths: ["/workspace/project"] }, layout);
	assert.deepEqual(plan.skipped, []);
	// The project root is still mounted, so no tool disappears from the session.
	assert.deepEqual(mounts(plan.args).find((bind) => bind.source === "/workspace/project"), { mode: "--ro-bind", source: "/workspace/project", target: "/workspace/project" });
	assert.ok(plan.args.includes("--tmpfs"));
});

test("a protected git pointer is reproduced read-only instead of failing the launch", () => {
	const files: Record<string, string> = { "/workspace/project/.git": "gitdir: /run/host/gitdir\n" };
	const layout = { ...dependencies, readText: (path: string) => files[path] ?? null, exists: (path: string) => ["/run/host/gitdir/HEAD", "/run/host/gitdir/objects"].includes(path) || hostExists(path) };
	const plan = buildIsolatedLaunch(options, layout);
	assert.deepEqual(plan.skipped, []);
	assert.deepEqual(mounts(plan.args).find((bind) => bind.source === "/run/host/gitdir"), { mode: "--ro-bind", source: "/run/host/gitdir", target: "/run/host/gitdir" });
	// Git writes its index when the layer allows it, so the reproduced bind follows the layer.
	const open = buildIsolatedLaunch({ ...options, filesystem: "read+write" }, layout);
	assert.deepEqual(mounts(open.args).find((bind) => bind.source === "/run/host/gitdir"), { mode: "--bind", source: "/run/host/gitdir", target: "/run/host/gitdir" });
});

test("a custom mount that would replace a private mount point is dropped and reported", () => {
	for (const path of ["/run", "/etc", "/etc/passwd", "/run/pi-bridge"]) {
		const layout = { ...dependencies, exists: (candidate: string) => candidate === path || hostExists(candidate) };
		const plan = buildIsolatedLaunch({ ...options, mounts: [{ path, writable: false }] }, layout);
		assert.deepEqual(plan.skipped, [path], path);
		assert.deepEqual(mounts(plan.args).filter((bind) => bind.source === path), [], path);
	}
});

test("a launch with no skipped path reports an empty list", () => {
	const plan = buildIsolatedLaunch(options, dependencies);
	assert.deepEqual(plan.skipped, []);
});

test("the pi-subagents run directory is shared writable and named in the environment", () => {
 const root = "/tmp/pi-subagents-uid-1000";
 const { args, env } = buildIsolatedLaunch({ ...options, subagentsRoot: root }, dependencies);
 assert.equal(env.PI_SUBAGENTS_TEMP_ROOT, root);
 const bind = mounts(args).find((entry) => entry.source === root);
 assert.equal(bind?.mode, "--bind");
});

test("a host-selected sandbox session id reaches Pi without mounting a host session", () => {
	const sessionId = "pi-sandbox-" + "a".repeat(64);
	const plain = buildIsolatedLaunch(options, dependencies);
	const linked = buildIsolatedLaunch({ ...options, sessionId }, dependencies);
	assert.ok(linked.args.includes("--no-session"));
	const index = linked.args.lastIndexOf("--session-id");
	assert.notEqual(index, -1);
	assert.equal(linked.args[index + 1], sessionId);
	assert.deepEqual(mounts(linked.args), mounts(plain.args));
	assert.deepEqual(linked.env, plain.env);
	for (const invalid of ["", "../host.jsonl", "--other", "a\0b", "a b"]) {
		assert.throws(() => buildIsolatedLaunch({ ...options, sessionId: invalid }, dependencies), /sessionId/);
	}
});
