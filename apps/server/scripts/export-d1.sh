#!/usr/bin/env bash
# Export a deployed LitScout's D1 database and OAUTH_KV for `server.js import`.
# Read-only on Cloudflare. Run from the repository after `pnpm install`.
#
#   LITSCOUT_D1=litscout-db LITSCOUT_KV_ID=<oauth-kv-id> \
#     apps/server/scripts/export-d1.sh DIR
#
# Or pass LITSCOUT_D1_ID=<database-uuid> directly. If LITSCOUT_STATE (default:
# ~/.config/litscout/state.json) exists, missing LITSCOUT_D1_ID / LITSCOUT_KV_ID
# values are read from it ONLY when neither a different LITSCOUT_D1 name nor a
# different LITSCOUT_D1_ID was explicitly specified. When both
# CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are set, data.sql uses the
# Cloudflare D1 /export API; otherwise it paginates plain tables through
# `cf d1 query`.
#
# DIR is created mode 700 and gets schema.json, tables.txt, data.sql, kv.json
# and counts-remote.json, each mode 600.
set -euo pipefail
DIR=${1:?usage: export-d1.sh DIR}
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
CF=${CF:-$REPO/node_modules/.bin/cf}
STATE_FILE=${LITSCOUT_STATE:-$HOME/.config/litscout/state.json}
API_BASE=${CLOUDFLARE_API_BASE:-https://api.cloudflare.com}

if [ -f "$STATE_FILE" ]; then
  STATE_NAME=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("name",""))' "$STATE_FILE")
  STATE_DB_ID=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("databaseId",""))' "$STATE_FILE")
  STATE_KV_ID=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("namespaceId",""))' "$STATE_FILE")
  STATE_DB_NAME=${STATE_NAME:+${STATE_NAME}-db}
  STATE_MATCHES=1
  if [ -n "${LITSCOUT_D1:-}" ] && [ "$LITSCOUT_D1" != "$STATE_DB_NAME" ]; then
    STATE_MATCHES=0
  fi
  if [ -n "${LITSCOUT_D1_ID:-}" ] && [ -n "$STATE_DB_ID" ] && [ "$LITSCOUT_D1_ID" != "$STATE_DB_ID" ]; then
    STATE_MATCHES=0
  fi
  if [ "$STATE_MATCHES" -eq 1 ]; then
    if [ -z "${LITSCOUT_D1_ID:-}" ] && [ -n "$STATE_DB_ID" ]; then
      LITSCOUT_D1_ID="$STATE_DB_ID"
    fi
    if [ -z "${LITSCOUT_D1:-}" ] && [ -n "$STATE_DB_NAME" ]; then
      LITSCOUT_D1="$STATE_DB_NAME"
    fi
    if [ -z "${LITSCOUT_KV_ID:-}" ] && [ -n "$STATE_KV_ID" ]; then
      LITSCOUT_KV_ID="$STATE_KV_ID"
    fi
  fi
fi

if [ -z "${LITSCOUT_D1_ID:-}" ]; then
  : "${LITSCOUT_D1:?set LITSCOUT_D1_ID (UUID) or LITSCOUT_D1 (database name)}"
  LITSCOUT_D1_ID=$(python3 -I - "$CF" "$LITSCOUT_D1" <<'PY'
import json, subprocess, sys
cf, name = sys.argv[1:]
PER_PAGE = 100
for page in range(1, 51):
    cmd = [cf, "d1", "list", "--name", name, "--per-page", str(PER_PAGE)]
    if page > 1:
        cmd.extend(["--page", str(page)])
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    data = json.loads(proc.stdout)
    rows = data["result"] if isinstance(data, dict) and isinstance(data.get("result"), list) else data
    match = next((r["uuid"] for r in rows if r.get("name") == name), "")
    if match:
        print(match)
        break
    if len(rows) < PER_PAGE:
        break
PY
)
fi
: "${LITSCOUT_D1_ID:?could not resolve D1 database UUID; set LITSCOUT_D1_ID}"
: "${LITSCOUT_KV_ID:?set LITSCOUT_KV_ID to the OAUTH_KV namespace ID}"

