#!/usr/bin/env python3
"""You Should Know — Codex 命令钩子与后台只读观察者（零第三方依赖，兼容 Python 3.9+）。"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import unicodedata
from contextlib import contextmanager
from typing import Any, Dict, Iterator, List, Optional, Tuple

# ---------- 常量 ----------

SCRIPT_DIR = os.path.dirname(os.path.realpath(__file__))
PROMPT_FILE = os.path.join(SCRIPT_DIR, "prompt.md")

DATA_ROOT = os.environ.get("YSK_DATA_DIR") or os.path.join(
    os.path.expanduser("~"), ".local", "share", "you-should-know"
)
DATA_ROOT = DATA_ROOT.rstrip("/") or "/"
GLOBAL_FILE = os.path.join(DATA_ROOT, "global.json")
PROJECTS_DIR = os.path.join(DATA_ROOT, "projects")
SESSIONS_DIR = os.path.join(DATA_ROOT, "codex-sessions")
LOCK_DIR = os.path.join(DATA_ROOT, ".lock")

MAX_MEMORIES = 30
MAX_MEMORY_CHARS = 100
MAX_HISTORY = 30
MAX_INTERESTS = 50
RUN_TIMEOUT_SEC = 120
FORK_TIMEOUT_SEC = int(os.environ.get("YSK_FORK_TIMEOUT_SEC", "90") or "90")
FORGET_TTL_SEC = 300
SEEN_TTL_SEC = 30 * 24 * 60 * 60
STALE_SESSION_SEC = 24 * 60 * 60

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
CTRL_SINGLE_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
CTRL_MULTI_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")

SECRET_PATTERNS = [
    re.compile(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b", re.IGNORECASE),
    re.compile(
        r"""\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd)\s*[:=]\s*['"]?[A-Za-z0-9/_+=.-]{12,}""",
        re.IGNORECASE,
    ),
]
LOCAL_PATH_RE = re.compile(r"(?:/Users/|/home/|/private/|/var/|/tmp/|~/|[A-Za-z]:\\)")
FORBIDDEN_EVENT_RE = re.compile(
    r'"type"\s*:\s*"(?:command_execution|mcp_tool_call|collab_tool_call|web_search|file_change|function_call|custom_tool_call|tool_call|permission_request)"'
)

SHORTCUT_BEGIN = "# >>> ysk-shortcuts >>>"
SHORTCUT_END = "# <<< ysk-shortcuts <<<"
SHORTCUT_MANAGED_LINES = {
    "",
    "[tui.keymap.chat]",
    'open_presets = "alt+y"',
    "[tui.presets]",
    '"1" = "ysk 1"',
    '"2" = "ysk 2"',
    '"3" = "ysk 3"',
    '"4" = "ysk 4"',
    '"5" = "ysk 5"',
    '"6" = "ysk 6"',
    '"0" = "ysk 0"',
}


class StorageError(Exception):
    """本地安全读写或数据损坏异常。"""


# ---------- 基础工具函数 ----------


def now_sec() -> int:
    return int(time.time())


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso_ts(s: str) -> Optional[float]:
    if not isinstance(s, str) or not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return datetime.datetime.fromisoformat(s).timestamp()
    except ValueError:
        return None


