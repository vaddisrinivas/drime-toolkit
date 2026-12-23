#!/usr/bin/env bash
# Example: archive local .eml files into Drime folders, scan them, and pull one back.
# Official API only — folder-based organization, no mail tags.
#
# Prereq: DRIME_API_TOKEN is set (token from app.drime.cloud -> Settings -> Developers).
# Pairs with email-archive-by-category.sh, which sorts mail already on Drive by file-name search.

set -euo pipefail
BASE="${BASE:-Email-Archive}"
MAILDIR="${MAILDIR:-./inbox}"   # folder of local .eml files to archive

# 1) Archive each local .eml into a category/date subfolder under BASE.
#    Edit the folder rule to taste — here: group by the file's year-month prefix if present.
for eml in "$MAILDIR"/*.eml; do
  [ -e "$eml" ] || { echo "no .eml files in $MAILDIR"; break; }
  name="$(basename "$eml")"
  # folder = "YYYY-MM" when the filename starts with it, else "Inbox"
  if [[ "$name" =~ ^([0-9]{4}-[0-9]{2}) ]]; then folder="${BASH_REMATCH[1]}"; else folder="Inbox"; fi
  echo ">> archive $name  ->  $BASE/$folder"
  drime mail archive "$eml" --base "$BASE" --folder "$folder"
done

# 2) Scan a stored message's parsed headers (subject/from/date/attachments).
#    Replace 488163222 with a Drive id from your archive.
# drime view email 488163222

# 3) Export (download) a stored .eml back out by id.
# drime mail export 488163222 > recovered.eml
