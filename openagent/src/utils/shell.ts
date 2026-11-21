/**
 * Shell command normalization used by blocklist matching.
 *
 * The shell removes `\` + newline pairs (line continuations) before parsing,
 * so `rm \\\n -rf /` executes exactly like `rm -rf /`. Match against a
 * normalized form so the hard blocklist cannot be bypassed by splitting a
 * command across physical lines.
 */
export function normalizeShellCommand(command: string): string {
  return command
    // Backslash-newline (including CRLF and lone CR) is a line continuation.
    .replace(/\\\r\n|\\\n|\\\r/g, '')
    // Collapse remaining whitespace so `rm    -rf` matches `rm -rf`.
    .replace(/\s+/g, ' ')
    .trim();
}
