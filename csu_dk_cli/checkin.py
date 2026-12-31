"""打卡流程。"""
from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from . import buildings
from .cas import PasswordRequiredError
from .zhxg import ZhxgClient, generate_casual

OK_CODE = "200"
NO_TASK_CODE = "331"
BUSINESS_CODES = frozenset({OK_CODE, NO_TASK_CODE})
# 2026-12-18 起，过期 token 返回 HTTP 200 + code "203"（未登陆）；
# "2031" 为账号在其他设备登录，也需要重新换取 token。
AUTH_CODES = frozenset({"203", "2031", "401", "403"})
RETRY_HTTP_STATUSES = frozenset({"400", "401", "403"})

JITTER_METERS = 30.0
JITTER_ATTEMPTS = 2
VERIFY_DELAYS = (0.0, 2.0, 5.0)
OTHER_DEFAULT_DKDZ = "长沙市"

# 新版提交协议里的定位审计字段。中南大学校外租房打卡均在长沙，默认值可在
# ~/.csu_dk/state.json 的账号记录中通过 dksf / dkcs / dwly / accuracy 覆盖。
DEFAULT_DKSF = "湖南省"
DEFAULT_DKCS = "长沙市"
DEFAULT_DWLY = "unknown"
DEFAULT_ACCURACY = -1

_SHANGHAI_TZ = timezone(timedelta(hours=8))


@dataclass
class CheckinOutcome:
    status: str
    message: str
    dksj: str | None = None
    window: str = ""
    dkdz: str = ""

    @property
    def exit_code(self) -> int:
        if self.status in {"success", "skipped", "no_task"}:
            return 0
        if self.status == "waiting":
            return 2
        return 1


def _dklb_for_type(lx) -> str:
    return "LX" if str(lx or "") == "2" else "PA"


def _flag(value) -> bool:
    """兼容 0/1、true/false 以及字符串形式的布尔字段。"""
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "y"}
    return bool(value)


def _describe_response(response: dict) -> str:
    """只提取业务 code/message，避免外层固定字段把真正的错误截掉。"""
    code = response.get("code")
    message = str(response.get("message") or "").strip()
    status = response.get("status")
    if code in (None, ""):
        return f"HTTP {status}" if status not in (None, "") else "响应缺少 code 字段"
    return f"code={code}，{message}" if message else f"code={code}"


def _audit_fields(state: dict) -> dict:
    raw_accuracy = state.get("accuracy", DEFAULT_ACCURACY)
    try:
        accuracy = float(raw_accuracy)
        if accuracy.is_integer():
            accuracy = int(accuracy)
    except (TypeError, ValueError):
        accuracy = DEFAULT_ACCURACY
    return {
        "dksf": str(state.get("dksf") or DEFAULT_DKSF),
        "dkcs": str(state.get("dkcs") or DEFAULT_DKCS),
        "dwly": str(state.get("dwly") or DEFAULT_DWLY),
        "accuracy": accuracy,
    }


def _outside_window(data: dict) -> bool:
    reason = str(data.get("bkyy") or "")
    return not _flag(data.get("kdk")) and any(text in reason for text in ("未到", "不在打卡时间", "不在时间段"))


def _coords_from(state: dict) -> tuple[float, float] | None:
    jd, wd = state.get("jd"), state.get("wd")
    if jd is None or wd is None:
        return None
    try:
        return (float(jd), float(wd))
    except (TypeError, ValueError):
        return None


def _persist_client(state: dict, client: ZhxgClient) -> None:
    state["token"] = client.token
    state["casual"] = client.casual
    state["cookies"] = client.export_cookies()


def _login_with_fallback(
    client: ZhxgClient,
    username: str,
    password: str | None,
    password_provider: Callable[[], str] | None,
) -> None:
    """优先用已有 CAS Cookie 免密换取 token；失效后再使用密码登录。"""
    if client.has_login_cookie():
        try:
            client.login(username, None)
            return
        except PasswordRequiredError:
            pass

    actual_password = password
    if not actual_password and password_provider is not None:
        actual_password = password_provider()
    client.login(username, actual_password)


def _query_status(client: ZhxgClient, dklb: str, state: dict) -> tuple[dict, str]:
    response = client.dk_status(dklb=dklb)
    code = str(response.get("code") or "")
    if code in AUTH_CODES:
        return response, dklb
    data = response.get("data") or {}
    lx = str(data.get("lx") or "")
    if lx:
        state["lx"] = lx
    expected = _dklb_for_type(lx) if lx else dklb
    if expected != dklb:
        return client.dk_status(dklb=expected), expected
    if code not in BUSINESS_CODES:
        alternate = "LX" if dklb == "PA" else "PA"
        fallback = client.dk_status(dklb=alternate)
        fallback_code = str(fallback.get("code") or "")
        if fallback_code in BUSINESS_CODES or fallback_code in AUTH_CODES:
            return fallback, alternate
    return response, dklb