def sha256_str(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def strip_control(text: str, allow_newlines: bool = False) -> str:
    s = ANSI_RE.sub("", text)
    if allow_newlines:
        s = s.replace("\r\n", "\n").replace("\r", "\n")
        s = CTRL_MULTI_RE.sub("", s)
    else:
        s = CTRL_SINGLE_RE.sub(" ", s)
        s = re.sub(r"\s+", " ", s)
    return s.strip()


def contains_sensitive(text: str) -> bool:
    return any(p.search(text) for p in SECRET_PATTERNS)


def is_safe_for_global(text: str) -> bool:
    if not text or contains_sensitive(text):
        return False
    if LOCAL_PATH_RE.search(text):
        return False
    return True


def normalize_topic(topic: str) -> str:
    """统一大小写并移除所有空白、标点与符号，与 Claude Code 端保持一致。"""
    cleaned = strip_control(topic, False).lower()
    out: List[str] = []
    for ch in cleaned:
        if ch.isspace():
            continue
        cat = unicodedata.category(ch)
        if cat and cat[0] in ("P", "S", "Z"):
            continue
        out.append(ch)
    return "".join(out)


def truncate_chars(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit]


def emit_json(obj: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def emit_stop_msg(msg: str) -> None:
    emit_json({"continue": False, "systemMessage": msg})


def emit_sys_msg(msg: str) -> None:
    emit_json({"systemMessage": msg})


def emit_additional_ctx(ctx: str) -> None:
    emit_json(
        {
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": ctx,
            }
        }
    )


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


# ---------- Git 项目识别 ----------


def resolve_project(cwd: str) -> Optional[Tuple[str, str, str]]:
    """根据工作目录解析 Git 公共目录物理路径并返回 (project_id, project_name, phys_dir)。"""
    if not cwd or not shutil.which("git"):
        return None
    common = ""
    for args in (
        ["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        ["git", "-C", cwd, "rev-parse", "--git-common-dir"],
    ):
        try:
            r = subprocess.run(args, capture_output=True, text=True, timeout=5)
            if r.returncode == 0 and r.stdout.strip():
                common = r.stdout.strip()
                break
        except Exception:
            continue
    if not common:
        return None
    abs_dir = common if os.path.isabs(common) else os.path.join(cwd, common)
    if not os.path.isdir(abs_dir):
        return None
    phys = os.path.realpath(abs_dir)
    base = os.path.basename(phys)
    name = os.path.basename(os.path.dirname(phys)) if base == ".git" else base
    return sha256_str(phys), (name or "repository"), phys


# ---------- 安全存储、共享短时写锁与原子写 ----------


def check_path_safety(target: str) -> None:
    uid = os.getuid()
    if os.path.islink(DATA_ROOT):
        raise StorageError("数据根目录是符号链接，已拒绝访问")
    if os.path.exists(DATA_ROOT):
        if os.lstat(DATA_ROOT).st_uid != uid:
            raise StorageError("数据目录所有者不匹配，已拒绝访问")
    parent = os.path.dirname(target)
    if os.path.islink(parent) or os.path.islink(target):
        raise StorageError("目标路径包含符号链接，已拒绝读写")
    if os.path.exists(target):
        if os.lstat(target).st_uid != uid:
            raise StorageError("目标文件所有者不匹配，已拒绝读写")


def ensure_dirs() -> None:
    for d in (DATA_ROOT, PROJECTS_DIR, SESSIONS_DIR):
        if os.path.islink(d):
            raise StorageError("存储目录包含符号链接，已拒绝写入")
    old_umask = os.umask(0o077)
    try:
        for d in (DATA_ROOT, PROJECTS_DIR, SESSIONS_DIR):
            os.makedirs(d, mode=0o700, exist_ok=True)
            os.chmod(d, 0o700)
    except OSError as exc:
        raise StorageError(f"无法创建数据目录：{exc}")
    finally:
        os.umask(old_umask)
    check_path_safety(DATA_ROOT)


@contextmanager
def write_lock() -> Iterator[None]:
    """与 Claude Code 端共用的 .lock 目录短时写锁，支持死进程陈旧锁回收。"""
    ensure_dirs()
    acquired = False
    for _ in range(80):
        try:
            os.mkdir(LOCK_DIR, 0o700)
            owner_file = os.path.join(LOCK_DIR, "owner")
            fd = os.open(owner_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, f"pid={os.getpid()} ts={now_sec()} client=codex\n".encode("utf-8"))
            finally:
                os.close(fd)
            acquired = True
            break
        except FileExistsError:
            owner_file = os.path.join(LOCK_DIR, "owner")
            try:
                if os.path.isfile(owner_file):
                    text = open(owner_file, "r", encoding="utf-8", errors="ignore").read()
                    m_ts = re.search(r"ts=(\d+)", text)
                    m_pid = re.search(r"pid=(\d+)", text)
                    old_ts = int(m_ts.group(1)) if m_ts else 0
                    old_pid = int(m_pid.group(1)) if m_pid else 0
                    if now_sec() - old_ts > 15 and not pid_alive(old_pid):
                        shutil.rmtree(LOCK_DIR, ignore_errors=True)
                        continue
            except OSError:
                pass
            time.sleep(0.05)
        except OSError as exc:
            raise StorageError(f"获取共享写锁失败：{exc}")
    if not acquired:
        raise StorageError("获取共享写锁超时")
    try:
        yield
    finally:
        shutil.rmtree(LOCK_DIR, ignore_errors=True)


def atomic_write_json(target: str, obj: Dict[str, Any]) -> None:
    check_path_safety(target)
    parent = os.path.dirname(target)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    os.chmod(parent, 0o700)
    tmp = os.path.join(parent, f".tmp.{os.path.basename(target)}.{os.getpid()}.{now_sec()}")
    if os.path.islink(tmp):
        raise StorageError("临时路径是符号链接，已拒绝写入")
    data = (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    except Exception:
        os.close(fd)
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise StorageError("写入临时文件失败")
    os.close(fd)
    os.chmod(tmp, 0o600)
    try:
        os.replace(tmp, target)
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise StorageError(f"原子替换文件失败：{exc}")


def project_file_path(pid: str) -> str:
    return os.path.join(PROJECTS_DIR, f"{pid}.json")


def session_file_path(pid: str, sid: str) -> str:
    return os.path.join(SESSIONS_DIR, f"{pid}__{sha256_str(sid)[:24]}.json")


def default_global() -> Dict[str, Any]:
    return {"version": 1, "known": [], "interests": []}


def default_project(pname: str = "") -> Dict[str, Any]:
    return {
        "version": 1,
        "projectName": pname,
        "enabled": {"claude": False, "codex": False},
        "toggleEpoch": {"claude": 0, "codex": 0},
        "known": [],
        "seen": [],
        "memories": [],
    }


def default_session(sid: str) -> Dict[str, Any]:
    return {
        "version": 1,
        "sessionId": sid,
        "completedTurns": 0,
        "totalAnswers": 0,
        "seenTurnIds": [],
        "running": False,
        "runId": 0,
        "runPid": 0,
        "runStartedAt": 0,
        "nextReminderId": 1,
        "activeReminder": None,
        "pendingReminder": None,
        "history": [],
        "lastStatus": {"kind": "idle", "reason": "尚未触发检查", "at": ""},
        "lastMemoryList": [],
        "lastMemoryProjectId": None,
        "pendingForget": None,
    }


def read_global() -> Dict[str, Any]:
    check_path_safety(GLOBAL_FILE)
    if not os.path.exists(GLOBAL_FILE):
        return default_global()
    try:
        raw = json.loads(open(GLOBAL_FILE, "r", encoding="utf-8").read())
    except Exception:
        raise StorageError("global.json 已损坏（已保留原文件未覆盖）")
    if not isinstance(raw, dict) or raw.get("version", 1) != 1:
        raise StorageError("global.json 格式或版本不受支持（已保留原文件未覆盖）")
    return {
        "version": 1,
        "known": [x for x in raw.get("known", []) if isinstance(x, str)],
        "interests": [x for x in raw.get("interests", []) if isinstance(x, str)],
    }


def read_project(pid: str, pname: str = "") -> Dict[str, Any]:
    pfile = project_file_path(pid)
    check_path_safety(pfile)
    if not os.path.exists(pfile):
        return default_project(pname)
    try:
        raw = json.loads(open(pfile, "r", encoding="utf-8").read())
    except Exception:
        raise StorageError("项目记忆文件已损坏（已保留原文件未覆盖）")
    if not isinstance(raw, dict) or raw.get("version", 1) != 1:
        raise StorageError("项目记忆文件格式或版本不受支持（已保留原文件未覆盖）")
    enabled = raw.get("enabled") if isinstance(raw.get("enabled"), dict) else {}
    epoch = raw.get("toggleEpoch") if isinstance(raw.get("toggleEpoch"), dict) else {}
    seen = [
        {"topic": x["topic"], "at": x["at"]}
        for x in raw.get("seen", [])
        if isinstance(x, dict) and isinstance(x.get("topic"), str) and isinstance(x.get("at"), str)
    ]
    stored_name = raw.get("projectName")
    return {
        "version": 1,
        "projectName": stored_name if isinstance(stored_name, str) and stored_name else pname,
        "enabled": {
            "claude": bool(enabled.get("claude", False)),
            "codex": bool(enabled.get("codex", False)),
        },
        "toggleEpoch": {
            "claude": int(epoch.get("claude", 0)) if isinstance(epoch.get("claude"), int) else 0,
            "codex": int(epoch.get("codex", 0)) if isinstance(epoch.get("codex"), int) else 0,
        },
        "known": [x for x in raw.get("known", []) if isinstance(x, str)],
        "seen": seen,
        "memories": [x for x in raw.get("memories", []) if isinstance(x, str)],
    }


def read_session(sfile: str, sid: str) -> Dict[str, Any]:
    if not sfile or not os.path.exists(sfile) or os.path.islink(sfile):
        return default_session(sid)
    try:
        raw = json.loads(open(sfile, "r", encoding="utf-8").read())
        if isinstance(raw, dict):
            base = default_session(sid)
            base.update(raw)
            return base
    except Exception:
        pass
    return default_session(sid)


def prune_seen(seen: List[Dict[str, str]], now_ts: Optional[float] = None) -> List[Dict[str, str]]:
    cur = time.time() if now_ts is None else now_ts
    res: List[Dict[str, str]] = []
    for entry in seen:
        ts = parse_iso_ts(entry.get("at", ""))
        if ts is not None and (cur - ts) <= SEEN_TTL_SEC:
            res.append(entry)
    return res


def is_worker_alive(sdata: Dict[str, Any]) -> bool:
    if not sdata.get("running"):
        return False
    started = int(sdata.get("runStartedAt") or 0)
    if now_sec() - started >= RUN_TIMEOUT_SEC:
        return False
    wpid = int(sdata.get("runPid") or 0)
    if wpid > 0 and not pid_alive(wpid):
        return False
    return True


def format_reminder_card(rem: Dict[str, Any]) -> str:
    icon = "⚑ 注意" if rem.get("tag") == "alert" else "💡 你应该知道"
    title = rem.get("title", "")
    body = rem.get("body", "")
    detail = rem.get("detail", "")
    if rem.get("expanded"):
        return (
            f"{icon} · {title}\n\n{body}\n\n{detail}\n\n"
            "ysk 1 收起　ysk 2 已知　ysk 3 讨论　ysk 4 有帮助　ysk 5 没帮助　ysk 6 判断错误　ysk 0 关闭"
        )
    return f"{icon} · {title}\n\n{body}\n\nysk 1 展开　ysk 2 已知　ysk 3 讨论　ysk 0 关闭"


# ---------- 响应解析与校验 ----------


def parse_observation_response(raw_text: str) -> Tuple[bool, Any]:
    trimmed = raw_text.strip()
    m = re.match(r"^```(?:json)?\s*\n?([\s\S]*?)\n?```$", trimmed, re.IGNORECASE)
    candidate = (m.group(1) or "").strip() if m else trimmed
    try:
        parsed = json.loads(candidate)
    except Exception:
        return False, "分叉返回内容不是合法的观察 JSON"
    if not isinstance(parsed, dict) or not isinstance(parsed.get("show"), bool):
        return False, "分叉返回 JSON 缺少布尔字段 show"

    reminder: Optional[Dict[str, Any]] = None
    reminder_skip: Optional[str] = None
    if parsed["show"] is True:
        tag = parsed.get("tag")
        topic = strip_control(parsed["topic"], False) if isinstance(parsed.get("topic"), str) else ""
        title = strip_control(parsed["title"], False) if isinstance(parsed.get("title"), str) else ""
        body = strip_control(parsed["body"], True) if isinstance(parsed.get("body"), str) else ""
        detail = strip_control(parsed["detail"], True) if isinstance(parsed.get("detail"), str) else ""
        scope = "global" if parsed.get("scope") == "global" else "project"

        if tag not in ("alert", "knowledge"):
            reminder_skip = "提醒 tag 非法，已跳过"
        elif not topic or not title or not body or not detail:
            reminder_skip = "提醒缺少必填字段，已跳过"
        elif len(topic) > 120 or len(title) > 120 or len(body) > 400 or len(detail) > 2000:
            reminder_skip = "提醒字段超长，已跳过"
        elif any(contains_sensitive(x) for x in (topic, title, body, detail)):
            reminder_skip = "提醒包含敏感内容，已丢弃"
        else:
            if scope == "global" and not is_safe_for_global(topic):
                scope = "project"
            reminder = {
                "tag": tag,
                "topic": topic,
                "scope": scope,
                "title": title,
                "body": body,
                "detail": detail,
            }

    memory: Optional[Dict[str, Any]] = None
    raw_mem = parsed.get("memory")
    if isinstance(raw_mem, dict):
        mem_text = strip_control(raw_mem["text"], False) if isinstance(raw_mem.get("text"), str) else ""
        rep = raw_mem.get("replace")
        rep_valid = rep is None or (isinstance(rep, int) and not isinstance(rep, bool) and rep >= 1)
        if mem_text and len(mem_text) <= MAX_MEMORY_CHARS and rep_valid and not contains_sensitive(mem_text):
            memory = {"text": mem_text} if rep is None else {"text": mem_text, "replace": rep}

    return True, {"reminder": reminder, "reminderSkip": reminder_skip, "memory": memory}


# ---------- 可选 Alt+Y 快捷配置 ----------


def handle_shortcuts(sub: str) -> None:
    codex_home = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
    cfg = os.path.join(codex_home, "config.toml")

    if not sub or sub == "status":
        if os.path.isfile(cfg) and SHORTCUT_BEGIN in open(cfg, "r", encoding="utf-8", errors="ignore").read():
            emit_stop_msg(f"Codex 快捷菜单（Alt+Y）已启用（配置文件：{cfg}）。输入 ysk shortcuts off 可安全撤销。")
        else:
            emit_stop_msg("Codex 快捷菜单（Alt+Y）未启用（默认不修改用户键位配置）。输入 ysk shortcuts on 可启用。")
        return

    if sub == "on":
        if os.path.islink(cfg):
            emit_stop_msg(f"配置文件是符号链接，已拒绝修改：{cfg}")
            return
        os.makedirs(os.path.dirname(cfg), exist_ok=True)
        existing = open(cfg, "r", encoding="utf-8", errors="ignore").read() if os.path.exists(cfg) else ""
        if SHORTCUT_BEGIN in existing:
            emit_stop_msg("Codex 快捷菜单（Alt+Y）已配置，无需重复写入。")
            return
        if re.search(r"^\s*(?:open_presets|\[tui\.keymap\.chat\]|\[tui\.presets\])", existing, re.MULTILINE):
            emit_stop_msg(
                f"检测到现有配置（{cfg}）已包含 open_presets 或 tui.presets 相关配置，已保留原配置未覆盖。请手动检查后再配置。"
            )
            return
        block = (
            f"\n{SHORTCUT_BEGIN}\n"
            "[tui.keymap.chat]\n"
            'open_presets = "alt+y"\n\n'
            "[tui.presets]\n"
            '"1" = "ysk 1"\n'
            '"2" = "ysk 2"\n'
            '"3" = "ysk 3"\n'
            '"4" = "ysk 4"\n'
            '"5" = "ysk 5"\n'
            '"6" = "ysk 6"\n'
            '"0" = "ysk 0"\n'
            f"{SHORTCUT_END}\n"
        )
        with open(cfg, "a", encoding="utf-8") as fh:
            fh.write(block)
        emit_stop_msg(f"已在 {cfg} 启用 Alt+Y 快捷菜单（Alt+Y 后按 0–6）。如需撤销请运行 ysk shortcuts off。")
        return

    if sub == "off":
        if not os.path.isfile(cfg):
            emit_stop_msg(f"未在 {cfg} 中找到由插件写入的 Alt+Y 快捷配置，未做修改。")
            return
        lines = open(cfg, "r", encoding="utf-8", errors="ignore").read().splitlines()
        if SHORTCUT_BEGIN not in lines:
            emit_stop_msg(f"未在 {cfg} 中找到由插件写入的 Alt+Y 快捷配置，未做修改。")
            return
        out_lines: List[str] = []
        in_block = False
        for line in lines:
            if line == SHORTCUT_BEGIN:
                in_block = True
                continue
            if line == SHORTCUT_END:
                in_block = False
                continue
            if in_block:
                if line in SHORTCUT_MANAGED_LINES:
                    continue
                out_lines.append(line)
            else:
                out_lines.append(line)
        tmp = f"{cfg}.ysk.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write("\n".join(out_lines) + ("\n" if out_lines else ""))
        os.replace(tmp, cfg)
        emit_stop_msg("已移除插件写入的 Alt+Y 快捷配置（保留用户自行修改的任何行）。")
        return

    emit_stop_msg("用法：ysk shortcuts [on|off|status]")


# ---------- 后台只读观察 Worker ----------


def spawn_worker(
    pid: str,
    pname: str,
    sid: str,
    cwd: str,
    model: str,
    transcript: str,
    run_id: int,
    covered: int,
    is_manual: bool,
    start_epoch: int,
    base_answers: int,
) -> None:
    """以独立进程组启动后台观察 worker，确保宿主钩子返回后子进程存活。"""
    cmd = [
        sys.executable,
        os.path.realpath(__file__),
        "worker",
        pid,
        pname,
        sid,
        cwd,
        model,
        transcript,
        str(run_id),
        str(covered),
        "1" if is_manual else "0",
        str(start_epoch),
        str(base_answers),
    ]
    env = dict(os.environ)
    env["YSK_OBSERVER"] = "1"
    subprocess.Popen(
        cmd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
    )


def run_worker(argv: List[str]) -> None:
    os.environ["YSK_OBSERVER"] = "1"
    if len(argv) < 11:
        return
    pid, pname, sid, cwd, model, transcript = argv[0], argv[1], argv[2], argv[3], argv[4], argv[5]
    run_id = int(argv[6])
    covered = int(argv[7])
    is_manual = argv[8] == "1"
    start_epoch = int(argv[9])
    base_answers = int(argv[10])

    sfile = session_file_path(pid, sid)
    pfile = project_file_path(pid)

    child_proc: Optional[subprocess.Popen[bytes]] = None
    tmp_files: List[str] = []

    def set_last_status(kind: str, reason: str, usage: Any = None) -> None:
        try:
            with write_lock():
                cur = read_session(sfile, sid)
                if int(cur.get("runId") or 0) == run_id:
                    cur["lastStatus"] = {"kind": kind, "reason": reason, "at": now_iso(), "usage": usage}
                    atomic_write_json(sfile, cur)
        except Exception:
            pass

    def kill_child() -> None:
        nonlocal child_proc
        if child_proc is not None and child_proc.poll() is None:
            try:
                child_proc.terminate()
                child_proc.wait(timeout=0.3)
            except Exception:
                try:
                    child_proc.kill()
                    child_proc.wait(timeout=1.0)
                except Exception:
                    pass

    try:
        # 登记真实 worker PID
        try:
            with write_lock():
                cur = read_session(sfile, sid)
                if int(cur.get("runId") or 0) == run_id:
                    cur["runPid"] = os.getpid()
                    atomic_write_json(sfile, cur)
        except Exception:
            pass

        if not sid:
            set_last_status("skipped", "缺少可信父会话编号，已跳过检查")
            return
        if not shutil.which("codex"):
            set_last_status("error", "未找到 codex 命令，无法发起分叉")
            return
        if not os.path.isfile(PROMPT_FILE):
            set_last_status("error", "缺少提示词文件 prompt.md")
            return

        # 严格核对父会话 transcript 身份，并提取当前模型与推理设置；任一环节无法确认均跳过分叉
        if not transcript:
            set_last_status("skipped", "缺少父会话记录路径，无法确认父会话身份，已跳过检查")
            return
        if os.path.islink(transcript) or not os.path.isfile(transcript) or not os.access(transcript, os.R_OK):
            set_last_status("skipped", "父会话记录文件不可读取，无法确认父会话身份，已跳过检查")
            return

        meta_sid = ""
        effort = ""
        transcript_model = ""
        try:
            with open(transcript, "r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    obj = json.loads(line)
                    if not isinstance(obj, dict):
                        continue
                    t = obj.get("type")
                    pl = obj.get("payload") if isinstance(obj.get("payload"), dict) else {}
                    if t == "session_meta" and not meta_sid:
                        val = pl.get("id")
                        if isinstance(val, str):
                            meta_sid = val
                    elif t == "turn_context":
                        if isinstance(pl.get("effort"), str) and pl["effort"]:
                            effort = pl["effort"]
                        if isinstance(pl.get("model"), str) and pl["model"]:
                            transcript_model = pl["model"]
        except Exception:
            set_last_status("skipped", "父会话记录文件解析失败，无法确认父会话身份，已跳过检查")
            return

        if not meta_sid:
            set_last_status("skipped", "父会话记录缺少 session_meta.payload.id，无法确认父会话身份，已跳过检查")
            return
        if meta_sid != sid:
            set_last_status("skipped", "父会话记录编号与当前事件不匹配，已跳过检查")
            return

        if not model:
            model = transcript_model
        if not model:
            set_last_status("skipped", "无法确认当前会话模型，已跳过检查（避免退回默认模型）")
            return

        try:
            gdata = read_global()
            pdata = read_project(pid, pname)
        except StorageError as exc:
            set_last_status("error", str(exc))
            return

        if not pdata["enabled"]["codex"] or pdata["toggleEpoch"]["codex"] != start_epoch:
            set_last_status("stale", "项目在启动检查前已关闭或重新开启")
            return

        active_seen = prune_seen(pdata["seen"])
        snapshot_memories = list(pdata["memories"])
        known_all = sorted(set(gdata["known"] + pdata["known"]))
        interests_recent = gdata["interests"][-20:]

        focus_line = (
            f"这是一次用户主动发起的检查，请重点审查最近最多 {covered} 轮对话及工作内容。"
            if is_manual
            else f"请重点审查最近 {covered} 轮完整对话及工作内容，必要时回看更早的会话上下文确认约束与依据。"
        )
        known_sec = "\n".join(f"- {k}" for k in known_all) if known_all else "- （无）"
        interests_sec = "\n".join(f"- {i}" for i in interests_recent) if interests_recent else "- （无）"
        seen_topics = sorted({s["topic"] for s in active_seen})
        seen_sec = "\n".join(f"- {s}" for s in seen_topics) if seen_topics else "- （无）"
        mem_sec = (
            "\n".join(f"{idx + 1}. {m}" for idx, m in enumerate(snapshot_memories))
            if snapshot_memories
            else "（无）"
        )

        template = open(PROMPT_FILE, "r", encoding="utf-8").read()
        prompt_text = (
            template.replace("{{FOCUS_LINE}}", focus_line)
            .replace("{{KNOWN_SECTION}}", known_sec)
            .replace("{{INTERESTS_SECTION}}", interests_sec)
            .replace("{{SEEN_SECTION}}", seen_sec)
            .replace("{{MEMORIES_SECTION}}", mem_sec)
        )

        # 事前禁用终端、文件、联网、MCP、子代理与交互工具；goals 与 request_user_input 在临时默认模式下由宿主路由直接拒绝
        fork_cmd = [
            "codex",
            "exec",
            "--sandbox",
            "read-only",
            "--ephemeral",
            "--json",
            "--disable",
            "hooks",
            "--disable",
            "shell_tool",
            "--disable",
            "unified_exec",
            "--disable",
            "multi_agent",
            "--disable",
            "multi_agent_v2",
            "--disable",
            "view_image",
            "--disable",
            "browser_use",
            "--disable",
            "apps",
            "--disable",
            "defer_goal_tools",
            "--disable",
            "defer_async_user_messaging",
            "--disable",
            "default_mode_request_user_input",
            "-c",
            'web_search="disabled"',
            "-c",
            "mcp_servers={}",
            "-c",
            'approval_policy="never"',
            "-c",
            "agents.max_depth=0",
            "-m",
            model,
        ]
        if effort:
            fork_cmd.extend(["-c", f'model_reasoning_effort="{effort}"'])
        fork_cmd.extend(["fork", sid, "-"])

        ensure_dirs()
        prefix = os.path.join(SESSIONS_DIR, f".fork.{run_id}.{os.getpid()}")
        prompt_file = f"{prefix}.prompt"
        out_file = f"{prefix}.jsonl"
        err_file = f"{prefix}.err"
        tmp_files.extend([prompt_file, out_file, err_file])

        fd_p = os.open(prompt_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd_p, prompt_text.encode("utf-8"))
        finally:
            os.close(fd_p)

        env = dict(os.environ)
        env["YSK_OBSERVER"] = "1"

        with open(prompt_file, "rb") as fin, open(out_file, "wb") as fout, open(err_file, "wb") as ferr:
            os.chmod(out_file, 0o600)
            os.chmod(err_file, 0o600)
            # 直接启动 codex 真实进程，无中间管道子 Shell
            child_proc = subprocess.Popen(
                fork_cmd,
                cwd=cwd,
                env=env,
                stdin=fin,
                stdout=fout,
                stderr=ferr,
            )

        # 按真实单调时钟计时并实时监控工具/权限异常
        start_mono = time.monotonic()
        aborted_reason = ""
        while child_proc.poll() is None:
            if os.path.exists(out_file):
                out_raw = open(out_file, "r", encoding="utf-8", errors="ignore").read()
                if FORBIDDEN_EVENT_RE.search(out_raw):
                    aborted_reason = "检测到只读分叉尝试调用工具或请求权限，已立即终止并丢弃"
                    kill_child()
                    break
            if os.path.exists(err_file):
                err_raw = open(err_file, "r", encoding="utf-8", errors="ignore").read()
                if "codex_core::tools::router" in err_raw:
                    aborted_reason = "检测到只读分叉触发宿主工具路由，已立即终止并丢弃"
                    kill_child()
                    break
            if time.monotonic() - start_mono >= FORK_TIMEOUT_SEC:
                aborted_reason = f"分叉推理超时（{FORK_TIMEOUT_SEC}s），已终止"
                kill_child()
                break
            time.sleep(0.25)

        fork_exit = child_proc.wait()
        child_proc = None

        if aborted_reason:
            set_last_status("error", aborted_reason)
            return

        out_text = open(out_file, "r", encoding="utf-8", errors="ignore").read() if os.path.exists(out_file) else ""
        err_text = open(err_file, "r", encoding="utf-8", errors="ignore").read() if os.path.exists(err_file) else ""

        # 退出后复核，防止极快结束的异常工具调用漏网
        if FORBIDDEN_EVENT_RE.search(out_text) or "codex_core::tools::router" in err_text:
            set_last_status("error", "检测到只读分叉出现工具调用记录，已丢弃结果")
            return

        turn_completed = False
        turn_failed = False
        usage_obj: Any = None
        raw_reply = ""
        for line in out_text.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            if not isinstance(ev, dict):
                continue
            et = ev.get("type")
            if et == "turn.completed":
                turn_completed = True
                if "usage" in ev:
                    usage_obj = ev["usage"]
            elif et == "turn.failed":
                turn_failed = True
            elif et == "item.completed":
                item = ev.get("item")
                if isinstance(item, dict) and item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                    raw_reply = item["text"]

        if fork_exit != 0 or not turn_completed or turn_failed or not raw_reply:
            set_last_status("error", f"分叉未成功完成（exit={fork_exit}）", usage_obj)
            return

        ok, parsed = parse_observation_response(raw_reply)
        if not ok:
            set_last_status("error", str(parsed), usage_obj)
            return

        # 写回前重新核对项目开关与启停版本
        try:
            latest_p = read_project(pid, pname)
        except StorageError as exc:
            set_last_status("error", str(exc), usage_obj)
            return
        if not latest_p["enabled"]["codex"] or latest_p["toggleEpoch"]["codex"] != start_epoch:
            set_last_status("stale", "项目在检查期间已关闭或重新开启，已丢弃旧结果", usage_obj)
            return

        # 1. 独立写入项目便签
        mem_saved = False
        mem = parsed["memory"]
        if mem is not None:
            try:
                with write_lock():
                    cur_p = read_project(pid, pname)
                    if cur_p["enabled"]["codex"] and cur_p["toggleEpoch"]["codex"] == start_epoch:
                        changed = False
                        if "replace" in mem:
                            idx = mem["replace"] - 1
                            if (
                                0 <= idx < len(snapshot_memories)
                                and idx < len(cur_p["memories"])
                                and cur_p["memories"][idx] == snapshot_memories[idx]
                                and cur_p["memories"][idx] != mem["text"]
                            ):
                                cur_p["memories"][idx] = mem["text"]
                                changed = True
                        else:
                            norm_new = normalize_topic(mem["text"])
                            if not any(normalize_topic(m) == norm_new for m in cur_p["memories"]):
                                cur_p["memories"].append(mem["text"])
                                if len(cur_p["memories"]) > MAX_MEMORIES:
                                    cur_p["memories"] = cur_p["memories"][-MAX_MEMORIES:]
                                changed = True
                        if changed:
                            atomic_write_json(pfile, cur_p)
                            mem_saved = True
            except Exception:
                pass

        # 2. 独立校验并暂存提醒（等待下次普通输入补发）
        rem = parsed["reminder"]
        if rem is None:
            if parsed["reminderSkip"]:
                set_last_status("skipped", parsed["reminderSkip"], usage_obj)
            elif mem_saved:
                set_last_status("silent", "本次无提醒，已记录一条项目便签", usage_obj)
            else:
                set_last_status("silent", "本次无需提醒", usage_obj)
            return

        with write_lock():
            cur_s = read_session(sfile, sid)
            cur_answers = int(cur_s.get("totalAnswers") or 0)
            if cur_answers > base_answers:
                cur_s["lastStatus"] = {
                    "kind": "stale",
                    "reason": "等待分叉期间主代理已完成新回答，旧提醒已丢弃",
                    "at": now_iso(),
                    "usage": usage_obj,
                }
            else:
                next_id = int(cur_s.get("nextReminderId") or 1)
                cur_s["nextReminderId"] = next_id + 1
                cur_s["pendingReminder"] = {
                    "id": next_id,
                    "tag": rem["tag"],
                    "topic": rem["topic"],
                    "scope": rem["scope"],
                    "title": rem["title"],
                    "body": rem["body"],
                    "detail": rem["detail"],
                    "createdAt": now_iso(),
                    "expanded": False,
                    "closed": False,
                    "feedback": None,
                    "startToggleEpoch": start_epoch,
                    "baseTotalAnswers": base_answers,
                }
                cur_s["lastStatus"] = {
                    "kind": "ready",
                    "reason": f"提醒已就绪，待下次输入补发：{rem['title']}",
                    "at": now_iso(),
                    "usage": usage_obj,
                }
            atomic_write_json(sfile, cur_s)
    finally:
        kill_child()
        for f in tmp_files:
            try:
                if os.path.exists(f):
                    os.unlink(f)
            except OSError:
                pass
        try:
            with write_lock():
                cur = read_session(sfile, sid)
                if int(cur.get("runId") or 0) == run_id:
                    cur["running"] = False
                    cur["runPid"] = 0
                    atomic_write_json(sfile, cur)
        except Exception:
            pass


# ---------- 会话结束清理与兜底回收 ----------


def prune_stale_session_files() -> None:
    """兜底清理超过 24 小时且无活跃 worker 的遗留会话临时文件。"""
    if not os.path.isdir(SESSIONS_DIR) or os.path.islink(SESSIONS_DIR):
        return
    now = now_sec()
    try:
        for name in os.listdir(SESSIONS_DIR):
            if not name.endswith(".json"):
                continue
            fpath = os.path.join(SESSIONS_DIR, name)
            if os.path.islink(fpath) or not os.path.isfile(fpath):
                continue
            try:
                age = now - int(os.stat(fpath).st_mtime)
                if age > STALE_SESSION_SEC:
                    sdata = read_session(fpath, "")
                    if not is_worker_alive(sdata):
                        os.unlink(fpath)
            except OSError:
                continue
    except OSError:
        pass


def handle_session_end(payload: Dict[str, Any]) -> None:
    sid = payload.get("session_id") if isinstance(payload.get("session_id"), str) else ""
    try:
        with write_lock():
            if sid and os.path.isdir(SESSIONS_DIR) and not os.path.islink(SESSIONS_DIR):
                suffix = f"__{sha256_str(sid)[:24]}.json"
                for name in os.listdir(SESSIONS_DIR):
                    if not name.endswith(suffix):
                        continue
                    fpath = os.path.join(SESSIONS_DIR, name)
                    if os.path.islink(fpath) or not os.path.isfile(fpath):
                        continue
                    sdata = read_session(fpath, sid)
                    if sdata.get("sessionId") == sid and not is_worker_alive(sdata):
                        try:
                            os.unlink(fpath)
                        except OSError:
                            pass
            prune_stale_session_files()
    except Exception:
        pass
    emit_json({})


# ---------- Stop 钩子 ----------


def handle_stop(payload: Dict[str, Any]) -> None:
    if payload.get("stop_hook_active") is True:
        emit_json({})
        return
    sid = payload.get("session_id") if isinstance(payload.get("session_id"), str) else ""
    turn_id = payload.get("turn_id") if isinstance(payload.get("turn_id"), str) else ""
    cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else ""
    model = payload.get("model") if isinstance(payload.get("model"), str) else ""
    transcript = payload.get("transcript_path") if isinstance(payload.get("transcript_path"), str) else ""

    if not sid:
        emit_json({})
        return
    proj = resolve_project(cwd)
    if not proj:
        emit_json({})
        return
    pid, pname, _ = proj
    sfile = session_file_path(pid, sid)

    launch_args: Optional[Tuple[int, int, int, int]] = None
    try:
        with write_lock():
            pdata = read_project(pid, pname)
            if pdata["enabled"]["codex"]:
                epoch = pdata["toggleEpoch"]["codex"]
                sdata = read_session(sfile, sid)
                seen_turns: List[str] = list(sdata.get("seenTurnIds") or [])
                if not turn_id or turn_id not in seen_turns:
                    busy = is_worker_alive(sdata)
                    sdata["totalAnswers"] = int(sdata.get("totalAnswers") or 0) + 1
                    sdata["completedTurns"] = int(sdata.get("completedTurns") or 0) + 1
                    if turn_id:
                        seen_turns.append(turn_id)
                        sdata["seenTurnIds"] = seen_turns[-50:]
                    if not busy and sdata["completedTurns"] >= 5:
                        covered = int(sdata["completedTurns"])
                        run_id = int(sdata.get("runId") or 0) + 1
                        sdata["completedTurns"] = 0
                        sdata["running"] = True
                        sdata["runId"] = run_id
                        sdata["runPid"] = 0
                        sdata["runStartedAt"] = now_sec()
                        launch_args = (run_id, covered, epoch, int(sdata["totalAnswers"]))
                    atomic_write_json(sfile, sdata)
    except Exception:
        pass

    if launch_args is not None:
        run_id, covered, epoch, base_answers = launch_args
        spawn_worker(pid, pname, sid, cwd, model, transcript, run_id, covered, False, epoch, base_answers)

    emit_json({})


# ---------- 记忆管理命令 ----------


def bucket_label(bucket: str) -> str:
    return {
        "global_known": "全局 · 已知主题",
        "global_interests": "全局 · 近期兴趣",
        "project_known": "当前项目 · 已知主题",
        "project_memories": "当前项目 · 项目便签",
    }.get(bucket, bucket)


def handle_memory_list(pid: str, pname: str, sid: str, sfile: str) -> None:
    try:
        gdata = read_global()
    except StorageError as exc:
        emit_stop_msg(f"读取全局记忆失败：{exc}")
        return
    pdata: Optional[Dict[str, Any]] = None
    if pid:
        try:
            pdata = read_project(pid, pname)
        except StorageError as exc:
            emit_stop_msg(f"读取项目记忆失败：{exc}")
            return

    entries: List[Dict[str, Any]] = []
    num = 1
    lines: List[str] = []

    def add_group(title: str, bucket: str, items: List[str]) -> None:
        nonlocal num
        lines.append(title)
        if not items:
            lines.append("  （无）")
            return
        for text in items:
            entries.append({"num": num, "bucket": bucket, "text": text})
            lines.append(f"  {num}. {text}")
            num += 1

    add_group("【全局 · 已知主题】", "global_known", gdata["known"])
    add_group("【全局 · 近期兴趣】", "global_interests", gdata["interests"])
    if pdata is not None:
        add_group(f"【当前项目（{pname}）· 已知主题】", "project_known", pdata["known"])
        add_group(f"【当前项目（{pname}）· 项目便签】", "project_memories", pdata["memories"])
    else:
        lines.append("【当前项目】（未在 Git 仓库内，仅显示全局记忆）")

    lines.extend(["", "编辑：ysk memory edit <编号> <新内容>　删除：ysk forget <编号>"])

    if sfile:
        try:
            with write_lock():
                sdata = read_session(sfile, sid)
                sdata["lastMemoryList"] = entries
                sdata["lastMemoryProjectId"] = pid or None
                sdata["pendingForget"] = None
                atomic_write_json(sfile, sdata)
        except Exception:
            pass

    emit_stop_msg("\n".join(lines))


def handle_memory_edit(pid: str, pname: str, sid: str, sfile: str, num: int, new_raw: str) -> None:
    new_text = strip_control(new_raw, False)
    if not new_text:
        emit_stop_msg("新内容不能为空。")
        return
    if contains_sensitive(new_text):
        emit_stop_msg("新内容包含疑似敏感凭据，已拒绝保存。")
        return

    sdata = read_session(sfile, sid)
    entry = next((e for e in sdata.get("lastMemoryList", []) if e.get("num") == num), None)
    if not entry:
        emit_stop_msg(f"编号 {num} 已失效或不存在，请先重新运行 ysk memory。")
        return
    bucket = entry["bucket"]
    old_text = entry["text"]
    snap_pid = sdata.get("lastMemoryProjectId") or ""

    if bucket in ("project_known", "project_memories") and (not pid or pid != snap_pid):
        emit_stop_msg("当前项目已变化，请重新运行 ysk memory 后再编辑。")
        return
    if bucket == "project_memories" and len(new_text) > MAX_MEMORY_CHARS:
        emit_stop_msg(f"项目便签不能超过 {MAX_MEMORY_CHARS} 个字符。")
        return
    if bucket in ("global_known", "global_interests") and not is_safe_for_global(new_text):
        emit_stop_msg("全局记忆不能包含本地路径或敏感内容。")
        return

    try:
        with write_lock():
            if bucket in ("global_known", "global_interests"):
                gdata = read_global()
                key = "known" if bucket == "global_known" else "interests"
                if old_text not in gdata[key]:
                    emit_stop_msg("编辑失败：原条目已被其他操作修改或删除，请重新运行 ysk memory。")
                    return
                idx = gdata[key].index(old_text)
                gdata[key][idx] = new_text
                atomic_write_json(GLOBAL_FILE, gdata)
            else:
                pdata = read_project(pid, pname)
                key = "known" if bucket == "project_known" else "memories"
                if old_text not in pdata[key]:
                    emit_stop_msg("编辑失败：原条目已被其他操作修改或删除，请重新运行 ysk memory。")
                    return
                idx = pdata[key].index(old_text)
                pdata[key][idx] = new_text
                atomic_write_json(project_file_path(pid), pdata)

            cur_s = read_session(sfile, sid)
            for item in cur_s.get("lastMemoryList", []):
                if item.get("num") == num:
                    item["text"] = new_text
            atomic_write_json(sfile, cur_s)
    except StorageError as exc:
        emit_stop_msg(f"编辑失败：{exc}")
        return

    emit_stop_msg(f"已更新第 {num} 条记录：{new_text}")


def handle_forget(pid: str, pname: str, sid: str, sfile: str, arg: str) -> None:
    sdata = read_session(sfile, sid)
    if arg == "cancel":
        if not sdata.get("pendingForget"):
            emit_stop_msg("当前没有待确认的删除操作。")
            return
        try:
            with write_lock():
                cur_s = read_session(sfile, sid)
                cur_s["pendingForget"] = None
                atomic_write_json(sfile, cur_s)
        except Exception:
            pass
        emit_stop_msg("已取消删除操作。")
        return

    if arg == "confirm":
        pf = sdata.get("pendingForget")
        if not isinstance(pf, dict):
            emit_stop_msg("当前没有待确认的删除操作，请先运行 ysk forget <编号>。")
            return
        if now_sec() > int(pf.get("expiresAt") or 0):
            try:
                with write_lock():
                    cur_s = read_session(sfile, sid)
                    cur_s["pendingForget"] = None
                    atomic_write_json(sfile, cur_s)
            except Exception:
                pass
            emit_stop_msg("删除确认已过期，请重新运行 ysk memory 和 ysk forget <编号>。")
            return
        bucket = pf.get("bucket", "")
        old_text = pf.get("text", "")
        pf_pid = pf.get("projectId") or ""
        if bucket in ("project_known", "project_memories") and (not pid or pid != pf_pid):
            emit_stop_msg("当前项目上下文已变化，已取消删除，请重新查看 ysk memory。")
            return
        try:
            with write_lock():
                if bucket in ("global_known", "global_interests"):
                    gdata = read_global()
                    key = "known" if bucket == "global_known" else "interests"
                    if old_text not in gdata[key]:
                        emit_stop_msg("删除失败：原条目已变化或已删除，请重新运行 ysk memory。")
                        return
                    gdata[key].remove(old_text)
                    atomic_write_json(GLOBAL_FILE, gdata)
                else:
                    pdata = read_project(pid, pname)
                    key = "known" if bucket == "project_known" else "memories"
                    if old_text not in pdata[key]:
                        emit_stop_msg("删除失败：原条目已变化或已删除，请重新运行 ysk memory。")
                        return
                    pdata[key].remove(old_text)
                    atomic_write_json(project_file_path(pid), pdata)

                cur_s = read_session(sfile, sid)
                cur_s["pendingForget"] = None
                cur_s["lastMemoryList"] = [
                    e for e in cur_s.get("lastMemoryList", []) if not (e.get("bucket") == bucket and e.get("text") == old_text)
                ]
                atomic_write_json(sfile, cur_s)
        except StorageError as exc:
            emit_stop_msg(f"删除失败：{exc}")
            return
        emit_stop_msg(f"已删除（{bucket_label(bucket)}）：{old_text}")
        return

    if not re.match(r"^[1-9][0-9]*$", arg):
        emit_stop_msg("用法：ysk forget <编号>（先用 ysk memory 查看编号），随后用 ysk forget confirm 确认或 ysk forget cancel 取消。")
        return
    num = int(arg)
    entry = next((e for e in sdata.get("lastMemoryList", []) if e.get("num") == num), None)
    if not entry:
        emit_stop_msg(f"编号 {num} 已失效或不存在，请先重新运行 ysk memory。")
        return
    bucket = entry["bucket"]
    old_text = entry["text"]
    snap_pid = sdata.get("lastMemoryProjectId") or ""
    if bucket in ("project_known", "project_memories") and (not pid or pid != snap_pid):
        emit_stop_msg("当前项目已变化，请重新运行 ysk memory。")
        return

    try:
        with write_lock():
            cur_s = read_session(sfile, sid)
            cur_s["pendingForget"] = {
                "num": num,
                "bucket": bucket,
                "text": old_text,
                "projectId": pid or None,
                "expiresAt": now_sec() + FORGET_TTL_SEC,
            }
            atomic_write_json(sfile, cur_s)
    except Exception:
        pass

    emit_stop_msg(
        f"即将删除以下记录：\n- 范围：{bucket_label(bucket)}\n- 内容：{old_text}\n\n"
        "确认删除请执行：ysk forget confirm\n取消删除请执行：ysk forget cancel"
    )


# ---------- UserPromptSubmit 钩子 ----------


def handle_reminder_action(
    pid: str, pname: str, sid: str, sfile: str, code: str, extra: str
) -> None:
    if not sfile:
        emit_stop_msg("当前没有可操作的提醒，可输入 ysk 查看本会话历史记录。")
        return
    sdata = read_session(sfile, sid)
    active = sdata.get("activeReminder")
    if not isinstance(active, dict) or active.get("closed"):
        emit_stop_msg("当前没有可操作的提醒，可输入 ysk 查看本会话历史记录。")
        return

    rem_id = active.get("id")
    rem_tag = active.get("tag", "knowledge")
    rem_topic = str(active.get("topic", ""))
    rem_scope = active.get("scope", "project")
    rem_title = str(active.get("title", ""))
    rem_body = str(active.get("body", ""))
    rem_detail = str(active.get("detail", ""))
    rem_exp = bool(active.get("expanded", False))

    if code == "1":
        next_exp = not rem_exp
        try:
            with write_lock():
                cur_s = read_session(sfile, sid)
                if isinstance(cur_s.get("activeReminder"), dict):
                    cur_s["activeReminder"]["expanded"] = next_exp
                    atomic_write_json(sfile, cur_s)
        except Exception:
            pass
        updated_rem = dict(active, expanded=next_exp)
        emit_stop_msg(format_reminder_card(updated_rem))
        return

    if code == "0":
        try:
            with write_lock():
                cur_s = read_session(sfile, sid)
                cur_s["activeReminder"] = None
                for h in cur_s.get("history", []):
                    if h.get("id") == rem_id:
                        h["closed"] = True
                atomic_write_json(sfile, cur_s)
        except Exception:
            pass
        emit_stop_msg(f"已关闭提醒：{rem_title}")
        return

    if code == "3":
        icon = "⚑ 注意" if rem_tag == "alert" else "💡 你应该知道"
        lines = [
            "[以下内容来自观察者插件（You Should Know），仅供核对，不代表已同意结论或授权修改项目。用户命令中的 ysk 3 仅表示引用本提醒进行讨论。]",
            f"{icon} · {strip_control(rem_title, False)}",
            strip_control(rem_body, True),
            f"依据与详情：{strip_control(rem_detail, True)}",
        ]
        if extra.strip():
            lines.extend(["", f"用户追问：{strip_control(extra, True)}"])
        emit_additional_ctx("\n".join(lines))
        return

    if code == "2":
        clean_topic = strip_control(rem_topic, False)
        use_global = rem_scope == "global" and is_safe_for_global(clean_topic)
        norm_t = normalize_topic(clean_topic)
        try:
            with write_lock():
                if use_global:
                    gdata = read_global()
                    if not any(normalize_topic(k) == norm_t for k in gdata["known"]):
                        gdata["known"].append(clean_topic)
                        atomic_write_json(GLOBAL_FILE, gdata)
                elif pid:
                    pdata = read_project(pid, pname)
                    if not any(normalize_topic(k) == norm_t for k in pdata["known"]):
                        pdata["known"].append(clean_topic)
                        atomic_write_json(project_file_path(pid), pdata)
                else:
                    emit_stop_msg("反馈保存失败：无法识别当前 Git 项目")
                    return
                cur_s = read_session(sfile, sid)
                cur_s["activeReminder"] = None
                for h in cur_s.get("history", []):
                    if h.get("id") == rem_id:
                        h["closed"] = True
                        h["feedback"] = "已知"
                atomic_write_json(sfile, cur_s)
        except StorageError as exc:
            emit_stop_msg(f"反馈保存失败：{exc}")
            return
        emit_stop_msg(f"已标记为已知（{'全局' if use_global else '当前项目'}）：{clean_topic}")
        return

    # 操作 4、5、6 需展开后才可选
    if not rem_exp:
        emit_stop_msg("请先执行 ysk 1 展开查看详情，再选择 ysk 4（有帮助）、ysk 5（没帮助）或 ysk 6（判断错误）。")
        return

    if code in ("4", "5"):
        fb_label = "有帮助" if code == "4" else "没帮助"
        clean_topic = strip_control(rem_topic, False)
        sentence = truncate_chars(f"用户认为「{clean_topic}」的提醒{fb_label}", MAX_MEMORY_CHARS)
        use_global = rem_scope == "global" and is_safe_for_global(sentence)
        norm_s = normalize_topic(sentence)
        try:
            with write_lock():
                if use_global:
                    gdata = read_global()
                    if not any(normalize_topic(i) == norm_s for i in gdata["interests"]):
                        gdata["interests"].append(sentence)
                        gdata["interests"] = gdata["interests"][-MAX_INTERESTS:]
                        atomic_write_json(GLOBAL_FILE, gdata)
                elif pid:
                    pdata = read_project(pid, pname)
                    if not any(normalize_topic(m) == norm_s for m in pdata["memories"]):
                        pdata["memories"].append(sentence)
                        pdata["memories"] = pdata["memories"][-MAX_MEMORIES:]
                        atomic_write_json(project_file_path(pid), pdata)
                else:
                    emit_stop_msg("反馈保存失败：无法识别当前 Git 项目")
                    return
                cur_s = read_session(sfile, sid)
                if isinstance(cur_s.get("activeReminder"), dict):
                    cur_s["activeReminder"]["feedback"] = fb_label
                for h in cur_s.get("history", []):
                    if h.get("id") == rem_id:
                        h["feedback"] = fb_label
                atomic_write_json(sfile, cur_s)
        except StorageError as exc:
            emit_stop_msg(f"反馈保存失败：{exc}")
            return
        emit_stop_msg(f"已记录反馈「{fb_label}」（{'全局兴趣' if use_global else '当前项目'}）：{clean_topic}")
        return

    # 操作 6：判断错误（仅在用户补充说明时保存项目便签，不改动兴趣）
    corr = strip_control(extra, False) if extra else ""
    if corr:
        if contains_sensitive(corr):
            emit_stop_msg("纠正内容包含疑似密钥或凭据，已拒绝写入项目便签。")
            return
        if len(corr) > MAX_MEMORY_CHARS:
            emit_stop_msg(f"纠正内容超过 {MAX_MEMORY_CHARS} 个字符上限，请精简后重试。")
            return
        if not pid:
            emit_stop_msg("反馈保存失败：无法识别当前 Git 项目，无法写入纠正便签。")
            return
    try:
        with write_lock():
            if corr:
                pdata = read_project(pid, pname)
                norm_c = normalize_topic(corr)
                if not any(normalize_topic(m) == norm_c for m in pdata["memories"]):
                    pdata["memories"].append(corr)
                    pdata["memories"] = pdata["memories"][-MAX_MEMORIES:]
                    atomic_write_json(project_file_path(pid), pdata)
            fb_txt = "判断错误（已记录纠正）" if corr else "判断错误"
            cur_s = read_session(sfile, sid)
            cur_s["activeReminder"] = None
            for h in cur_s.get("history", []):
                if h.get("id") == rem_id:
                    h["closed"] = True
                    h["feedback"] = fb_txt
            atomic_write_json(sfile, cur_s)
    except StorageError as exc:
        emit_stop_msg(f"纠正保存失败：{exc}")
        return

    if corr:
        emit_stop_msg(f"已标记判断错误并记入当前项目便签：{corr}")
    else:
        emit_stop_msg("已标记判断错误并关闭提醒（兴趣偏好未改变）。")


def handle_user_prompt_submit(payload: Dict[str, Any]) -> None:
    raw_prompt = payload.get("prompt") if isinstance(payload.get("prompt"), str) else ""
    sid = payload.get("session_id") if isinstance(payload.get("session_id"), str) else ""
    cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else ""
    model = payload.get("model") if isinstance(payload.get("model"), str) else ""
    transcript = payload.get("transcript_path") if isinstance(payload.get("transcript_path"), str) else ""

    proj = resolve_project(cwd)
    pid, pname = (proj[0], proj[1]) if proj else ("", "")
    sfile = session_file_path(pid or "nogit", sid) if sid else ""

    # 仅匹配严格单行指令；多行草稿、裸数字、普通句子一律原样放行
    trimmed = ""
    if "\n" not in raw_prompt and "\r" not in raw_prompt:
        trimmed = raw_prompt.strip()

    if trimmed == "ysk":
        if not sfile:
            emit_stop_msg("当前会话暂无已展示的提醒。")
            return
        sdata = read_session(sfile, sid)
        hist = sdata.get("history", [])
        if not hist:
            emit_stop_msg("当前会话暂无已展示的提醒。输入 ysk status 查看状态，或 ysk on 开启当前项目。")
            return
        lines = ["当前会话最近已展示提醒（最多 30 条）："]
        for item in hist:
            icon = "⚑ 注意" if item.get("tag") == "alert" else "💡 你应该知道"
            if item.get("closed"):
                st = f"已关闭·{item['feedback']}" if item.get("feedback") else "已关闭"
            else:
                st = "待处理"
            lines.append(f"#{item.get('id')} [{st}] {icon} · {item.get('title')}")
            lines.append(f"   {item.get('body')}")
        emit_stop_msg("\n".join(lines))
        return

    if trimmed == "ysk on":
        if not pid:
            emit_stop_msg("无法识别当前目录所属的 Git 仓库，保持关闭状态。请在 Git 项目目录中执行 ysk on。")
            return
        try:
            with write_lock():
                pdata = read_project(pid, pname)
                was_enabled = pdata["enabled"]["codex"]
                pdata["projectName"] = pname
                pdata["enabled"]["codex"] = True
                pdata["toggleEpoch"]["codex"] += 1
                atomic_write_json(project_file_path(pid), pdata)
                if sfile:
                    sdata = read_session(sfile, sid)
                    sdata["completedTurns"] = 0
                    atomic_write_json(sfile, sdata)
        except StorageError as exc:
            emit_stop_msg(f"开启失败：{exc}")
            return
        if was_enabled:
            emit_stop_msg(
                f"Codex 对项目「{pname}」（{pid[:12]}）已处于开启状态，覆盖全部子目录、分支与关联工作树。Claude Code 开关保持原状态。"
            )
        else:
            emit_stop_msg(
                f"已为 Codex 开启项目提醒：\n"
                f"- 客户端：Codex（仅本端生效，Claude Code 保持原状态）\n"
                f"- 项目范围：{pname}（{pid[:12]}，覆盖全部子目录、分支及已有和新建的关联工作树）\n"
                f"- 检查频率：每个会话主代理每完成 5 轮回答在后台只读分叉检查一次\n"
                f"- 额外用量：后台分叉继承当前会话模型与认证，会产生额外模型用量（缓存命中视宿主与服务商而定）\n"
                f"- 记忆共享：通用知识与兴趣跨项目共享、项目便签与去重仅在本项目内共享；检查所需的少量记忆会随分叉发给当前宿主模型服务商\n"
                f"- 关闭方式：在项目任意工作树执行 ysk off（关闭保留已有记忆，仍可通过 ysk memory 和 ysk forget 管理）"
            )
        return

    if trimmed == "ysk off":
        if not pid:
            emit_stop_msg("无法识别当前目录所属的 Git 仓库。")
            return
        try:
            with write_lock():
                pdata = read_project(pid, pname)
                pdata["projectName"] = pname
                pdata["enabled"]["codex"] = False
                pdata["toggleEpoch"]["codex"] += 1
                atomic_write_json(project_file_path(pid), pdata)
                if sfile:
                    sdata = read_session(sfile, sid)
                    sdata["completedTurns"] = 0
                    sdata["activeReminder"] = None
                    sdata["pendingReminder"] = None
                    sdata["running"] = False
                    sdata["runId"] = int(sdata.get("runId") or 0) + 1
                    atomic_write_json(sfile, sdata)
        except StorageError as exc:
            emit_stop_msg(f"关闭失败：{exc}")
            return
        emit_stop_msg(f"已为 Codex 关闭项目「{pname}」（全部工作树）的提醒并作废待展示结果。已有记忆已保留，Claude Code 开关不受影响。")
        return

    if trimmed == "ysk status":
        missing = [c for c in ("git", "codex") if not shutil.which(c)]
        if not pid:
            lines = ["客户端：Codex", "当前项目：未识别（不在 Git 仓库中，保持关闭）"]
            if missing:
                lines.append(f"缺失依赖：{' '.join(missing)}")
            emit_stop_msg("\n".join(lines))
            return
        try:
            pdata = read_project(pid, pname)
        except StorageError as exc:
            emit_stop_msg(f"客户端：Codex\n当前项目：{pname}\n读取状态失败：{exc}")
            return
        sdata = read_session(sfile, sid)
        en_codex = "开启" if pdata["enabled"]["codex"] else "关闭"
        en_claude = "开启" if pdata["enabled"]["claude"] else "关闭"
        turns = int(sdata.get("completedTurns") or 0)
        total = int(sdata.get("totalAnswers") or 0)
        running_str = "是" if is_worker_alive(sdata) else "否"
        ls = sdata.get("lastStatus") if isinstance(sdata.get("lastStatus"), dict) else {}
        lines = [
            "客户端：Codex",
            f"项目：{pname}（{pid[:12]}）",
            f"本端开关：{en_codex}（Claude Code：{en_claude}）",
            f"本会话计数：{turns} / 5（累计完整回答 {total} 轮）",
            f"正在检查：{running_str}",
            f"最近结果：{ls.get('kind', 'idle')} · {ls.get('reason', '尚未触发检查')}",
        ]
        usage = ls.get("usage")
        if isinstance(usage, dict):
            lines.append(
                f"最近用量：输入 {usage.get('input_tokens', '未知')} / "
                f"输出 {usage.get('output_tokens', '未知')} / "
                f"缓存读取 {usage.get('cached_input_tokens', '未知')}"
            )
        if missing:
            lines.append(f"缺失依赖：{' '.join(missing)}")
        emit_stop_msg("\n".join(lines))
        return

    if trimmed == "ysk check":
        if not pid:
            emit_stop_msg("无法识别当前 Git 项目，不能发起检查。")
            return
        if not sid:
            emit_stop_msg("缺少父会话编号，无法发起手动检查。")
            return
        try:
            with write_lock():
                pdata = read_project(pid, pname)
                if not pdata["enabled"]["codex"]:
                    emit_stop_msg(f"项目「{pname}」尚未开启 Codex 提醒，请先执行 ysk on。")
                    return
                sdata = read_session(sfile, sid)
                if is_worker_alive(sdata):
                    emit_stop_msg("正在检查中，请等待当前检查完成。")
                    return
                epoch = pdata["toggleEpoch"]["codex"]
                total = int(sdata.get("totalAnswers") or 0)
                turns = int(sdata.get("completedTurns") or 0)
                covered = min(max(total, 1), 5)
                run_id = int(sdata.get("runId") or 0) + 1
                sdata["running"] = True
                sdata["runId"] = run_id
                sdata["runPid"] = 0
                sdata["runStartedAt"] = now_sec()
                atomic_write_json(sfile, sdata)
        except StorageError as exc:
            emit_stop_msg(f"发起检查失败：{exc}")
            return
        spawn_worker(pid, pname, sid, cwd, model, transcript, run_id, covered, True, epoch, total)
        emit_stop_msg(f"已发起手动后台检查（覆盖最近最多 {covered} 轮，自动计数保持 {turns}/5）。结果就绪后将在下次输入时补发。")
        return

    if trimmed == "ysk memory":
        handle_memory_list(pid, pname, sid, sfile)
        return

    if trimmed.startswith("ysk memory edit "):
        rest = trimmed[len("ysk memory edit ") :].strip()
        m = re.match(r"^([1-9][0-9]*)\s+(.+)$", rest)
        if not m:
            emit_stop_msg("用法：ysk memory edit <编号> <新内容>")
            return
        handle_memory_edit(pid, pname, sid, sfile, int(m.group(1)), m.group(2))
        return

    if trimmed == "ysk forget" or trimmed.startswith("ysk forget "):
        arg = trimmed[len("ysk forget") :].strip()
        handle_forget(pid, pname, sid, sfile, arg)
        return

    if trimmed == "ysk shortcuts" or trimmed.startswith("ysk shortcuts "):
        sub = trimmed[len("ysk shortcuts") :].strip()
        handle_shortcuts(sub)
        return

    m_act = re.match(r"^ysk\s+([0-6])(?:\s+(.*))?$", trimmed)
    if m_act:
        code = m_act.group(1)
        extra = (m_act.group(2) or "").strip()
        if extra and code not in ("3", "6"):
            # 非法附加文本不作为普通命令放行，给出本地提示
            emit_stop_msg(f"操作 {code} 不接受附加文本。只有 ysk 3（讨论）和 ysk 6（判断错误）可附带说明。")
            return
        handle_reminder_action(pid, pname, sid, sfile, code, extra)
        return

    # ---------- 普通用户输入：始终放行，如有就绪且有效的待补发提醒则内联展示 ----------
    if not pid or not sfile or not os.path.isfile(sfile):
        emit_json({})
        return

    quick_s = read_session(sfile, sid)
    if not isinstance(quick_s.get("pendingReminder"), dict):
        emit_json({})
        return

    deliver_msg = ""
    try:
        with write_lock():
            sdata = read_session(sfile, sid)
            pending = sdata.get("pendingReminder")
            active = sdata.get("activeReminder")
            active_expanded = isinstance(active, dict) and not active.get("closed") and bool(active.get("expanded"))
            if isinstance(pending, dict) and not active_expanded:
                pdata = read_project(pid, pname)
                enabled = pdata["enabled"]["codex"]
                cur_epoch = pdata["toggleEpoch"]["codex"]
                p_epoch = pending.get("startToggleEpoch", -1)
                cur_answers = int(sdata.get("totalAnswers") or 0)
                p_base = int(pending.get("baseTotalAnswers") if pending.get("baseTotalAnswers") is not None else -1)

                if not enabled or cur_epoch != p_epoch or cur_answers > p_base:
                    sdata["pendingReminder"] = None
                    sdata["lastStatus"] = {
                        "kind": "stale",
                        "reason": "提醒已过期（项目开关变化或已有新回答），已丢弃",
                        "at": now_iso(),
                    }
                    atomic_write_json(sfile, sdata)
                else:
                    p_topic = str(pending.get("topic", ""))
                    norm_t = normalize_topic(p_topic)
                    pdata["seen"] = prune_seen(pdata["seen"])
                    if any(normalize_topic(s["topic"]) == norm_t for s in pdata["seen"]):
                        sdata["pendingReminder"] = None
                        sdata["lastStatus"] = {
                            "kind": "skipped",
                            "reason": f"30 天内已展示过相同主题：{p_topic}",
                            "at": now_iso(),
                        }
                        atomic_write_json(sfile, sdata)
                    else:
                        ts_iso = now_iso()
                        pdata["seen"].append({"topic": p_topic, "at": ts_iso})
                        atomic_write_json(project_file_path(pid), pdata)
                        delivered = {
                            k: v for k, v in pending.items() if k not in ("startToggleEpoch", "baseTotalAnswers")
                        }
                        sdata["pendingReminder"] = None
                        sdata["activeReminder"] = delivered
                        hist = list(sdata.get("history") or [])
                        hist.append(delivered)
                        sdata["history"] = hist[-MAX_HISTORY:]
                        sdata["lastStatus"] = {
                            "kind": "shown",
                            "reason": f"已展示：{delivered.get('title', '')}",
                            "at": ts_iso,
                        }
                        atomic_write_json(sfile, sdata)
                        deliver_msg = format_reminder_card(delivered)
    except Exception:
        pass

    if deliver_msg:
        emit_sys_msg(deliver_msg)
    else:
        emit_json({})


# ---------- 入口分发 ----------


def main() -> None:
    if os.environ.get("YSK_OBSERVER") == "1" and (len(sys.argv) < 2 or sys.argv[1] != "worker"):
        emit_json({})
        return
    mode = sys.argv[1] if len(sys.argv) >= 2 else ""
    if mode == "worker":
        run_worker(sys.argv[2:])
        return
    if mode in ("user-prompt-submit", "stop", "session-end"):
        raw = sys.stdin.read()
        try:
            payload = json.loads(raw) if raw.strip() else {}
            if not isinstance(payload, dict):
                payload = {}
        except Exception:
            payload = {}
        if mode == "user-prompt-submit":
            handle_user_prompt_submit(payload)
        elif mode == "stop":
            handle_stop(payload)
        elif mode == "session-end":
            handle_session_end(payload)
        return
    emit_json({})


if __name__ == "__main__":
    main()
