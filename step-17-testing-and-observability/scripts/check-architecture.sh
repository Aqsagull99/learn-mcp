#!/usr/bin/env bash
# Checks the rules in ARCHITECTURE.md by searching the source. CI runs it on every change.
#
#   npm run check:architecture
#
# It fails when something forbidden is found, and also when a file or folder is
# missing or a search breaks: a check that couldn't look must never say "fine".
#
# What it CANNOT catch:
#   - Meaning. It sees words, not behaviour. A file that is allowed to set the
#     company could still set the wrong one; the cross-tenant tests cover that.
#   - Disguise. A name built from pieces ("set_" + "config"), a renamed
#     variable, or env passed whole to a helper.
#   - Lines that start with a comment mark (//, * or /*) are skipped.
#   - Rule 5 can't tell a tool's input from its output, so account-tools.ts,
#     which returns the caller's own ids, is allowed by name.
#   - Packages in node_modules, the scripts/ folder, and SQL in migrations.
set -u
export LC_ALL=C
cd "$(dirname "$0")/.." || exit 2

failures=0
checked=0

fail() {
  echo "FAIL  $1"
  failures=$((failures + 1))
}

# Every place a rule names must exist, or the rule is checking nothing.
for path in src widgets src/tenant.ts src/db.ts src/index.ts src/confirm.ts src/user-state.ts src/settings.ts src/account-tools.ts src/report-shapes.ts; do
  [ -e "$path" ] || fail "setup: $path is missing, so its rules can't be checked"
done

# only_in "rule" "pattern" folder [allowed file...]
# The pattern may appear in the folder only inside the allowed files.
# EXCEPT="regex" in front lets lines through that match it.
only_in() {
  local rule="$1" pattern="$2" folder="$3"
  shift 3
  checked=$((checked + 1))

  local found status
  found=$(grep -rnE --include='*.ts' --include='*.tsx' -e "$pattern" "$folder")
  status=$?
  # grep: 0 = found, 1 = nothing found, anything else = the search itself broke.
  if [ "$status" -gt 1 ]; then
    fail "$rule: the search in $folder broke (grep exit $status)"
    return
  fi

  local line file text allowed ok
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    file="${line%%:*}"
    text="${line#*:*:}"
    [[ "$text" =~ ^[[:space:]]*(//|\*|/\*) ]] && continue
    [ -n "${EXCEPT:-}" ] && [[ "$text" =~ $EXCEPT ]] && continue
    ok=no
    for allowed in "$@"; do [ "$file" = "$allowed" ] && ok=yes; done
    [ "$ok" = yes ] || fail "$rule
      ${line}"
  done <<< "$found"
}

Q="[\"'\`]"

only_in "Rule 1: only src/tenant.ts opens a transaction or sets the company" \
  "set_config|inTenantTransaction|${Q}(begin|BEGIN)( |${Q})" src src/tenant.ts
only_in "Rule 1: only src/tenant.ts opens a connection" "withClient" src src/tenant.ts src/db.ts
# "import type" is erased when the code is built, so it can't open anything.
EXCEPT='^import type ' only_in "Rule 1: only src/db.ts loads the database driver" \
  "${Q}(pg|pg-[a-z]+|postgres|@neondatabase/[a-z]+)(/[a-z/]+)?${Q}" src src/db.ts

only_in "Rule 2: only src/tenant.ts builds names that hold a company" \
  "${Q}org:" src src/tenant.ts
only_in "Rule 2: only src/user-state.ts looks up a Durable Object" \
  "\.(getByName|idFromName|idFromString|newUniqueId)\(" src src/user-state.ts

only_in "Rule 3: only src/index.ts reads the sign-in secret" "BETTER_AUTH_SECRET" src src/index.ts
only_in "Rule 3: only src/confirm.ts reads the confirmation secret" "CONFIRMATION_SECRET" src src/confirm.ts
only_in "Rule 3: only src/tenant.ts reads the database address" "HYPERDRIVE|\.connectionString" src src/tenant.ts

only_in "Rule 4: only src/tenant.ts imports src/db.ts" "${Q}(\./|\.\./src/)db(\.ts)?${Q}" src src/tenant.ts
# Widgets run in the user's browser, where anybody can read them. From the server's code they may use only the shapes.
# (vite.config.ts builds them and never ships.)
EXCEPT="${Q}\.\./\.\./src/[a-z-]+-shapes${Q}" only_in "Rule 4: widgets import only shapes from the server" \
  "${Q}(\.\./\.\./|pg${Q}|cloudflare:|node:)" widgets widgets/vite.config.ts

only_in "Rule 5: no tool takes a company or a person as input" \
  "(^|[^A-Za-z_])${Q}?([oO]rg_?[iI]d|[uU]ser_?[iI]d|[cC]ompany_?[iI]d|[tT]enant_?[iI]d)${Q}?:[[:space:]]*z([^A-Za-z]|$)" src \
  src/tenant.ts src/report-shapes.ts src/account-tools.ts

if [ "$failures" -gt 0 ]; then
  echo "$failures problem(s). Read ARCHITECTURE.md. Fix the code, or change the rule in a commit of its own."
  exit 1
fi
echo "Architecture check passed: $checked searches, 5 rules."
