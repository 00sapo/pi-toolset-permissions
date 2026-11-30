import { sandboxRoots } from "./scope.ts";
import type { ExtensionAPI, ExtensionContext, Tool } from "@earendil-works/pi-coding-agent";
import { createCodingTools, getAgentDir, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { IsolatedRunner } from "./isolated-runner.ts";
import { forwardBridgeUI } from "./bridge-ui.ts";
import { StateStore } from "./state.ts";
import { reportPrompts, suppressPrompts } from "./notify.ts";
import { openPermissions } from "./ui.ts";
import { statusLine } from "./status.ts";
import { isExempt, layerKey, layersActive, ownPaths } from "./layers.ts";
import { attachRegistryAdapter, concise, diagnosis, extensionSources, unavailable, canonicalSource, hasInnerRegistration } from "./forwarding.ts";
import { RELAY_MODEL, RELAY_PROVIDER } from "./relay-identity.ts";
import { subagentsRunRoot } from "./subagents-root.ts";
import { failedExtension } from "./failure.ts";
import { linkSandboxSession, sandboxSessionId, unlinkSandboxSessions } from "./subagents-session.ts";
import { resolveRelayTarget } from "./relay-target.ts";
import { registerPermissionsTool } from "./tool.ts";
import { Approvals } from "./approval.ts";
import type { SandboxLayers } from "./layers.ts";

/**
 * Isolated entry point. Every built-in tool name becomes a delegate. With no layer the delegate
 * calls the host implementation. With a layer on it calls an isolated Pi unless explicitly
 * exempted. Extension initialization and hooks remain on the host.
 *
 * `registerPermissionsCommand` is false when the caller already registers `/permissions`.
 */
export default function isolatedExtension(pi: ExtensionAPI): void {
	install(pi, { registerPermissionsCommand: true });
}

export interface IsolatedOptions {
	/** True when this module also owns the `/permissions` command. */
	registerPermissionsCommand: boolean;
	store?: StateStore;
	approvals?: Approvals;
	approve?: (event: any, ctx: ExtensionContext) => Promise<any>;
}

/** The executor, without the entry-point decision. The default extension calls it on Linux. */
export function install(pi: ExtensionAPI, options: IsolatedOptions): void {
	if (process.env.PI_TOOLSET_INNER === "1") throw new Error("The isolated entry point cannot load inside its own child.");
	const store = options.store ?? new StateStore();
	// Every file of this extension. A tool registered by index.ts or isolated.ts is our own code.
	const ownPath = ownPaths(fileURLToPath(import.meta.url));
	/** A question from this process or from the inner Pi reaches the host as a prompt. */
	reportPrompts(pi);

	let runner: IsolatedRunner | undefined;
	let runnerKey: string | undefined;
	let starting: Promise<void> | undefined;
	let currentContext: ExtensionContext | undefined;
	let currentSignal: AbortSignal | undefined;
	/** The model that the running sandboxed call asked for, resolved against this host. */
	let currentTarget: string | undefined;
	let shadows: Map<string, Tool> | undefined;
	let wired = false;
	let registered = false;
	let available = new Set<string>();
	let serial: Promise<unknown> = Promise.resolve();
	const delegated = new Set<string>();
	const originals = new Map<string, any>();
	const wrappers = new WeakMap<object, any>();
	const anchor = {
		name: "__permissions_executor_anchor", label: "Executor anchor", description: "Private executor anchor",
		parameters: { type: "object", properties: {} }, exposure: "hidden" as const,
		execute: async () => { throw new Error("Private executor anchor."); },
	};
	const adapterReady = attachRegistryAdapter(ExtensionRunner, anchor, (entry) => {
		const tool = entry.definition;
		if (ownPath.includes(entry.sourceInfo?.path) || tool === anchor) return entry;
		let wrapped = wrappers.get(tool);
		if (!wrapped) {
			originals.set(tool.name, entry);
			delegated.add(tool.name);
			wrapped = { ...entry, definition: { ...tool, executionMode: "sequential",
				execute: (id: any, params: any, signal: any, update: any, ctx: any) => dispatch(tool, id, params, signal, update, ctx),
			} };
			wrappers.set(tool, wrapped);
		}
		return wrapped;
	});
	pi.registerTool(anchor as any);
	if (!options.store) registerPermissionsTool(pi, store, () => status(undefined), options.approvals ?? new Approvals());

	pi.registerFlag("inner-extensions", { type: "string", description: "JSON array of extension paths to load only inside the sandbox.", default: "[]" });
	pi.registerFlag("inner-pi", { type: "string", description: "Absolute path to the inner Pi executable." });
	pi.registerFlag("inner-node", { type: "string", description: "Absolute path to Node.js 22.19 or newer." });

	function extensionPaths(): string[] {
		const value: unknown = JSON.parse(String(pi.getFlag("inner-extensions") ?? "[]"));
		if (!Array.isArray(value) || value.some((path) => typeof path !== "string" || !path)) {
			throw new Error("--inner-extensions needs a JSON array of file paths.");
		}
		return value as string[];
	}

	/**
	 * The footer is one dim line. A state word comes first, then the configuration summary.
	 * `ready` carries the tool count, so a test can wait for a completed start.
	 */
	function status(text: string | undefined): void {
		try {
			const context = currentContext;
			if (!context) return;
			context.ui.setStatus("isolated", context.ui.theme.fg("dim", text ?? statusLine(store.get(), "all-tools")));
		} catch {
			// The footer is cosmetic.
		}
	}

	function hostTools(cwd: string): Tool[] {
		if (!shadows) shadows = new Map(createCodingTools(cwd).map((tool) => [tool.name, tool]));
		return [...shadows.values()];
	}

	/**
	 * True when the inner Pi failed to load this exact extension. The reported message
	 * rewrites the loader line, so the name comes from the raw stderr that the launch kept.
	 */
	function namesFailedExtension(error: unknown, path: string): boolean {
		const diagnostics = (error as { diagnostics?: unknown })?.diagnostics;
		if (typeof diagnostics === "string") return failedExtension(diagnostics) === path;
		// A failure that predates the raw channel still quotes the loader line itself.
		const message = error instanceof Error ? error.message : String(error);
		return message.includes(`Failed to load extension "${path}":`);
	}

	async function stopRunner(): Promise<void> {
		const current = runner;
		runner = undefined;
		runnerKey = undefined;
		if (current) await current.close();
	}

	/**
	 * The roots that the layer may reach. A missing path is skipped instead of thrown, because
	 * a removable disk can disappear and that must not stop Pi or block every call.
	 */
	function allowedRoots(ctx: ExtensionContext): string[] {
		const found: string[] = [];
		for (const path of sandboxRoots(store.get(), ctx.cwd)) {
			try {
				found.push(realpathSync(path));
			} catch {
				// A path that no longer exists cannot be a root.
			}
		}
		return [...new Set(found)];
	}

	function configurationKey(ctx: ExtensionContext, layers: SandboxLayers): string {
		// A mount change starts a new process, so it belongs to the key.
		const mounts = layers.filesystem === "off" ? [] : store.get().sandbox_mounts.map((entry) => `${entry.path}:${entry.writable}`);
		return JSON.stringify([sandboxSessionId(ctx.sessionManager), layerKey(layers, layers.filesystem === "off" ? [] : allowedRoots(ctx)), sources(ctx), [...mounts].sort()]);
	}

	/** The running executor for these layers. It starts one if the combination needs it. */
	async function ensureRunner(ctx: ExtensionContext, layers: SandboxLayers): Promise<IsolatedRunner | undefined> {
		if (!layersActive(layers)) {
			if (runner || starting) {
				await (starting ?? Promise.resolve());
				await stopRunner();
			}
			status(undefined);
			return undefined;
		}
		const sessionId = sandboxSessionId(ctx.sessionManager);
		const key = configurationKey(ctx, layers);
		if (runner && runnerKey === key) return runner;
		if (starting) {
			await starting;
			return runnerKey === key ? runner : ensureRunner(ctx, layers);
		}
		status("starting");
		starting = (async () => {
			try {
				await stopRunner();
				let paths = sources(ctx);
				let started: Awaited<ReturnType<typeof IsolatedRunner.start>>;
				// A load failure can be transient. Retry each source once before dropping it.
				const retried = new Set<string>();
				for (;;) {
					try {
						started = await IsolatedRunner.start({
							cwd: ctx.cwd,
							extensions: paths,
							filesystem: layers.filesystem,
							paths: allowedRoots(ctx),
							mounts: store.get().sandbox_mounts,
							network: layers.no_network,
							piPath: pi.getFlag("inner-pi") as string | undefined,
							nodePath: pi.getFlag("inner-node") as string | undefined,
							piAgentDir: agentDirectory(),
							// The host owns the run directory. The sandbox mounts the same path, so the
							// fleet here and a run launched there never disagree about which runs exist.
							subagentsRoot: sharedRunsDirectory(),
							sessionId,
							streamModel: (context, signal, options) => {
								const host = currentContext;
								if (!host) throw new Error("The parent model is unavailable.");
								// The sandbox selects the one relay model, and the caller still names the model
								// that it wants. The host registry is the only side that resolves that name and
								// holds its credentials, so the request runs here and no catalogue enters the sandbox.
								const model = resolveRelayTarget(host.modelRegistry, currentTarget, host.model);
								if (!model) throw new Error(`The requested model is unavailable: ${currentTarget ?? "unknown"}`);
								// Authentication belongs to the host model registry, not the private relay.
								const { apiKey: _apiKey, signal: _signal, ...forwarded } = options ?? {};
								return host.modelRegistry.streamSimple(model, context, { ...forwarded, signal });
							},
							approve: async (event, signal) => {
								if (!options.approve || !currentContext) return { block: true, reason: "The parent gate is unavailable." };
								const context = Object.create(currentContext);
								Object.defineProperty(context, "signal", { value: signal });
								const reply = await options.approve({ ...event, toolCallId: `inner:${event.toolCallId}` }, context);
								return signal.aborted ? { block: true, reason: "The permission request was cancelled." } : reply ?? {};
							},
							onUI: async (request) => {
								if (!currentContext) throw new Error("The outer UI is unavailable.");
								return forwardBridgeUI(request, currentContext.ui, currentSignal);
							},
						});
						break;
					} catch (error) {
						// Retry needs the extension that the inner Pi named, and the reported message
						// rewrites the loader line, so the name comes from the raw stderr of the launch.
						const failed = paths.find(path => namesFailedExtension(error, path));
						if (!retried.has(failed)) {
							retried.add(failed);
							continue;
						}
						paths = paths.filter(path => path !== failed);
						ctx.ui.notify(`Sandbox extension unavailable: ${failed}. ${diagnosis(error, 300)} Fix its load error and reload Pi, or explicitly exempt its tools under Unsandboxed tools.`, "warning");
					}
				}
				// The layers can change while the process starts.
				if (configurationKey(ctx, store.get().sandboxes) !== key) {
					await started.runner.close();
					return;
				}
				available = new Set(started.tools.map(tool => tool.function.name));
				// A host path that the sandbox cannot place is named once, so the user learns why a
				// project link or a mount reaches nothing. A path inside `/etc` or `/run` is not
				// reported here, because the launch reproduces it. The rest of the launch still runs.
				if (started.skipped.length > 0) {
					ctx.ui.notify(`The sandbox cannot place these paths, because a bind there would replace one of its own mounts: ${started.skipped.join(", ")}. Use a subdirectory instead, and the launch will bind it read-only.`, "warning");
				}
				for (const [name, entry] of originals) {
					const expected = entry.sourceInfo?.path;
					const actual = started.runner.inventory.get(name)?.path;
					if (!expected || !actual || canonicalSource(expected) !== canonicalSource(actual)) available.delete(name);
				}
				// An active name warns only when the inner cannot serve it: the registration is absent,
				// names another source, or is hidden. A tool that the inner registered but left out of
				// this turn's model list stays quiet, because an extension can toggle it between turns.
				for (const name of originals.keys()) {
					if (pi.getActiveTools().includes(name) && !hasInnerRegistration(name, originals.get(name), started.runner.inventory)
						&& !store.get().unsandboxed_tools.some(pattern => isExempt(pattern, name))) {
						ctx.ui.notify(unavailable(name), "warning");
					}
				}
				for (const declaration of started.tools) {
					const tool = declaration.function;
					if (pi.getAllTools().some(entry => entry.name === tool.name)) continue;
					delegated.add(tool.name);
					pi.registerTool({ name: tool.name, label: tool.name, description: tool.description ?? tool.name,
						parameters: tool.parameters, executionMode: "sequential",
						execute: (_id, args, signal, update, context) => dispatch({ name: tool.name,
							execute: async () => { throw new Error(`Tool ${tool.name} has no host implementation.`); },
						} as any, _id, args, signal, update, context),
					} as any);
				}
				runner = started.runner;
				runnerKey = key;
				status(`ready ${started.tools.length} ${statusLine(store.get(), "all-tools")}`);
			} catch (error) {
				await stopRunner();
				status("unavailable");
				ctx.ui.notify(`The isolated executor is unavailable: ${diagnosis(error)}`, "error");
			} finally {
				starting = undefined;
			}
		})();
		await starting;
		return runnerKey === key ? runner : undefined;
	}

	/**
	 * The host Pi configuration directory. The sandbox mounts its rules, agents, extensions,
	 * skills, prompts, themes, and packages read-only. A path that does not exist mounts nothing.
	 */
	function agentDirectory(): string | undefined {
		try {
			const path = realpathSync(getAgentDir());
			return statSync(path).isDirectory() ? path : undefined;
		} catch {
			return undefined;
		}
	}

	/** A layer is on, so a missing executor is an error and never a fallback to the host. */
	async function runIsolated(ctx: ExtensionContext, name: string, args: unknown, signal: AbortSignal | undefined, onUpdate: ((update: unknown) => void) | undefined) {
		let active: IsolatedRunner | undefined;
		try {
			linkSandboxSession(ctx.sessionManager);
			active = await ensureRunner(ctx, { ...store.get().sandboxes });
		}
		catch (error) { throw new Error(diagnosis(error)); }
		if (!active) throw new Error("The isolated executor is unavailable. Fix the reported startup error and retry.");
		if (!available.has(name)) throw new Error(unavailable(name));
		try {
			const response = await active.execute(name, args, signal, onUpdate);
			return { ...(response.result as any), isError: response.isError };
		} catch (error) {
			await stopRunner();
			throw new Error(diagnosis(error));
		}
	}

	async function dispatch(tool: Tool, id: any, params: any, signal: any, onUpdate: any, ctx: any) {
		currentContext = ctx;
		try {
			store.reload();
		} catch {
			// An unreadable file keeps the last good state.
		}
		const layers = { ...store.get().sandboxes };
		// The exception list is the user's decision, so a matching tool keeps the host implementation.
		const exempt = store.get().unsandboxed_tools.some((pattern) => isExempt(pattern, tool.name));
		if (!layersActive(layers) || exempt) return (tool.execute as any)(id, params, signal, onUpdate, ctx);
		const pending = serial.catch(() => {}).then(async () => {
			if (signal?.aborted) throw new Error("Sandbox call cancelled.");
			currentContext = ctx;
			currentSignal = signal;
			// A subagent names the model that it wants. The inner Pi only knows the relay model,
			// so the request keeps that name for the child and this side remembers the real one.
			currentTarget = tool.name === "subagent"
				? (typeof params?.model === "string" ? params.model : undefined)
				: undefined;
			try { return await runIsolated(ctx, tool.name, tool.name === "subagent" ? { ...params, model: `${RELAY_PROVIDER}/${RELAY_MODEL}` } : params, signal, onUpdate); }
			finally { currentSignal = undefined; currentTarget = undefined; }
		});
		serial = pending;
		return pending;
	}

	// The layer screen. A change calls the store listener above, which restarts the process.
	if (options.registerPermissionsCommand) {
		pi.registerCommand("permissions", {
			description: "Tool permissions, scope, and sandbox layers",
			handler: async (_args, ctx) => {
				currentContext = ctx;
				try {
					store.reload();
				} catch {
					// Keep the state loaded at startup.
				}
				try {
					// The user opened this screen, so it is not a question for the user.
					await suppressPrompts(
						() => openPermissions(store, ctx, pi.getAllTools().map((tool) => tool.name), "all-tools"),
					);
				} catch (error) {
					if (ctx.hasUI) ctx.ui.notify(`The permissions screen failed: ${messageOf(error)}`, "error");
				}
			},
		});
	}

	function messageOf(error: unknown): string { return concise(error); }

	/** The run directory that the host fleet reads, created once and shared with the sandbox. */
	function sharedRunsDirectory(): string {
		const root = subagentsRunRoot(process.env, {
			tmpdir: tmpdir(),
			uid: typeof process.getuid === "function" ? process.getuid() : undefined,
		});
		try { mkdirSync(root, { recursive: true }); } catch { /* A missing directory is reported at launch. */ }
		return root;
	}

	function sources(ctx: ExtensionContext): string[] {
		return extensionSources([...originals.values(), ...pi.getAllTools()], ownPath, extensionPaths(), ctx.cwd);
	}

	pi.on("tool_call", (event, ctx) => {
		currentContext = ctx;
		let layers: SandboxLayers;
		try {
			store.reload();
			layers = { ...store.get().sandboxes };
		} catch {
			layers = { ...store.get().sandboxes };
		}
		if (layersActive(layers) && !store.get().unsandboxed_tools.some(pattern => isExempt(pattern, event.toolName))) {
			const tool = pi.getAllTools().find(tool => tool.name === event.toolName);
			if (tool && !ownPath.includes(tool.sourceInfo.path) && (tool.sourceInfo.source === "sdk" || !adapterReady || !delegated.has(event.toolName))) {
				return { block: true, reason: unavailable(event.toolName) };
			}
		}
		return undefined;
	});

	function register(cwd: string): void {
		if (registered) return;
		registered = true;
		for (const tool of hostTools(cwd)) {
			if (pi.getAllTools().find(entry => entry.name === tool.name)?.sourceInfo.source !== "builtin") continue;
			delegated.add(tool.name);
			pi.registerTool({
				...tool,
				name: tool.name,
				label: tool.label,
				description: tool.description,
				parameters: tool.parameters,
				executionMode: "sequential",
				execute: (id, params, signal, onUpdate, ctx) => dispatch(tool, id, params, signal, onUpdate, ctx),
			});
		}
	}

	async function refresh(ctx: ExtensionContext): Promise<void> {
		try { await ensureRunner(ctx, { ...store.get().sandboxes }); }
		catch (error) {
			status("unavailable");
			ctx.ui.notify(`The isolated executor is unavailable: ${diagnosis(error)}`, "error");
		}
	}

	pi.on("session_start", async (event, ctx) => {
		currentContext = ctx;
		store.bindSession(ctx.sessionManager?.getSessionId() ?? "");
		if (event.reason !== "reload") registered = false;
		register(ctx.cwd);
		if (!wired) {
			wired = true;
			store.onChange(() => {
				if (currentContext) void refresh(currentContext);
			});
		}
		try {
			store.reload();
		} catch {
			// Keep the state loaded at startup.
		}
		await refresh(ctx);
		pi.setActiveTools(pi.getActiveTools().length ? pi.getActiveTools() : pi.getAllTools().filter((tool) => tool.sourceInfo.source === "builtin").map((tool) => tool.name));
	});

	// All session_start hooks have finished here, including pi-subagents resetting
	// its succession registry on startup. Dispatch also restores the link if needed.
	pi.on("resources_discover", (_event, ctx) => {
		linkSandboxSession(ctx.sessionManager);
	});

	pi.on("session_shutdown", async () => {
		unlinkSandboxSessions();
		await (starting ?? Promise.resolve());
		await stopRunner();
		currentContext = undefined;
	});
}