def _jitter_coord(client: ZhxgClient, coord: tuple[float, float],
                  dklb: str, radius: float) -> tuple[float, float]:
    if radius <= 0:
        return coord
    for _ in range(JITTER_ATTEMPTS):
        point = buildings.scatter(coord, radius)
        try:
            judged = buildings.verdict(client, point, dklb)
        except Exception:
            continue
        if judged.get("canDk"):
            return point
    return coord


def _recent_dz(client: ZhxgClient) -> str:
    try:
        today = datetime.now(_SHANGHAI_TZ).strftime("%Y-%m-%d")
        response = client.month_stats(today)
        if str(response.get("code")) != OK_CODE:
            return ""
        rows = (response.get("data") or {}).get("bykq") or []
        valid = [
            row for row in rows
            if isinstance(row, dict) and row.get("dz")
            and today[:7] + "-01" <= str(row.get("rq") or "") <= today
        ]
        return str(max(valid, key=lambda row: row["rq"])["dz"]) if valid else ""
    except Exception:
        return ""


def _confirm_submit(client: ZhxgClient, dklb: str) -> tuple[bool, str | None]:
    for delay in VERIFY_DELAYS:
        if delay > 0:
            time.sleep(delay)
        try:
            response = client.dk_status(dklb=dklb)
        except Exception:
            continue
        if str(response.get("code") or "") == OK_CODE:
            data = response.get("data") or {}
            if _flag(data.get("sfydk")):
                return True, data.get("dksj")
    return False, None


def _fresh_ticket(client: ZhxgClient, dklb: str) -> tuple[dict | None, dict]:
    """提交前重新查询一次状态，拿到最新的 dkNonce / fwqsj。

    新版接口每次 queryKqDkbc 都会轮换 dkNonce，且 nonce 只在很短时间（前端按
    4 分钟）内可用，所以必须在提交前一刻重新取票。
    """
    response = client.dk_status(dklb=dklb)
    if str(response.get("code") or "") != OK_CODE:
        return None, response
    data = response.get("data") or {}
    if _flag(data.get("sfydk")) or not data.get("dkNonce"):
        return None, response
    return data, response


def _submit_at(client: ZhxgClient, data: dict, dklb: str,
               coord: tuple[float, float], name: str, window: str,
               audit: dict) -> CheckinOutcome:
    located_at = int(time.time() * 1000)
    last_error = ""

    for _attempt in range(2):
        ticket, ticket_response = _fresh_ticket(client, dklb)
        if ticket is None:
            ticket_data = ticket_response.get("data") or {}
            if str(ticket_response.get("code") or "") == OK_CODE and _flag(ticket_data.get("sfydk")):
                return CheckinOutcome(
                    status="success",
                    message="打卡成功（复核已记录）",
                    dksj=ticket_data.get("dksj"),
                    window=window,
                    dkdz=name,
                )
            if str(ticket_response.get("code") or "") == OK_CODE and not ticket_data.get("dkNonce"):
                last_error = "学校状态接口未返回 dkNonce（接口可能再次变化）"
            else:
                last_error = f"提交前获取打卡票据失败：{_describe_response(ticket_response)}"
            break

        fetched_at = int(time.time() * 1000)
        try:
            server_offset = float(ticket.get("fwqsj")) - fetched_at if ticket.get("fwqsj") else 0.0
        except (TypeError, ValueError):
            server_offset = 0.0
        # 与前端一致：dwsj = 定位时刻 + (服务器时间 - 本机时间)，即服务器时钟下的定位时间。
        dwsj = int(round(located_at + server_offset))

        result = client.submit_dk(
            jd=coord[0],
            wd=coord[1],
            dkbc=str(ticket.get("dkbc") or data.get("dkbc") or ""),
            dkdz=name,
            dk_nonce=str(ticket.get("dkNonce") or ""),
            dksf=audit["dksf"],
            dkcs=audit["dkcs"],
            accuracy=audit["accuracy"],
            dwsj=dwsj,
            dwly=audit["dwly"],
            wx_code="",
        )
        if str(result.get("code") or "") == OK_CODE:
            confirmed, dksj = _confirm_submit(client, dklb)
            if confirmed:
                return CheckinOutcome(
                    status="success",
                    message=f"打卡成功（{dksj or '已确认'}）",
                    dksj=dksj,
                    window=window,
                    dkdz=name,
                )
            return CheckinOutcome(
                status="failed",
                message="提交已返回成功，但复核尚未查到已打卡记录，请稍后运行 --status 确认",
                window=window,
                dkdz=name,
            )

        last_error = _describe_response(result)
        if str(result.get("code") or "") in AUTH_CODES:
            break

        # 部分失败（如响应丢失）时先确认是否其实已经入库；未入库则重新取 nonce 再试一次。
        try:
            check = client.dk_status(dklb=dklb)
        except Exception:
            check = {}
        check_data = check.get("data") or {}
        if str(check.get("code") or "") == OK_CODE and _flag(check_data.get("sfydk")):
            return CheckinOutcome(
                status="success",
                message="打卡成功（复核已记录）",
                dksj=check_data.get("dksj"),
                window=window,
                dkdz=name,
            )

    return CheckinOutcome(
        status="failed",
        message=f"提交失败：{last_error or '未知错误'}",
        window=window,
        dkdz=name,
    )


