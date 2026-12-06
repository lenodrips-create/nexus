#!/bin/bash
# Execute ONE shell command that the user approved in Nexus.
# Usage: run-approved.sh <project-dir> <command string>
#
# Defence in depth on top of the TypeScript permission policy:
#  - runs inside the project directory only
#  - refuses privilege escalation (sudo/su/doas/pkexec) outright
#  - stdin is /dev/null so nothing can wait for a password or interactive input
#  - pipefail so a failing stage of a pipeline is reported as failure
set -u

if [ $# -lt 2 ]; then
  echo "usage: run-approved.sh <project-dir> <command>" >&2
  exit 64
fi
project_dir=$1
shift
cmd=$*

priv_re='(^|[;&|[:space:](`])(sudo|su|doas|pkexec)([[:space:]]|$)'
if [[ $cmd =~ $priv_re ]]; then
  echo "nexus: refusing to run a command that requests administrative privileges" >&2
  exit 77
fi

if ! cd "$project_dir" 2>/dev/null; then
  echo "nexus: project directory not found: $project_dir" >&2
  exit 66
fi

export NEXUS_APPROVED_COMMAND=1
export CI="${CI:-1}"            # most tools then avoid interactive prompts
export GIT_TERMINAL_PROMPT=0
exec /bin/bash -o pipefail -c "$cmd" < /dev/null
