#!/usr/bin/env python3
"""One-time import for Harbor Code. Quit both apps first. Requires only Python 3.9+."""

from contextlib import closing
from datetime import datetime, timezone
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile


DB = "statev2.sqlite"
V2 = "orchestration_v2_projection_"
HISTORY = {
    "projects": "projection_projects",
    "threads": V2 + "threads",
    "messages": V2 + "messages",
    "runs": V2 + "runs",
    "legacy threads": "projection_threads",
    "legacy messages": "projection_thread_messages",
}


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return result.digest()


def inventory(source):
    """Capture all inputs, including committed pages SQLite has not checkpointed yet."""
    if (source / (DB + "-journal")).exists():
        raise RuntimeError("A rollback journal is present. Close T3 Code cleanly first.")
    files = {}

    def collect(path, directory=False):
        if path.is_symlink():
            raise RuntimeError("Refusing to follow links in the source data.")
        if directory:
            for entry in path.iterdir():
                collect(entry, entry.is_dir())
        elif path.is_file():
            stat = path.stat()
            files[path.relative_to(source)] = (stat.st_ino, stat.st_ctime_ns, digest(path))
        else:
            raise RuntimeError("Expected a regular file. Check your T3 Code installation.")

    collect(source / DB)
    if (source / (DB + "-wal")).exists():
        collect(source / (DB + "-wal"))
    collect(source / "attachments", True)
    return files


def check_database(db):
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise RuntimeError("Database integrity check failed.")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise RuntimeError("Broken database references found.")
    return {
        label: db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
        for label, table in HISTORY.items()
    }


def snapshot(source, stage):
    # Using SQLite directly on the original can create -shm and -wal even in
    # read-only mode. Stage a stable file set, then let SQLite read its WAL.
    raw = stage / "raw"
    backup = stage / "backup"
    raw.mkdir()
    (backup / "attachments").mkdir(parents=True)
    before = inventory(source)
    for relative, (_, _, checksum) in before.items():
        dest = (backup if relative.parts[0] == "attachments" else raw) / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / relative, dest)
        if digest(dest) != checksum:
            raise RuntimeError("Backup verification failed. Quit T3 Code and try again.")
    if before != inventory(source):
        raise RuntimeError("T3 Code data changed during backup. Quit it and try again.")
    with closing(sqlite3.connect(raw / DB)) as src:
        counts = check_database(src)
        with closing(sqlite3.connect(backup / DB)) as out:
            src.backup(out)
            if check_database(out) != counts:
                raise RuntimeError("Backup counts did not match.")
    return counts