umask 077
mkdir -p "$DIR"
d1_query() { "$CF" d1 query "$LITSCOUT_D1_ID" --sql "$1"; }

d1_query "SELECT type, name, sql FROM sqlite_master ORDER BY rowid" \
  > "$DIR/schema.json"
# Plain tables only: not virtual tables, their FTS shadow tables or internal tables.
python3 -I - "$DIR/schema.json" > "$DIR/tables.txt" <<'PY'
import json, re, sys
raw = json.load(open(sys.argv[1]))
items = raw["result"] if isinstance(raw, dict) and isinstance(raw.get("result"), list) else raw
rows = items[0]["results"]
virtual = {r["name"] for r in rows if r["type"] == "table"
           and re.match(r"\s*CREATE\s+VIRTUAL", r["sql"] or "", re.I)}
shadow = re.compile(r"_(data|idx|content|docsize|config)")
for r in rows:
    name = r["name"]
    if r["type"] != "table" or not r["sql"] or name in virtual:
        continue
    if name.startswith(("sqlite_", "_cf_")):
        continue
    if any(name.startswith(v + "_") and shadow.fullmatch(name[len(v):]) for v in virtual):
        continue
    print(name)
PY

# Export plain table rows as INSERT statements, leaving out generated columns
# so `server.js import` recreates them. Use Cloudflare's async D1 /export API
# when CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are provided; otherwise
# paginate each plain table through `cf d1 query` (works with `cf auth login`).
if [ -n "${CLOUDFLARE_API_TOKEN:-}" ] && [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  python3 -I - "$DIR/tables.txt" "$DIR/data.sql" "$LITSCOUT_D1_ID" "$API_BASE" <<'PY'
import json, os, sys, time, urllib.request
tables_file, out_file, db_id, api_base = sys.argv[1:]
tables = [line.strip() for line in open(tables_file) if line.strip()]
account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
token = os.environ["CLOUDFLARE_API_TOKEN"]
url = f"{api_base.rstrip('/')}/client/v4/accounts/{account}/d1/database/{db_id}/export"
headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
body = {"output_format": "polling", "dump_options": {"no_schema": True, "tables": tables}}
bookmark = None
signed_url = None
for _ in range(120):
    payload = dict(body, **({"current_bookmark": bookmark} if bookmark else {}))
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=60) as resp:
        res = json.load(resp)["result"]
    if res.get("status") == "complete" and res.get("result", {}).get("signed_url"):
        signed_url = res["result"]["signed_url"]
        break
    bookmark = res.get("at_bookmark") or bookmark
    time.sleep(2)
if not signed_url:
    raise SystemExit("D1 export did not complete in time")
with urllib.request.urlopen(signed_url, timeout=120) as resp, open(out_file, "wb") as out:
    out.write(resp.read())
PY
else
  python3 -I - "$DIR/tables.txt" "$DIR/data.sql" "$CF" "$LITSCOUT_D1_ID" <<'PY'
import json, subprocess, sys
tables_file, out_file, cf, db_id = sys.argv[1:]
tables = [line.strip() for line in open(tables_file) if line.strip()]

def query(sql):
    proc = subprocess.run([cf, "d1", "query", db_id, "--sql", sql],
                          capture_output=True, text=True, check=True)
    raw = json.loads(proc.stdout)
    items = raw["result"] if isinstance(raw, dict) and isinstance(raw.get("result"), list) else raw
    return items[0]["results"]

def sql_ident(name):
    return '"' + name.replace('"', '""') + '"'

def sql_literal(val):
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "1" if val else "0"
    if isinstance(val, (int, float)):
        return repr(val)
    if isinstance(val, list):
        return "X'" + bytes(val).hex() + "'"
    return "'" + str(val).replace("'", "''") + "'"

