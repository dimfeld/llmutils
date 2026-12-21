# Viewing Plans and Completing Work

Commands for viewing plan status, marking follow-up items done, and marking plans complete.

## Contents

- [Viewing Plans](#viewing-plans)
- [Editing Plan Files](#editing-plan-files)
- [Marking Follow-up Items Done](#marking-follow-up-items-done)
- [Marking Plans Complete](#marking-plans-complete)

## Viewing Plans

### Show Plan Details

```bash
tim show 123                    # Show plan by ID
tim show 123 --short            # Brief summary
tim show 123 --full             # Full details
tim show --next                 # Next ready plan
tim show --next-ready 100       # Next ready child of plan 100
```

### List All Plans

```bash
tim list                        # Active plans
tim list --all                  # Include done/cancelled
tim list --status pending
tim list --status in_progress
tim list --tag frontend
tim list --sort priority        # Default
tim list --sort id
tim list --sort title
```

### List Ready Plans

Plans ready to execute (all dependencies satisfied):

```bash
tim ready
tim ready --pending-only        # Exclude in_progress
tim ready --priority high
tim ready --tag backend
tim ready --format table        # Table format
tim ready --format json         # JSON output
```

## Editing Plan Files

Plans are stored in the database. To check out a plan as a markdown file for direct editing, use `tim materialize`. To write changes back to the database, use `tim sync`.

```bash
# Materialize a plan to .tim/plans/{id}.plan.md (also writes related plans as .ref.md context files)
tim materialize 123

# After editing the file, sync it back to the database
tim sync 123

# Sync all materialized plans back to the database
tim sync
```

You can also use `tim edit 123` which materializes, opens in `$EDITOR`, syncs on close, and cleans up.

## Marking Follow-up Items Done

Use `tim follow-up done` to mark a follow-up item done. Give the exact title or a unique start of the title:

```bash
tim follow-up done 123 --title "Implement feature"
```

When you mark the last open item done, tim also completes the plan.

## Marking Plans Complete

When the work in the plan is done, use `tim mark-complete`:

```bash
tim mark-complete 123
```

The command refuses while the plan has open follow-up items. Mark them done or remove them (`tim follow-up remove 123 --title "..."`) first. The command sets the configured completion status (`needs_review` by default), updates the changed files, and runs the parent cascade.

Adding a follow-up item (`tim follow-up add`) to a plan in `needs_review`, `review_deferred`, `reviewed`, or `done` moves it back to `in_progress`. Cancelled and deferred plans keep their status. `tim finish 123` accepts a `needs_review` or `done` plan with no open follow-up items, or an epic with no open follow-up items.

For manual status changes, use `tim set`:

```bash
tim set 123 --status done       # Set the status directly
```

You can also use `tim set` to change plan status and other metadata:

```bash
tim set 123 --status in_progress
tim set 123 --status pending
tim set 123 --depends-on 101 102       # Add dependencies
tim set 123 --no-depends-on 101        # Remove a dependency
tim set 123 --parent 100               # Set parent plan
```

See the CLI reference or `adding-plans.md` for the full list of `tim set` options.
