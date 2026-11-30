/**
 * The cause of an inner Pi failure, in words that the caller can act on.
 *
 * The inner Pi writes its own diagnostics to stderr, mixed with harmless noise that
 * extensions print on every load. The executor used to forward the raw text, and the
 * caller kept only its first line, so a real cause on a later line was replaced by an
 * unrelated warning. A sandbox that stops at load also looks like a permission problem
 * from the outside, and it is not one.
 *
 * This module picks the line that explains the stop and says what it means. The first
 * line is the cause, because a caller may keep only that one; the rest is the advice.
 */

/** Lines that an extension prints on every load and that never stop the process. */
const BENIGN = [
	// pi-subagents reports this for a detached runner and continues with Node's dispatcher.
	/proxy-aware HTTP dispatcher not installed/u,
	/undici\.install is not a function/u,
	// Node's own experimental warnings.
	/^\((?:node|Use `node --trace-warnings)[^\n]*ExperimentalWarning/u,
];

/** The shapes that identify the cause, from the most specific to the least. */
const CAUSES: Array<{ pattern: RegExp; explain: (match: RegExpMatchArray) => string }> = [
	{
		pattern: /Failed to load extension "([^"]+)":[\s\S]*?Cannot find module '([^']+)'/u,
		explain: ([, extension, specifier]) =>
			`The inner Pi could not load the extension ${extension}: a module it imports (${specifier}) is not present inside the sandbox. `
			+ "The sandbox mounts each runtime file separately, so this is a launcher fault in pi-toolset-permissions and not a permission denial. "
			+ "No tool call was refused and no work was lost; the executor is unavailable until the module is mounted.",
	},
	{
		pattern: /Failed to load extension "([^"]+)":\s*([^\n]+)/u,
		explain: ([, extension, reason]) =>
			`The inner Pi could not load the extension ${extension}: ${reason.trim()}. `
			+ "The sandbox stopped before any tool ran, so this is a startup fault and not a permission denial.",
	},
	{
		pattern: /bwrap:\s*([^\n]+)/u,
		explain: ([, reason]) =>
			`The sandbox runtime refused to start: bwrap reported "${reason.trim()}". `
			+ "The inner Pi never started, so no tool ran and no permission was denied. "
			+ "The kernel usually refuses a namespace that this account may not create.",
	},
	{
		pattern: /EACCES[^\n]*'([^']+)'/u,
		explain: ([, path]) =>
			`The sandbox refused access to ${path}, and the executor had already accepted the launch. `
			+ "This is a sandbox mount or permission problem, not a toolset decision.",
	},
	{
		pattern: /ENOENT[^\n]*'([^']+)'/u,
		explain: ([, path]) =>
			`A file that the inner Pi needs is missing inside the sandbox: ${path}. `
			+ "This is a mount fault, not a permission denial.",
	},
];

/** A quoted diagnostic, with exactly one sentence terminator. */
function sentence(line: string): string {
	const trimmed = line.trim().replace(/[.;]+$/u, "");
	return `${trimmed}.`;
}

function lines(stderr: string): string[] {
	return stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** True when this line is noise that an extension prints on a successful load. */
export function isBenignDiagnostic(line: string): boolean {
	return BENIGN.some((pattern) => pattern.test(line));
}

/**
 * The first line of stderr that explains a stop, or undefined when nothing does.
 * A line that mentions a failure wins over one that only carries a path.
 */
export function failureCause(stderr: string): string | undefined {
	const candidates = lines(stderr).filter((line) => !isBenignDiagnostic(line));
	const joined = candidates.join("\n");
	for (const cause of CAUSES) {
		const match = joined.match(cause.pattern);
		if (!match) continue;
		// Report the line that the pattern started on, so a two-line diagnostic still reads
		// as the single line that the caller is meant to keep.
		const start = joined.slice(0, match.index ?? 0).split("\n").length - 1;
		return candidates[start] ?? match[0].split("\n")[0];
	}
	return candidates.find((line) => /\b(?:error|failed|failure|denied|refused|cannot|unable)\b/iu.test(line));
}

/**
 * The extension that the inner Pi failed to load, when its own diagnostic named one.
 * The launch retries without that source, so this must come from the raw output and not
 * from the rewritten message, which no longer quotes the loader line.
 */
export function failedExtension(stderr: string): string | undefined {
	const match = lines(stderr).join("\n").match(/Failed to load extension "([^"]+)"/u);
	return match?.[1];
}

/**
 * A message for the caller. The first line names the cause; the next one says what to
 * do. A stop with no diagnostic keeps the exit status, and says the cause is unknown
 * instead of guessing at one.
 */
export function describeInnerFailure(stderr: string, exit: string): string {
	const joined = lines(stderr).join("\n");
	for (const cause of CAUSES) {
		const match = joined.match(cause.pattern);
		if (match) return cause.explain(match);
	}
	const cause = failureCause(stderr);
	if (cause) return `The inner Pi stopped (${exit}) during startup: ${cause}`;
	const reported = lines(stderr);
	// A stop always looks like a refused permission from the outside. Say which it is not,
	// and never present an extension warning as the cause of the stop.
	const note = "No tool ran, and no permission was denied: this is a startup fault, not a toolset decision.";
	if (reported.length === 0) return `The inner Pi stopped (${exit}) during startup and wrote no diagnostic. ${note}`;
	if (reported.every(isBenignDiagnostic)) {
		return `The inner Pi stopped (${exit}) during startup. It wrote only diagnostics that an extension prints on a successful load, `
			+ `so none of them explains the stop. The last was: ${sentence(reported.at(-1)!)} ${note}`;
	}
	return `The inner Pi stopped (${exit}) during startup. Its output named no cause: ${sentence(reported.at(-1)!)} ${note}`;
}