def run(
    username: str,
    password: str | None = None,
    state: dict | None = None,
    *,
    status_only: bool = False,
    jitter_meters: float = JITTER_METERS,
    password_provider: Callable[[], str] | None = None,
    client_factory: Callable[..., ZhxgClient] | None = None,
) -> tuple[CheckinOutcome, dict]:
    """执行登录、状态查询与打卡，返回结果和更新后的状态字典。"""
    current = dict(state or {})
    if client_factory is not None:
        client = client_factory(current)
    else:
        client = ZhxgClient(
            casual=current.get("casual"),
            token=current.get("token"),
            cookies=current.get("cookies"),
        )

    dklb = _dklb_for_type(current.get("lx"))
    if not client.token:
        _login_with_fallback(client, username, password, password_provider)
        _persist_client(current, client)

    response: dict = {}
    code = ""
    for attempt in range(2):
        response, dklb = _query_status(client, dklb, current)
        code = str(response.get("code") or "")
        if code in BUSINESS_CODES:
            break
        http_status = str(response.get("status") or "")
        needs_reauth = code in AUTH_CODES or http_status in RETRY_HTTP_STATUSES or not code
        if not needs_reauth or attempt == 1:
            break
        client.token = None
        client.casual = generate_casual(16)
        _login_with_fallback(client, username, password, password_provider)
        _persist_client(current, client)

    if code == NO_TASK_CODE:
        return CheckinOutcome(status="no_task", message="今日无需打卡", dkdz=current.get("dkdz") or ""), current
    if code != OK_CODE:
        return CheckinOutcome(
            status="failed",
            message=f"业务接口返回异常：{_describe_response(response)}",
            dkdz=current.get("dkdz") or "",
        ), current

    data = response.get("data") or {}
    window = str(data.get("dksjfw") or current.get("dksjfw") or "")
    if window:
        current["dksjfw"] = window
    if data.get("lx") is not None and str(data.get("lx")) != "":
        current["lx"] = str(data["lx"])
    _persist_client(current, client)

    if _flag(data.get("sfydk")):
        dksj = data.get("dksj")
        return CheckinOutcome(
            status="skipped",
            message=f"今日已打卡（{dksj or '—'}）",
            dksj=dksj,
            window=window,
            dkdz=current.get("dkdz") or "",
        ), current

    if not _flag(data.get("kdk")):
        reason = str(data.get("bkyy") or "未知原因")
        if reason.strip().rstrip("。！!") in {"您无需打卡", "无需打卡"}:
            return CheckinOutcome(
                status="no_task",
                message="今日无需打卡",
                window=window,
                dkdz=current.get("dkdz") or "",
            ), current
        status = "waiting" if _outside_window(data) else "failed"
        return CheckinOutcome(
            status=status,
            message=f"当前不可打卡：{reason}",
            window=window,
            dkdz=current.get("dkdz") or "",
        ), current

    if status_only:
        return CheckinOutcome(
            status="waiting",
            message="今日尚未打卡，当前处于可打卡时段",
            window=window,
            dkdz=current.get("dkdz") or "",
        ), current

    lx = str(data.get("lx") or current.get("lx") or "")
    audit = _audit_fields(current)
    if lx == "3":
        coord = _coords_from(current) or buildings.base()
        current["jd"], current["wd"] = coord
        target = buildings.scatter(coord, jitter_meters) if jitter_meters > 0 else coord
        name = _recent_dz(client) or current.get("dkdz") or OTHER_DEFAULT_DKDZ
        return _submit_at(client, data, dklb, target, name, window, audit), current

    cached = _coords_from(current)
    location = (client.check_location(*cached, dklb=dklb).get("data") or {}) if cached else {}
    coord = cached if cached and location.get("canDk") else None
    save_coord = coord
    if coord is None:
        coord, school_name, measured, source = buildings.for_student(
            client, current.get("dkdz") or "", dklb
        )
        location = measured
        save_coord = None if source == "base_accepted" else coord
        if school_name:
            current["dkdz"] = school_name
    if location.get("yxMc"):
        current["dkdz"] = str(location["yxMc"])
    if save_coord is not None:
        current["jd"], current["wd"] = save_coord

    if coord is None or not location.get("canDk"):
        dist = location.get("pcMi")
        message = (
            f"位置校验未通过：{location.get('msg') or location.get('reason') or '—'}"
            f"（距 {location.get('yxMc') or '?'} {dist if dist is not None else '?'} 米）"
        )
        if lx == "2":
            message += "；留校学生外出时请在学校 App 申请外出打卡"
        return CheckinOutcome(
            status="failed",
            message=message,
            window=window,
            dkdz=current.get("dkdz") or "",
        ), current

    target = _jitter_coord(client, coord, dklb, jitter_meters)
    name = str(location.get("yxMc") or current.get("dkdz") or "")
    return _submit_at(client, data, dklb, target, name, window, audit), current
