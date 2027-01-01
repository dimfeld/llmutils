---
name: using-tim
description: Manages project plans with tim. Use whenever the user mentions tim, asks to "generate plan 123" (or any number), "work on plan 123", or when you are working on a tim task.
version: 1.0.4
---

tim is an AI-powered project planning and execution system. It generates detailed plans from issues, executes them with automated agents, and tracks progress through complex multi-phase projects.

Plans are markdown files with metadata (title, goal, priority, status, dependencies) in YAML frontmatter. The markdown contains research findings, an implementation guide, acceptance scenarios, and progress notes. The plan details are the unit of work: an agent implements the whole plan in one run. A plan can also have follow-up items (from review or from a user). Use `tim follow-up add|done|remove` to change them, and `tim mark-complete` when the work is complete.

## References

- If you need to create a new plan, see `references/adding-plans.md`
- If you need to attach reference, evidence, or proof artifacts to a plan, use `tim artifact add` — see `references/cli-commands.md#artifact-commands`
- If you need to view plans, mark follow-up items done, or mark plans complete, see `references/viewing-and-completing.md`
- For docs on `tim tools` commands, or when you are generating details for a plan: `references/generating-plans.md`
- If you need to inspect or manage stored review-guide issues for a plan, PR, or branch, see the review-guide commands in `references/cli-commands.md`
- Full CLI Reference to answer user questions about tim: `references/cli-commands.md`