def retire_work(db):
    # ProjectionStore.getRecoveryThreadIds reads both indexed columns and JSON.
    # Keep history while closing work the new server would otherwise start.
    version = db.execute("SELECT max(migration_id) FROM effect_sql_migrations").fetchone()[0]
    if not 119 <= version <= 149:
        raise RuntimeError("Unreviewed T3 database version. Only the backup was created.")
    clear = {
        "agent_feedback", "layout_command_approvals", "peer_environment_links",
        "cluster_messages", "cluster_replies", "cluster_runners", "cluster_locks",
        "pending_settle_scripts", "projection_thread_sessions", "provider_session_runtime",
        "orchestration_v2_effect_outbox", "orchestration_v2_thread_launch_workflows",
        V2 + "provider_session_bindings", V2 + "provider_sessions",
    }
    db.execute("PRAGMA secure_delete=ON")
    for (table,) in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall():
        if table in clear or table.startswith(("auth_", "workflow_", "scheduled_task", "issue_tracker_")):
            db.execute('DELETE FROM "' + table.replace('"', '""') + '"')

    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    params = {"now": now}
    stopped = 0
    for table in ("runs", "run_attempts", "provider_turns", "nodes", "subagents", "turn_items"):
        completion = "" if table in ("run_attempts", "turn_items") else "completed_at = :now,"
        result = db.execute(f"""
            UPDATE {V2}{table} SET status = 'interrupted', {completion}
              payload_json = json_set(payload_json, '$.status', 'interrupted', '$.completedAt', :now)
            WHERE status IN ('queued','pending','preparing','starting','running','waiting')
        """, params)
        if table == "runs":
            stopped = result.rowcount

    # As in migrate-dev-db.ts, the checkout paths still refer to the original
    # workspaces. Leave automatic pulls, settle scripts and PR watchers off.
    db.execute("""
        UPDATE projection_projects SET auto_pull = 0, scripts_json = (
          SELECT json_group_array(json_remove(script.value, '$.runOnSettle'))
          FROM json_each(scripts_json) AS script)
    """)
    db.execute(f"""
        UPDATE {V2}threads SET payload_json = json_set(payload_json, '$.pullRequests', json((
          SELECT json_group_array(json_remove(link.value, '$.watch'))
          FROM json_each(payload_json, '$.pullRequests') AS link)))
        WHERE json_type(payload_json, '$.pullRequests') = 'array'
    """)
    db.execute(f"""
        UPDATE {V2}threads SET payload_json = json_remove(payload_json, '$.guestShare',
          '$.handoff', '$.limitRecovery', '$.titleRegeneration', '$.rollbackRequestId')
    """)
    # A child forked from a node can wake its parent on first boot. Keep the
    # lineage and transcript but detach that recovery link in the imported copy.
    db.execute(f"""
        UPDATE {V2}threads SET payload_json = json_set(payload_json, '$.forkedFrom', NULL)
        WHERE json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
    """)
    db.execute(f"""
        UPDATE {V2}runs SET payload_json = json_remove(payload_json, '$.delegatedCompletion',
            '$.queuePosition', '$.queueHeld', '$.steerWhenReadyRunId', '$.workspacePreparation')
        WHERE json_type(payload_json, '$.delegatedCompletion') IS NOT NULL OR status = 'interrupted'
    """)
    db.execute(f"""
        UPDATE {V2}subagents SET completion_delivery_state = 'disposed',
          payload_json = json_set(json_remove(payload_json, '$.parked', '$.remoteChild'),
            '$.completionDelivery', json('{{"state":"disposed","observedByRunId":null}}'))
    """)
    db.execute(f"""
        UPDATE {V2}provider_threads SET provider_session_id = NULL,
          status = CASE WHEN status IN ('idle','active') THEN 'not_loaded' ELSE status END,
          payload_json = json_set(payload_json, '$.providerSessionId', NULL,
            '$.pendingBackgroundTasks', json('[]'), '$.status',
            CASE WHEN status IN ('idle','active') THEN 'not_loaded' ELSE status END)
    """)
    db.execute(f"""
        UPDATE {V2}runtime_requests SET status = 'cancelled', resolved_at = :now,
          payload_json = json_set(payload_json, '$.status', 'cancelled', '$.resolvedAt', :now)
        WHERE status = 'pending'
    """, params)
    db.execute(f"""
        UPDATE {V2}turn_items SET payload_json = json_remove(payload_json, '$.failure.resetAt')
        WHERE type = 'error' AND json_extract(payload_json, '$.failure.class') = 'usage_limit'
    """)
    db.execute(f"""
        UPDATE {V2}provider_turns SET payload_json = json_remove(payload_json, '$.tokenUsage.promptCacheExpiresAt')
        WHERE json_type(payload_json, '$.tokenUsage.promptCacheExpiresAt') IS NOT NULL
    """)
    for table in ("messages", "turn_items"):
        flag = "streaming = 0," if table == "messages" else ""
        db.execute(f"""
            UPDATE {V2}{table} SET {flag} payload_json = json_set(payload_json, '$.streaming', json('false'))
            WHERE json_extract(payload_json, '$.streaming') = 1
        """)
    return stopped


def migrate(source, base):
    target = base / "userdata"
    backups = base / "Backups"
    if os.path.lexists(target):
        raise RuntimeError("Harbor Code already has data. Nothing was overwritten.")
    if base.is_symlink() or backups.is_symlink() or not (source / DB).is_file():
        raise RuntimeError("Check the source database and destination folders.")
    backups.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=base) as temporary:
        stage = Path(temporary)
        counts = snapshot(source, stage)
        backup = backups / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
        (stage / "backup").rename(backup)
        print(f"Verified backup at {backup}")
        new = stage / "userdata"
        shutil.copytree(backup, new)
        files = 0
        for item in (backup / "attachments").rglob("*"):
            if item.is_file():
                if digest(item) != digest(new / item.relative_to(backup)):
                    raise RuntimeError("Imported attachment did not match the backup.")
                files += 1
        with closing(sqlite3.connect(new / DB)) as db:
            with db:
                stopped = retire_work(db)
            if check_database(db) != counts:
                raise RuntimeError("Imported history counts did not match the backup.")
        if os.path.lexists(target):
            raise RuntimeError("Harbor Code started during import. Nothing was overwritten.")
        new.rename(target)
        print("Imported", ", ".join(f"{n} {key}" for key, n in counts.items()))
        print(f"Verified {files} attachments. Interrupted {stopped} unfinished runs.")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        migrate(Path.home() / ".t3/userdata", Path.home() / "Library/Application Support/Harbor Code")
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, sqlite3.Error) as error:
        sys.exit(f"Import stopped ({type(error).__name__}). Check disk space and close both apps.")
