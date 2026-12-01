# Design notes

For maintainers changing the permission checks or saved settings.

## Check calls without replacing their execution

`src/index.ts` registers a `tool_call` handler. It checks a call before Pi runs the tool. It does not replace Pi's executors, start a child Pi, or install an operating-system sandbox.

`src/gate.ts` makes the permission decision:

1. Check explicit path arguments against the selected scope.
2. Match the tool name against toolset patterns.
3. Allow the call, block it, or request approval.

`src/classify.ts` matches patterns without regard to letter case. On takes priority over ask among matching groups. An off group does not override an on group.

`src/scope.ts` resolves symbolic links before comparing paths. The check applies to explicit arguments, not paths embedded in shell commands or arbitrary code.

## Approve the exact call

`src/approval.ts` and `src/approval-dialog.ts` handle approval requests. The dialog shows the tool input and the agent's public explanation. Approval is tied to the call; it does not authorize later calls with different input.

Settings changes through the permissions tool have a separate confirmation. The permissions toolset therefore supports off and on, not ask.

`src/sessions.ts` tracks session ownership and child links announced by pi-subagents. These links let supported children share policy and send approval requests to a parent with a user interface. Do not assume this covers every detached process or external agent.

## Keep session settings separate from defaults

`src/state.ts` reads and validates settings. Each root session has a settings file. Supported child sessions use their parent's policy. The defaults template seeds new sessions without changing existing ones.

Updates read the stored state again before applying a change. This prevents one store from overwriting unrelated changes made by another. Writes use a temporary file followed by a rename.

The state contains toolsets, scope, and saved extra paths. Legacy sandbox flags, mount lists, and execution exceptions are ignored. Saving normalized state removes those fields.

## Expose only current controls

`src/ui.ts` provides the `/permissions` screen. `src/tool.ts` provides the agent-facing permissions tool. Both expose toolsets, scope, paths, and saved defaults.

`src/host-tools.ts` registers Git and managed SSH. They execute on the host and use the same permission gate. Their command execution and process management live in `src/git-runner.ts` and `src/ssh-runner.ts`.

## Do not promise isolation

Approved tools have the host process's filesystem and network access. The extension cannot prevent malicious code from accessing credentials. Path scope is a check on tool arguments, not an operating-system boundary.

There is no isolation backend, executor adapter, model relay, or sandbox-specific tool exception.

## Run the checks

```sh
node --test src/
```

The tests cover permission decisions, exact-call approvals, path checks, session policy sharing, settings persistence, screen controls, and Git/SSH runners. Removal tests verify that old isolation settings disappear, removed actions fail without changing state, and runtime imports do not refer to deleted backends.

## Related documents

- [README](../README.md): purpose, installation, and core concept.
- [Usage guide](USAGE.md): controls, settings, and migration.
