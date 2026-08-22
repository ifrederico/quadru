#!/usr/bin/env bash

# ---------------------------------------------------------------------------
# The forced command behind the deploy key (to-do.md retired item: immutable
# artifact deployments).
#
# The key in /home/quadru/.ssh/authorized_keys carries
# `restrict,command="/usr/local/bin/quadru-ssh-deploy-command"`, so whatever the
# client asks for, this is what runs. SSH_ORIGINAL_COMMAND is the only thing the
# client controls, and it is parsed here into exactly two tokens.
#
# THREE VERBS, AND NO MORE:
#   receive <sha>   the release tarball arrives on stdin. No unpack, no restart.
#   sign <sha>      the detached signature for that tarball arrives on stdin.
#   deploy <sha>    activate a tarball that has already arrived and been signed.
#
# `receive` and `sign` are new, and they weaken this boundary in one specific
# way that is worth stating plainly: the key can now put BYTES on the host,
# where before it could only name a commit that was already on origin/main. What
# it still cannot do is make those bytes run — activation verifies a detached
# signature made by a SEPARATE key against a root-owned allowed_signers file,
# re-verifies every git-tracked file in the artifact against the commit, and
# refuses a commit that is not an ancestor of origin/main. See the header of
# scripts/deploy-production.sh for the honest threat accounting.
#
# The dispatch is a closed `case` over literal verbs, not a lookup or an eval,
# so a new verb cannot be introduced from the client side. `set -f` stops the
# shell from expanding a glob that arrives in SSH_ORIGINAL_COMMAND.
# ---------------------------------------------------------------------------

set -euo pipefail
set -f

original_command="${SSH_ORIGINAL_COMMAND:-}"
IFS=' ' read -r -a command_parts <<< "$original_command"

if [ "${#command_parts[@]}" -ne 2 ]; then
  echo "Only 'receive|sign|deploy <40-character commit SHA>' is allowed." >&2
  exit 1
fi

verb="${command_parts[0]}"
sha="${command_parts[1]}"

# Validated HERE as well as in deploy-production.sh. This is the wall that faces
# the network; the one in the implementation is the wall that faces this script.
# Neither is allowed to assume the other ran.
case "$sha" in
  *[!0-9a-f]*)
    echo "The commit SHA must be lowercase hexadecimal." >&2
    exit 1
    ;;
esac

if [ "${#sha}" -ne 40 ]; then
  echo "The commit SHA must be a full 40 characters." >&2
  exit 1
fi

case "$verb" in
  receive|sign)
    # stdin passes straight through to the implementation, which caps it.
    exec /usr/local/bin/quadru-deploy-production "$verb" "$sha"
    ;;
  deploy)
    # The wire verb stays `deploy` because that is what the workflow has always
    # sent and what the installed authorized_keys comment describes; the
    # implementation calls the step `activate` because that is what it does.
    exec /usr/local/bin/quadru-deploy-production activate "$sha"
    ;;
  *)
    echo "Only 'receive|sign|deploy <40-character commit SHA>' is allowed." >&2
    exit 1
    ;;
esac
