#!/bin/zsh
# Double-click to send a new version to every laptop that has Vachanam.
cd "${0:a:h}"
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:$PATH"
echo "What changed? One short line, for Dad to read:"
read -r what
[ -z "$what" ] && what="Small improvements."
bun run check && CAPTIONS_HEDGE=1 bun test 2>/dev/null && bun run release "$what" && bun run publish && echo "\n✓ Sent. The laptop will show Update now the next time Vachanam is opened." || echo "\n✗ Not sent. Nothing changed for Dad."
echo "Press Enter to close."
read -r
