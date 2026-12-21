#!/bin/bash
# Scores a systemd unit with `systemd-analyze security --offline` and fails when
# the exposure score is above the maximum (default 4.0). The score is parsed from
# the output because systemd 255's own --threshold did not make the command fail
# (CI showed exit status 0 for a unit scoring 9.0).
#
# Usage: image/check-unit-security.sh <unit file> [maximum score]
set -euo pipefail

unit=${1:?usage: check-unit-security.sh <unit file> [maximum score]}
maximum=${2:-4.0}

report=$(systemd-analyze security --offline=true --no-pager "$unit")
printf '%s\n' "$report"
score=$(printf '%s\n' "$report" | sed -n 's/^.*Overall exposure level for [^:]*: \([0-9.]*\) .*$/\1/p')
if [ -z "$score" ]; then
  echo "check-unit-security: no exposure score found for $unit" >&2
  exit 1
fi
if awk -v score="$score" -v maximum="$maximum" 'BEGIN { exit !(score > maximum) }'; then
  echo "check-unit-security: $unit scores $score, above the maximum $maximum" >&2
  exit 1
fi
echo "check-unit-security: $unit scores $score (maximum $maximum)"
