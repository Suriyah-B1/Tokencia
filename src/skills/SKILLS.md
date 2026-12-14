# Skills Registry & Injector (Enterprise)

## Overview
The Skills Registry matches reusable code patterns to the current task using a weighted scoring system. 

## Scoring & Matching
- **Tags (Weight: 10):** Exact or partial matches on tags are prioritized.
- **Name (Weight: 5):** Partial matches on the skill name.
- **Description (Weight: 1):** Partial matches on the description.
- **Threshold:** Skills must meet a `minScore` (default: 5) to be returned.
- **Sorting:** Results are sorted by highest score, with alphabetical tie-breaking for deterministic output.

## Safe Injection
Skills are injected into the LLM prompt using XML tags (`<available_skills>` and `<skill>`). This prevents prompt injection attacks and clearly separates system skills from the user's codebase.