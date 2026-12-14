# Token Budget Manager

The Token Budget Manager is responsible for taking the ranked files from the File Selector and packing their contents into a strict token limit before sending them to the LLM.

## Algorithm
1. **Ordering:** Files are processed in the exact order they are provided (highest ranked first).
2. **Reading:** The `readFileFn` reads the raw content of each file.
3. **Formatting:** The content is wrapped in a header: `--- File: [path] ---\n[content]\n`.
4. **Token Estimation:** Tokens are estimated using a `charsPerToken` ratio (defaults to 4 characters per token).
5. **Greedy Packing:** If adding the next file's tokens exceeds the `maxTokens` limit, the file is added to `droppedFiles` and skipped. It continues to the next file to see if smaller files can still fit.
6. **Output:** Returns the `formattedContext` string, the list of `includedFiles`, `droppedFiles`, and the final `totalTokens`.