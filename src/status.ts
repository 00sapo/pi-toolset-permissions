/** Footer and reports for tool permissions and explicit path checks. */
import { scopeLabel, toolsetMode } from "./types.ts";
import type { PermissionsState } from "./types.ts";
export function statusLine(state: PermissionsState): string {
 const on = state.toolsets.filter(t => t.enabled === true).length;
 return `${on}/${state.toolsets.length} ${state.scope}`;
}
export function statusText(state: PermissionsState): string {
 const lines = [`toolsets (${state.toolsets.length}):`];
 for (const t of state.toolsets) lines.push(`  ${t.name} ${toolsetMode(t.enabled)} ${t.builtin ? "builtin" : "custom"} patterns=${t.patterns.length}`);
 lines.push(`scope: ${state.scope} (${scopeLabel(state.scope)})`, `saved extra paths: ${state.extra_paths.length}`,
 `paths: ${state.scope === "everywhere" ? "everywhere" : ["the project root", ...(state.scope === "custom" ? state.extra_paths : [])].join(", ")}`,
 "Path scope checks explicit tool arguments only. Shell commands and extension code run on the host without OS isolation.");
 return lines.join("\n");
}
