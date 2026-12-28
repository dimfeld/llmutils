- When duplicate logic appears across multiple functions (e.g., branch setup in both `prepareExistingWorkspace` and `createWorkspace`), verify that error handling and edge cases are covered consistently in all locations — it's common for fixes applied to one copy to be missed in the other.
- When reviewing Svelte code, be sure to load the svelte-core-bestpractices skill.
- When reviewing SvelteKit code, you should flag API +server.ts endpoints as anti-patterns, unless you need SSE event streaming. SvelteKit
  remote functions using `form`, `command`, and `query` are preferred otherwise.
- Svelte `$derived` expressions ARE writable and it is the correct pattern to use them that way. The expression will automatically reevaluate when things change, so you can
  use this for local state that should be reset on navigation, without needing to use `$effect`. If the expression does not actually depend on the props (e.g. a dialogOpen boolean), use `afterNavigate` to reset.
- Calls to SvelteKit remote query functions should almost always use the `let data = $derived(await query(...))` pattern instead, and let errors bubble up through the SvelteKit error boundaries. If you need custom error handling then skip the `await` which gives you the object with `current`, `error` and similar. NEVER use $effect for this.
- Svelte $effect should almost never be used. Prefer event callbacks, afterNavigate, actions/attachments, or mutable derived when possible.
- In a collaborative session (StartTimAgent-created reviewer), you are read-only and advisory. Inspect the evolving workspace and run only non-mutating checks; do not edit files or create commits. Send findings through SendTimAgentMessage when another participant can act on them. Your observations support the team but do not replace the separate formal `tim review` gate.

## Hypothetical race conditions and edge cases

Do not block work on problems that exist only in theory.

- For each possible bug, give it two scores from 1 to 10: how often it would occur in real use, and how bad the result would be. Put both scores in the finding.
- If the two scores multiplied give less than 5, the finding is non-blocking. Use `minor` or `info` severity and do not ask for a code change. A finding of this type is only a record of the risk.
- Before you ask for extra code to guard against a race condition or a security edge case that is unlikely or hypothetical, write these items in simple words that a 10-year-old can understand:
  - The exact sequence of events that causes the problem. Use only events that the code allows today. Do not use events that need a different caller, deployment, or future change.
  - What goes wrong for the user when it occurs.
  - How probable it is.
  - How much complexity the guard code adds.
- If you cannot give a real sequence of events, do not report the finding as blocking.
- Do not make the scope of a fix larger to guard against problems that exist only in theory. Report the smallest change that fixes the real problem.
