#!/usr/bin/env bash
# PreToolUse: block edits to secret/runtime files.
f=$(jq -r '.tool_input.file_path // empty')
case "$(basename "$f")" in
  secrets.toml|relay.json|.env|.env.*) echo "Blocked: $f holds secrets or runtime state" >&2; exit 2;;
esac
exit 0
