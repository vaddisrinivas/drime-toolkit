#!/usr/bin/env bash
# Example: organize an email archive on Drime into category folders — official API only, no tags.
#
# Prereq: your .eml files are already on Drime (e.g. uploaded with `drime backup push`),
# and DRIME_API_TOKEN is set (token from app.drime.cloud -> Settings -> Developers).
#
# Supply your own category -> query rules below. Queries match file names, not subject or sender.
# Each category becomes a subfolder under BASE.

set -euo pipefail
BASE="${BASE:-Email-Archive}"

# category|search query   (edit freely — these are generic illustrations)
RULES='
Finance|invoice OR statement OR receipt OR payment
Shopping|order OR shipped OR delivery OR tracking
Travel|flight OR itinerary OR reservation OR booking
Work|job OR interview OR offer OR application
Newsletters|newsletter OR digest OR weekly OR unsubscribe
'

echo "$RULES" | while IFS='|' read -r cat query; do
  [ -z "$cat" ] && continue
  echo ">> $cat  <=  $query"
  drime mail file-by-category --base "$BASE" --category "$cat" --query "$query"
done
