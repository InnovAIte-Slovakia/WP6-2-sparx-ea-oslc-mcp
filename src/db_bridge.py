#!/usr/bin/env python3
"""
EA MCP SQL Server bridge using pyodbc with NTLM (Windows Integrated Auth).
Called by ea-mcp db-client.ts as a child process.

Usage:
  python3 db_bridge.py          # request JSON is read from STDIN

The payload arrives on STDIN, not argv, because it carries the DB password and argv
is world-readable in the process list (`ps aux`, Task Manager).

Input JSON:
  {
    "server": "sql.example.local",
    "port": 1433,
    "database": "EA_MODEL",
    "user": "DOMAIN\\ea-reader",
    "password": "secret",
    "driver": "FreeTDS",            # optional; ODBC driver name (Windows: "SQL Server")
    "query": "SELECT ...",
    "params": []
  }

Output JSON:
  { "ok": true, "rows": [...], "columns": [...] }
  or
  { "ok": false, "error": "..." }
"""

import os
import sys
import json
import pyodbc


def odbc_value(value):
    """An ODBC connection-string value in braces, a closing brace doubled. A user's password goes
    in here: unbraced, "x;Trusted_Connection=yes" would add a keyword of its own."""
    return "{" + str(value).replace("}", "}}") + "}"


def build_conn_str(server, port, database, user, password, driver):
    """ODBC connection string for the requested driver.

    FreeTDS (Linux/Docker) and the native Windows "SQL Server" driver disagree on two
    points: FreeTDS takes a separate PORT keyword and understands TDS_Version, while the
    native driver wants host,port in SERVER= and rejects unknown keywords.
    """
    is_freetds = "freetds" in driver.lower()
    target = f"SERVER={server};PORT={port};" if is_freetds else f"SERVER={server},{port};"
    tds = f"TDS_Version={os.environ.get('EA_DB_TDS_VERSION', '8.0')};" if is_freetds else ""
    # NTLM domain auth (user = DOMAIN\username), else Windows Integrated Auth
    auth = f"UID={odbc_value(user)};PWD={odbc_value(password)};" if (user and password) else "Trusted_Connection=yes;"
    return f"DRIVER={{{driver}}};{target}DATABASE={odbc_value(database)};{auth}{tds}"


def read_request():
    """Parse the request payload from stdin, or exit with a JSON error."""
    # The payload is UTF-8 whatever the locale: text-mode stdin decodes with the locale's
    # encoding, which on Windows (cp1250) turned "Základný" into "ZĂˇkladnĂ˝" in every write.
    try:
        raw = sys.stdin.buffer.read().decode("utf-8")
    except UnicodeDecodeError as e:
        print(json.dumps({"ok": False, "error": f"Input is not UTF-8: {e}"}))
        sys.exit(1)
    if not raw.strip():
        print(json.dumps({"ok": False, "error": "No input JSON on stdin"}))
        sys.exit(1)

    try:
        inp = json.loads(raw)
    except json.JSONDecodeError as e:
        print(json.dumps({"ok": False, "error": f"Invalid JSON input: {e}"}))
        sys.exit(1)

    if not inp.get("server") or not inp.get("database") or not inp.get("query"):
        print(json.dumps({"ok": False, "error": "Missing required fields: server, database, query"}))
        sys.exit(1)

    return inp


def fetch_all_sets(cur):
    """Drain every result set, returning (columns, rows, has_results).

    Multi-statement queries (e.g. INSERT + SELECT SCOPE_IDENTITY) put the interesting
    rows in the LAST set, so keep advancing and keep whatever the final SELECT gave us.
    """
    rows, columns, has_results = [], [], False
    while True:
        if cur.description:
            columns = [col[0] for col in cur.description]
            rows = [dict(zip(columns, [str(v) if v is not None else None for v in row]))
                    for row in cur.fetchall()]
            has_results = True
        if not cur.nextset():
            break
    return columns, rows, has_results


def main():
    inp = read_request()

    try:
        conn_str = build_conn_str(
            inp["server"], inp.get("port", 1433), inp["database"],
            inp.get("user", ""), inp.get("password", ""), inp.get("driver") or "FreeTDS",
        )
        cn = pyodbc.connect(conn_str, timeout=30)
        cur = cn.cursor()

        params = inp.get("params", [])
        if params:
            cur.execute(inp["query"], params)
        else:
            cur.execute(inp["query"])

        columns, rows, has_results = fetch_all_sets(cur)

        # Always commit — covers INSERT/UPDATE/DELETE with or without SELECT
        cn.commit()

        if has_results:
            result = {"ok": True, "columns": columns, "rows": rows, "rowCount": len(rows)}
        else:
            result = {"ok": True, "rowsAffected": cur.rowcount, "rows": [], "columns": []}

        cn.close()
        print(json.dumps(result))

    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
