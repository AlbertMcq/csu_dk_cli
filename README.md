# csu-dk-cli

中南大学智慧学工每日定位打卡命令行工具（已适配 2026-12 新版提交协议）。

## 使用

首次运行（交互输入学号和密码）：

```bash
uv sync
uv run csu-dk
```

Windows 下也可以直接双击 `login.bat`，它会以 `--status` 模式登录并查询今日状态，首次使用或登录态过期时输入密码即可。

日常使用：

```bash
uv run csu-dk              # 登录、查询状态并按需打卡
uv run csu-dk --status     # 仅查询今日状态，不提交打卡
uv run csu-dk --logout     # 清除本地缓存的登录态和定位信息
```

计划任务 `CSU_Auto_Checkin` 每天 21:00 启动 `auto_checkin.py`，随机等待 0～600 秒后执行打卡。`checkin_now.bat` 可立即执行一次（不等随机延迟）。

登录态、Cookie、已测坐标保存在 `~/.csu_dk/state.json`（不保存密码），后续运行直接复用。业务 token 隔天失效时，脚本会用 CAS 的 `CASTGC` Cookie 自动续期；`CASTGC` 约 14 天有效，过期后日志会提示“登录态已失效”，此时运行一次 `login.bat` 输入密码刷新即可。

## 新版协议（2026-12 起）

- 过期 token 的返回变为 **HTTP 200 + `code: "203", message: "未登陆"`**（另有 `2031` 其他设备登录），两者都会触发重新登录并重试。
- 提交前重新调用 `queryKqDkbc` 获取最新的 `dkNonce` 与 `fwqsj`（`dkNonce` 每次查询都会轮换）。
- `xspadk` 提交字段：`jd`、`wd`、`dkbc`、`dkdz`、`dksf`、`dkcs`、`dkNonce`、`accuracy`、`dwsj`、`dwly`、`wxCode`。
- `dwsj = 定位时刻 + (fwqsj - 本机当前时刻)`，即服务器时钟下的定位时间。
- 提交失败时会先复核是否已入库；未入库则重新取票再试一次。
- 省市默认 `湖南省` / `长沙市`，`dwly` 默认 `unknown`，`accuracy` 默认 `-1`。如地址不在长沙，可在 `~/.csu_dk/state.json` 对应账号记录中设置 `dksf`、`dkcs`、`dwly`、`accuracy` 覆盖。
- `queryKqDkbc` 返回的 `sfydk`、`lx` 为 `0/1` 整数，脚本按布尔语义兼容处理；`fwqsj`、`dkNonce`、`sfmdk`、`kqfwxx`、`bxwz`、`gz` 为 2026-12-29 前后新增字段。

## 文件说明

| 文件 | 说明 |
| --- | --- |
| `csu_dk_cli/` | Python 包（`cas.py` 登录、`zhxg.py` 业务接口、`checkin.py` 打卡流程、`state.py` 状态缓存、`buildings.py` 定位测算） |
| `auto_checkin.py` | 定时任务包装脚本，带随机延迟与失败重试，日志在 `logs/checkin.log` |
| `checkin_now.bat` | 立即执行一次打卡 |
| `login.bat` | 交互登录 / 状态检查 |
| `ios_scriptable_csu_dk.js` | iPhone Scriptable 单文件版（已同步适配新版协议；仓库内为脱敏版本，`USERNAME` / `PASSWORD` 需在本机填写，`DEFAULT_JD` / `DEFAULT_WD` 留空时会自动定位） |

退出码：`0` 成功/已打卡/无需打卡，`2` 不在打卡时段，`1` 失败。

## 许可证

[MIT](LICENSE)
