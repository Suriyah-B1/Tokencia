# Dependency Index Staleness

The index is current only after an explicit `indexProject()` or `syncFile()` call, or after the
chokidar watcher processes a change.

## Hashing and resync

- `syncFile()` hashes the current UTF-8 content with xxhash64.
- An unchanged hash returns `false` and does not reparse the file.
- A changed hash reparses the file and replaces its symbols and import edges in one SQLite
  transaction.
- A missing file returns `false`; it does not remove the previous database record.

## Parse failures

- Tree-sitter syntax errors do not throw for normal malformed JavaScript/TypeScript source.
- `FileAnalysis.hasErrors` is computed but is not stored in `files`.
- A malformed source file can therefore be persisted as a file record with the same hash and
  graph behavior as valid source. There is no persisted parse-error state.
- An exception thrown before the SQLite transaction leaves the previous record unchanged.

## Delete and rename

- `removeFile()` deletes the file record, FTS symbols, and edges for that path, then
  recomputes cross-language edges.
- It does not delete the file from disk.
- A rename is not inferred by the index. The watcher normally emits `unlink` and `add`; the
  old path must be removed and the new path synchronized.
- Replacing a renamed file's import specifier requires a separate `syncFile()` for the importer.

## Watcher behavior

- `watch()` runs `indexProject()` first, then watches the project root.
- `add` and `change` call `syncFile()`; `unlink` calls `removeFile()`.
- Watcher callback failures are stored by `getWatchError()`; they are not retried.
- The index does not poll or compare disk state after a watcher callback failure.
