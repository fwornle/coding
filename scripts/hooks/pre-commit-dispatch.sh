#!/usr/bin/env bash
# The coding repo's .git/hooks/pre-commit (install.sh installs this file there).
#
# It runs the guard from the checkout being committed in, rather than being a
# copy of it. .git/hooks is shared by every branch and worktree, so a copy is
# always one checkout's version: after a guard change, a branch made before it
# ran the new guard, and the test comparing the installed hook with the
# branch's own template failed there until the branch merged main. Delegating,
# each branch and worktree runs its own scripts/hooks/pre-commit-okb-guard.sh,
# and a guard change needs no reinstall.
#
# To bypass: git commit --no-verify

top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
guard="$top/scripts/hooks/pre-commit-okb-guard.sh"
# A checkout from before the guard existed has nothing to run.
[ -f "$guard" ] || exit 0
exec bash "$guard" "$@"
