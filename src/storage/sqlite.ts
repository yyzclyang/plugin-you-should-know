import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { YskError } from "../config";
import initial from "./migrations/001-initial.sql" with { type: "text" };

const migrations = [initial];
const schemaVersion = migrations.length;

export function openState(dir: string, opts: { busyMs?: number } = {}): Database {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dir, "state.sqlite3"), { create: true, strict: true });
  db.exec(`PRAGMA busy_timeout = ${opts.busyMs ?? 50}`);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");

  const versionOf = () => (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (versionOf() > schemaVersion) {
    db.close();
    throw new YskError("storage", "本地数据库来自更新版本的 ysk，请先升级");
  }
  if (versionOf() < schemaVersion) {
    try {
      tx(db, () => {
        for (let v = versionOf(); v < schemaVersion; v++) db.exec(migrations[v]!);
        db.exec(`PRAGMA user_version = ${schemaVersion}`);
      });
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return db;
}

const depth = new WeakMap<Database, number>();

export function tx<T>(db: Database, fn: () => T): T {
  const level = (depth.get(db) ?? 0) + 1;
  depth.set(db, level);
  try {
    db.exec(level === 1 ? "BEGIN IMMEDIATE" : `SAVEPOINT sp${level}`);
    const out = fn();
    db.exec(level === 1 ? "COMMIT" : `RELEASE SAVEPOINT sp${level}`);
    return out;
  } catch (error) {
    try {
      db.exec(level === 1 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT sp${level}`);
    } catch {
      /* 事务已结束 */
    }
    if (error instanceof YskError) throw error;
    throw new YskError("storage", `本地状态库操作失败：${(error as Error).message}`);
  } finally {
    depth.set(db, level - 1);
  }
}
