"""中南大学每日定时随机时间自动打卡包装脚本。

由 Windows 任务计划程序在每天 21:00 启动，随机等待 0~10 分钟（0~600 秒）后调用 csu_dk_cli 完成打卡，
并将结果写入 C:\\csu_dk_cli\\logs\\checkin.log。
"""
from __future__ import annotations

import argparse
import io
import random
import sys
import time
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
LOG_DIR = ROOT_DIR / "logs"
LOG_FILE = LOG_DIR / "checkin.log"

if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from csu_dk_cli.__main__ import main as cli_main  # noqa: E402


def log(message: str) -> None:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {message}"
    with LOG_FILE.open("a", encoding="utf-8") as f:
        f.write(line + "\n")
    if sys.stdout is not None:
        print(line, flush=True)


def run_once(argv: list[str]) -> tuple[int, str]:
    buf = io.StringIO()
    with redirect_stdout(buf), redirect_stderr(buf):
        rc = cli_main(argv)
    return rc, buf.getvalue().strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="CSU 自动定位打卡定时包装脚本")
    parser.add_argument("--max-delay", type=int, default=600, help="最大随机延迟秒数（默认 600 秒 = 10 分钟）")
    parser.add_argument("--no-delay", action="store_true", help="跳过随机等待，立即执行")
    parser.add_argument("--status", action="store_true", help="仅查询今日打卡状态，不提交打卡")
    parser.add_argument("--retries", type=int, default=2, help="遇到非登录类错误时的重试次数（默认 2 次）")
    args = parser.parse_args()

    if not args.no_delay and not args.status and args.max_delay > 0:
        delay = random.randint(0, args.max_delay)
        target_time = (datetime.now() + timedelta(seconds=delay)).strftime("%H:%M:%S")
        log(f"定时任务已启动，将随机等待 {delay} 秒，预计于 {target_time} 执行打卡")
        time.sleep(delay)

    cli_args = ["--status"] if args.status else []
    max_attempts = 1 if args.status else max(1, args.retries + 1)

    for attempt in range(1, max_attempts + 1):
        rc, output = run_once(cli_args)
        summary = output.replace("\n", " | ") if output else "(无输出)"
        log(f"第 {attempt}/{max_attempts} 次执行结束（exit={rc}）：{summary}")

        if rc == 0:
            return 0
        if rc == 2:
            # 不在打卡时段或仅查询状态
            return 2
        if any(kw in output for kw in ("密码", "验证码", "锁定", "冻结", "未提供学号", "未登陆", "登录态", "频繁")):
            log("检测到登录态失效或认证受限，请重新运行 login.bat 登录后再试。")
            return rc
        if attempt < max_attempts:
            wait_s = 30 * attempt
            log(f"将在 {wait_s} 秒后重试...")
            time.sleep(wait_s)

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