PAGE = 500
with open(out_file, "w", encoding="utf-8") as out:
    for table in tables:
        info = query(f"PRAGMA table_xinfo({sql_ident(table)})")
        cols = [c["name"] for c in info if c.get("hidden", 0) == 0]
        if not cols:
            continue
        col_list = ",".join(sql_ident(c) for c in cols)
        # Check if table has rowid for stable keyset pagination; fall back to OFFSET for WITHOUT ROWID.
        has_rowid = True
        try:
            query(f"SELECT _rowid_ FROM {sql_ident(table)} LIMIT 1")
        except subprocess.CalledProcessError:
            has_rowid = False
        if has_rowid:
            last_id = None
            while True:
                where = f" WHERE _rowid_ > {last_id}" if last_id is not None else ""
                rows = query(
                    f"SELECT _rowid_ AS __export_rowid, {col_list} FROM {sql_ident(table)}{where} ORDER BY _rowid_ LIMIT {PAGE}"
                )
                if not rows:
                    break
                for row in rows:
                    vals = ",".join(sql_literal(row.get(c)) for c in cols)
                    out.write(f"INSERT INTO {sql_ident(table)} ({col_list}) VALUES ({vals});\n")
                last_id = rows[-1]["__export_rowid"]
                if len(rows) < PAGE:
                    break
        else:
            offset = 0
            while True:
                rows = query(
                    f"SELECT {col_list} FROM {sql_ident(table)} LIMIT {PAGE} OFFSET {offset}"
                )
                if not rows:
                    break
                for row in rows:
                    vals = ",".join(sql_literal(row.get(c)) for c in cols)
                    out.write(f"INSERT INTO {sql_ident(table)} ({col_list}) VALUES ({vals});\n")
                offset += len(rows)
                if len(rows) < PAGE:
                    break
PY
fi

SQL=""
while read -r table; do SQL+="SELECT '$table' AS t, count(*) AS n FROM \"$table\";"; done < "$DIR/tables.txt"
d1_query "$SQL" > "$DIR/counts-remote.json"

# Paginate all KV keys using result_info.cursor (emitted on stderr by cf, or in
# stdout envelope) before reading each key's value as text.
python3 -I - "$DIR/kv-keys.json" "$DIR/kv.json" "$CF" "$LITSCOUT_KV_ID" <<'PY'
import json, subprocess, sys
keys_file, out_file, cf, ns_id = sys.argv[1:]

def extract_cursor(stdout_raw, stderr_text):
    if isinstance(stdout_raw, dict):
        info = stdout_raw.get("result_info")
        if isinstance(info, dict) and info.get("cursor"):
            return str(info["cursor"])
    for line in stderr_text.splitlines():
        prefix = "result_info:"
        if line.startswith(prefix):
            try:
                info = json.loads(line[len(prefix):].strip())
                if isinstance(info, dict) and info.get("cursor"):
                    return str(info["cursor"])
            except json.JSONDecodeError:
                pass
    return ""

all_keys = []
seen_cursors = set()
cursor = ""
for _ in range(1000):
    cmd = [cf, "kv", "keys", "list", "--namespace-id", ns_id, "--limit", "1000"]
    if cursor:
        cmd.extend(["--cursor", cursor])
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    raw = json.loads(proc.stdout)
    page_keys = raw["result"] if isinstance(raw, dict) and isinstance(raw.get("result"), list) else raw
    all_keys.extend(page_keys)
    next_cursor = extract_cursor(raw, proc.stderr)
    if not next_cursor or next_cursor in seen_cursors:
        break
    seen_cursors.add(next_cursor)
    cursor = next_cursor

with open(keys_file, "w", encoding="utf-8") as fh:
    json.dump(all_keys, fh)

entries = []
for key in all_keys:
    value = subprocess.run(
        [cf, "kv", "keys", "get", key["name"], "--namespace-id", ns_id, "--text"],
        capture_output=True, text=True, check=True).stdout
    entry = {"name": key["name"], "value": value}
    if key.get("expiration"):
        entry["expiration"] = key["expiration"]
    if key.get("metadata") is not None:
        entry["metadata"] = key["metadata"]
    entries.append(entry)
with open(out_file, "w", encoding="utf-8") as fh:
    json.dump(entries, fh)
PY

echo "tables=$(wc -l < "$DIR/tables.txt" | tr -d ' ')" \
  "rows=$(grep -c '^INSERT' "$DIR/data.sql")" \
  "kv=$(python3 -I -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$DIR/kv.json")"
