# Safe Path Handling

Guidance for code that resolves, validates, or recursively deletes filesystem paths — especially when the path comes (directly or indirectly) from user-supplied configuration.

Read this before:

- Writing a runner that clears or rewrites a user-configurable directory.
- Adding a "this path must live inside X" containment check.
- Building a denylist of reserved path names.

## Containment Checks

### `path.relative(...).startsWith('..')` is wrong

```ts
const rel = path.relative(root, candidate);
if (rel.startsWith('..')) {
  /* outside root */
} // BUG
```

Directory names like `..foo` produce a relative path that begins with `..` but is fully inside `root`, so legitimate paths get rejected. Use:

```ts
if (rel === '..' || rel.startsWith('..' + path.sep)) {
  /* outside root */
}
```

Reject absolute candidates first (`path.isAbsolute`) so the relative check only has to handle the in-tree case.

### Symlinks defeat `path.resolve` + `path.relative`

Even after `realpath` validation on the directory root, an in-workspace symlink can still let a "clear directory" operation escape into unintended files. If the operation is destructive, walk every component of the resolved path with `fs.lstat` and reject any symlink before recursing. `realpath` on the directory itself is not sufficient — the symlink may be a child created after validation.

## IDs of a Request That Become a Path

The runner API stores the files of artifacts (`src/lib/server/runner_artifact_api.ts`). The path of a new file is `<projectUuid>/<planUuid>/<artifactUuid><extension>`, and all four values come from the request. Use these rules for such code:

- Validate each ID as a UUID before you make a path. Do this also when the ID must exist in the database.
- Validate the extension as a part of **one** path segment: empty, or a dot and at most 100 bytes without a dot, `/`, `\`, or a control character. With a separator, the value `/../../x` would leave the storage directory. Do not permit only letters and digits, because `path.extname('notes.v1 final')` is `.v1 final`.
- Do all checks before you make a directory or a file, and before you read the body.
- Write to a temporary file in the target directory, check the size and the SHA-256, and then rename the file. `writeVerifiedArtifactFile()` in `src/tim/artifacts/storage.ts` does this.
- For a download, take the path from the database row. The request gives only the UUID, and never a path.

## Denylists

Path-segment denylists must be checked **case-insensitively** when the runtime might be on a case-insensitive filesystem (macOS default, Windows). `.tim/CONFIG` resolves to the real `.tim/config` on those filesystems, so a strict-equality check like `segment === 'config'` is bypassed by a trivial typo. Lowercase both sides before comparing.

## Prefer a Narrow Safe Namespace

When a runner recursively clears a user-configured directory, restricting the allowed path to a narrow namespace (e.g. "strict descendants of `.tim/`, minus tim-managed children like `config`, `plans`, `logs`, `tmp`") is more robust than enumerating dangerous paths. The denylist of "bad places" is unbounded; the allowlist of "places this feature owns" is small and stable.

A concrete example lives in `src/tim/proof/runner.ts`: it always uses `.tim/proofs`, and it clears the directory with the shared helper below.

### Shared safe-clear helper

The clear-and-rebuild step itself is centralized in `clearManagedDirectoryContentsSafely` (`src/common/fs.ts`). Given `{ baseDir, relativeDir, label, create? }` it rejects absolute or `..`-containing `relativeDir` values, `realpath`s the base directory, validates containment, `lstat`s every path component to reject symlinked segments, then removes the directory's contents (creating it first when `create` is true). Both the proof runner and the reference-artifacts materializer (`src/tim/reference_artifacts.ts`) use it, so per-plan caches like `.tim/reference-artifacts/<planId>/` are emptied on each run without a bespoke traversal-safety reimplementation. Prefer this helper over hand-rolled `fs.rm(dir, { recursive: true })` when clearing any `.tim`-managed directory.

## tim Config Location

The canonical tim config file is `.tim/config/tim.yml`, **not** `.tim/config.yml`. Cross-check any new user-facing error message or doc reference against `loadEffectiveConfig` in `src/tim/configLoader.ts` before merging.
