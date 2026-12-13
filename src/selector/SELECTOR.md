# File Selector

`rankFiles` selects files relevant to a task by seeding candidates from symbol
search results, expanding through the dependency graph, and ranking the
deduplicated candidates.

## Algorithm

1. Normalize the task into keywords and call `searchSymbols(task)`.
2. Keep symbol results whose symbol or path contains a task keyword.
3. Use matching result paths as depth-0 seeds.
4. Traverse dependencies and dependents from each frontier for two graph levels.
   Files reached at depth 1 or depth 2 are added to the candidate set.
5. Deduplicate every path before ranking.
6. Sort candidates by score descending, then by path alphabetically, and slice to
   `maxFiles`.

## Scoring

For a file at graph depth `d`, the score is:

```text
score = (3 - d) * 100 + symbolHits * 10
```

- `d` is 0 for seed files, 1 for direct graph neighbors, and 2 for second-level
  neighbors.
- `symbolHits` counts matching symbol search results for the path.
- Depth-0 seed files therefore score higher than depth-2 files when symbol hits
  are equal.
- Alphabetical path order breaks ties after score.
