import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";


/** Choose a canonical writable directory for fixtures. */
export function fixtureTmpdir(preferred = tmpdir()): string {
	for (const candidate of ["/tmp", preferred, "/private/tmp", process.cwd()]) {
		try {
			const path = realpathSync(candidate);
			if (!statSync(path).isDirectory()) continue;
			accessSync(path, constants.W_OK | constants.X_OK);
			return path;
		} catch {
			// Try the next location if this one is missing or inaccessible.
		}
	}
	throw new Error("Permission tests need a writable temporary directory.");
}
