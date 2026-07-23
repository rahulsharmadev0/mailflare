#!/usr/bin/env bash
# End-to-end real-send test for MailFlare against a running `wrangler dev`.
#
# It registers an SMTP identity, sends ONE multi-recipient email (To + Cc + Bcc),
# then polls the job until it reaches a terminal state and prints the outcome.
#
# Your SMTP password is read at a hidden prompt — it never appears on the command
# line, in shell history, or in this script. Nothing prints it back.
#
# Usage (Gmail example — needs a 16-char App Password, not your login password):
#   SMTP_USER="you@gmail.com" \
#   TO="you@gmail.com" CC="colleague@example.com" BCC="alias@example.com" \
#   bash scripts/e2e-send.sh
#
# Env vars (all optional except SMTP_USER):
#   SMTP_HOST   default smtp.gmail.com
#   SMTP_PORT   default 587
#   SMTP_SECURE default starttls   (use "tls" with port 465)
#   SMTP_USER   required — the SMTP login / mailbox
#   FROM        default = SMTP_USER (must match your authenticated identity)
#   TO          default = SMTP_USER ; comma-separated for multiple
#   CC          optional ; comma-separated
#   BCC         optional ; comma-separated
#   BASE        default http://localhost:8787
set -euo pipefail

BASE="${BASE:-http://localhost:8787}"
SMTP_HOST="${SMTP_HOST:-smtp.gmail.com}"
SMTP_PORT="${SMTP_PORT:-587}"
SMTP_SECURE="${SMTP_SECURE:-starttls}"
: "${SMTP_USER:?set SMTP_USER to your SMTP login (e.g. you@gmail.com)}"
FROM="${FROM:-$SMTP_USER}"
TO="${TO:-$SMTP_USER}"
CC="${CC:-}"
BCC="${BCC:-}"

# Hidden password entry — not echoed, not stored.
if [[ -z "${SMTP_PASS:-}" ]]; then
  read -r -s -p "SMTP password (App Password for Gmail): " SMTP_PASS; echo
fi

jarr() { # comma list -> JSON array (empty list if blank)
  python3 -c 'import json,sys; s=sys.argv[1]; print(json.dumps([x.strip() for x in s.split(",") if x.strip()]))' "$1"
}
jget() { python3 -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1],""))' "$1"; }

echo "→ health"
curl -fsS "$BASE/health" >/dev/null && echo "  ok"

# Register; on 409 (already registered) fall back to /token to fetch a fresh one.
creds() { python3 - "$@" <<'PY'
import json,sys
print(json.dumps({
  "smtp_host": sys.argv[1], "smtp_port": int(sys.argv[2]), "smtp_secure": sys.argv[3],
  "smtp_username": sys.argv[4], "smtp_password": sys.argv[5], "from_address": sys.argv[6],
}))
PY
}
BODY="$(creds "$SMTP_HOST" "$SMTP_PORT" "$SMTP_SECURE" "$SMTP_USER" "$SMTP_PASS" "$FROM")"

echo "→ register identity ($SMTP_USER via $SMTP_HOST:$SMTP_PORT/$SMTP_SECURE)"
RESP="$(curl -sS -o /tmp/mf_reg.json -w '%{http_code}' -X POST "$BASE/register" \
  -H 'content-type: application/json' -d "$BODY")"
if [[ "$RESP" == "409" ]]; then
  echo "  already registered → re-issuing token"
  curl -fsS -X POST "$BASE/token" -H 'content-type: application/json' -d "$BODY" > /tmp/mf_reg.json
elif [[ "$RESP" != "201" ]]; then
  echo "  register failed ($RESP): $(cat /tmp/mf_reg.json)"; exit 1
fi
TOKEN="$(jget token < /tmp/mf_reg.json)"
[[ -n "$TOKEN" ]] || { echo "  no token returned"; exit 1; }
echo "  token acquired (${TOKEN:0:12}…)"

SEND=$(python3 - "$(jarr "$TO")" "$(jarr "$CC")" "$(jarr "$BCC")" <<'PY'
import json,sys
to,cc,bcc = (json.loads(a) for a in sys.argv[1:4])
b = {"to": to, "subject": "MailFlare E2E ✔ multi-recipient",
     "html": "<h1>It works</h1><p>To/Cc/Bcc from a single MailFlare send.</p>"}
if cc:  b["cc"]  = cc
if bcc: b["bcc"] = bcc
print(json.dumps(b))
PY
)
echo "→ send  To=$TO  Cc=${CC:-—}  Bcc=${BCC:-—}"
JOB="$(curl -fsS -X POST "$BASE/send" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d "$SEND" | jget jobId)"
echo "  jobId=$JOB"

echo "→ poll status"
for i in $(seq 1 20); do
  sleep 1.5
  ROW="$(curl -fsS "$BASE/jobs/$JOB" -H "Authorization: Bearer $TOKEN")"
  ST="$(printf '%s' "$ROW" | jget status)"
  echo "  [$i] status=$ST"
  case "$ST" in
    sent|failed|dead)
      echo "── final ──"
      printf '%s' "$ROW" | python3 -m json.tool
      exit 0;;
  esac
done
echo "still not terminal after ~30s — check the wrangler dev log"; exit 1
