# 中南大学自动打卡排查与接口变化说明

> 整理时间：2026-12-31  
> 涉及项目：Windows 端 `C:\csu_dk_cli`（基于 `barkure/csu_dk_cli`）、iPhone 端 `ios_scriptable_csu_dk.js`  
> 说明：本文档仅记录已核实的排查事实、协议变化与后续建议，不包含账号密码、Cookie 或 Token 等敏感信息。

---

## 一、事件前因后果与时间线

| 时间 | 事件 | 现象 / 结果 |
| --- | --- | --- |
| **2026-12-02** | 本地部署双端自动打卡 | 拉取 `barkure/csu_dk_cli`（commit `797c1d3`）至 `C:\csu_dk_cli\`，创建虚拟环境、包装脚本 [auto_checkin.py](file:///C:/csu_dk_cli/auto_checkin.py) 及 Windows 计划任务 `CSU_Auto_Checkin`（每天 21:00 启动，随机等待 0～600 秒）；同时编写并验证 iPhone Scriptable 单文件脚本 [ios_scriptable_csu_dk.js](file:///C:/csu_dk_cli/ios_scriptable_csu_dk.js)（配合快捷指令 `21:00`、`21:04`、`21:08` 三时段概率触发）。 |
| **2026-12-03** | 修复首次隔天 Token 失效问题 | 隔天旧 `token`/`casual` 失效时，学校接口返回 HTTP `400 Bad Request`（不含 `code` 字段），原代码仅识别 `401/403`，未触发重登。修复后双端均恢复正常（日志记录 `2026-12-03 21:58:34` 打卡成功）。 |
| **2026-12-05 ~ 2026-12-06** | 上游仓库重写后清空 | 原仓库先提交 `72f3ab7` 用 Go 1:1 重写（协议未做任何修改），次日提交 `39dea19`（`rm`）删除全部 19 个文件并清空 `README.md`，此后无公开更新。 |
| **2026-12-03 ~ 2026-12-12** | 双端稳定运行期 | [checkin.log](file:///C:/csu_dk_cli/logs/checkin.log) 显示 Windows 端在 12-03、12-07、12-08、12-10、12-12 均正常自动打卡，12-06、12-09 检测到已打卡后自动跳过。 |
| **2026-12-18 起** | Windows 端开始失败（iOS 端仍正常） | 服务端对过期 Token 的返回改为 **HTTP `200` + `code: "203", message: "未登陆"`**。Windows Python 版因未将 `"203"` 纳入重登状态码，且存在 `pythonw.exe` 无控制台时 `sys.stdin.isatty()` 抛出 `AttributeError` 的 Bug，从此每日报错（12-30 还曾出现一次临时 `SSLEOFError`）；iPhone Scriptable 版因对所有非 `200`/`331` 返回均触发重登，继续正常自动打卡至 **2026-12-28**。 |
| **2026-12-29 起** | 新校验字段上线，旧打卡彻底失效 | 学校服务端在 `queryKqDkbc` 中引入每次轮换的防重放字段 `dkNonce` 及服务器时间戳 `fwqsj` 等字段，旧脚本的提交逻辑不再适配。月度考勤记录显示 12-29、12-30 均为手动打卡，12-31 尚未打卡。 |
| **2026-12-31** | 完成上游核查与只读接口探测 | 确认登录、Token 换取、状态查询、定位校验、月度统计等只读接口仍能走通，确认新增防重放/时间戳字段，停止逆向线上前端代码。 |

---

## 二、之前的自动化打卡实现原理

原方案（Python 版与 iPhone Scriptable 版逻辑一致）分为 6 个环节：

1. **CAS 统一身份认证**
   - 请求 `https://ca.csu.edu.cn/authserver/login?service=https://zhxg.csu.edu.cn/fdcwonsun/caslogin_h5.jsp`。
   - 从登录页 HTML 提取隐藏字段 `execution` 与 `pwdEncryptSalt`。
   - 构造 `64 位随机字符 + 密码`，使用 `pwdEncryptSalt` 作为密钥、随机 16 位字符作为 IV 执行 AES-CBC（PKCS7 填充，Base64 编码）加密后提交。
   - 登录成功后获取 `CASTGC` Cookie，并从回调页 `caslogin_h5.jsp` 的 JS 中解析 `uid` 与 `lzc`。

2. **换取业务 Token 与会话加密密钥**
   - 本地随机生成 16 位字母数字字符串 `casual`。
   - `POST https://zhxg.csu.edu.cn/znzhxgpt/basesys/rbac-yh/login-other`，传入双重 URL 编码后的 `yhzh`（`uid`）、`lzc` 以及 `caasual`（`casual`），换取业务 `token`。
   - 后续业务请求在请求头携带 `deviceType: 4`、`Authorization`、`token`、`AppCode: znzhxgpt`，请求体 JSON 使用 `casual[:8]` 作为密钥进行 **DES-ECB**（PKCS7 填充，输出十六进制字符串）加密。

3. **状态与班次查询**
   - `POST /znzhxgpt/qxj/qxj-padkglxx/queryKqDkbc`，请求体 `{"paramsData": {"dklb": "PA" | "LX"}}`。
   - 读取返回 `data` 中的 `sfydk`（是否已打卡）、`kdk`（是否可打卡）、`dkbc`（打卡班次）、`dksjfw`（打卡时间范围）、`lx`（类型）等字段，判断是否跳过或切换 `PA`/`LX`。

4. **定位测算与范围校验**
   - `POST /znzhxgpt/qxj/qxj-padkglxx/jcqqwzsjsfndk`，传入 `jd`、`wd`、`dklb`，读取 `canDk`、`pcMi`（距离偏差米数）、`fwMi`（允许半径）、`yxMc`（位置名称）。
   - 首次使用时通过内置楼栋表或球面三点交会法测算目标坐标并缓存到 `state.json`；日常打卡前在缓存坐标 30 米范围内随机偏移，并经校验接口确认 `canDk == true` 后才使用。

5. **打卡提交与结果复核**
   - `POST /znzhxgpt/qxj/qxj-padkglxx/xspadk`，仅提交 7 个字段：
     ```json
     {
       "jd": 经度,
       "wd": 纬度,
       "dkbc": "打卡班次",
       "dkdz": "地点名称",
       "smsy": "",
       "smfj": "",
       "sfwcdk": 0
     }
     ```
   - 提交后轮询 `queryKqDkbc`（延迟 `0s / 2s / 5s`）复核 `sfydk` 确认是否入库。

6. **双端定时随机调度**
   - **Windows 端**：任务计划 `CSU_Auto_Checkin` 每天 `21:00` 静默调用 `pythonw.exe` 运行 [auto_checkin.py](file:///C:/csu_dk_cli/auto_checkin.py)，随机 `sleep(0, 600)` 秒后执行打卡，实现 21:00～21:10 随机时间，日志写入 [checkin.log](file:///C:/csu_dk_cli/logs/checkin.log)。
   - **iPhone 端**：因 iOS 锁屏下长时间等待易被杀后台，改用快捷指令在 `21:00`（1/3 概率）、`21:04`（剩余 1/2 概率）、`21:08`（兜底 100%）三个时间点触发 [ios_scriptable_csu_dk.js](file:///C:/csu_dk_cli/ios_scriptable_csu_dk.js)，单次随机延迟 ≤ 50 秒，完成后推送本地通知并记录 `lastDoneDate` 避免重复打卡。

---

## 三、新旧接口核心区别对比

以下结果全部来自 2026-12-31 对**只读接口**的实测探测及本地日志分析（未调用 `xspadk` 等提交接口）：

| 环节 / 接口 | 旧版表现 | 当前实测表现 / 变化 | 状态 |
| --- | --- | --- | --- |
| **CAS 登录与回调** (`caslogin_h5.jsp`) | 返回 `uid` / `lzc`，设置 `CASTGC` | 逻辑一致，回调页脚本会跳转至 `/znzhxgpt_h5/?uid=...&lzc=...` | 正常 |
| **Token 换取** (`rbac-yh/login-other`) | HTTP `200`，`code: "200"`，返回 `token` | 完全一致，返回长度 943 的业务 `token` | 正常 |
| **DES-ECB 请求加密** | 使用 `casual[:8]` 加密 JSON 为 hex | 只读业务接口仍正常接收并解密 | 只读正常 |
| **过期 Token 响应** | 预期 `code: "401"/"403"`（12-03 曾出现 HTTP `400`） | 变为 **HTTP `200` + `code: "203", message: "未登陆"`** | **已变化** |
| **状态查询** (`queryKqDkbc`, PA) | 仅返回 `sfydk`、`kdk`、`dkbc`、`dksjfw`、`dksj`、`lx`、`bkyy` | **新增防重放与元数据字段**：`dkNonce`、`fwqsj`、`sfmdk`、`kqfwxx`、`bxwz`、`gz`；且 `sfydk`、`lx` 为整数 `0`/`1` | **已变化** |
| **状态查询** (`queryKqDkbc`, LX) | 无任务时返回 `code: "331"` | 返回 HTTP `200`，`code: "331", message: "当前没有打卡事项"` | 正常 |
| **定位校验** (`jcqqwzsjsfndk`) | 返回 `canDk`、`pcMi`、`fwMi`、`yxMc` | 字段结构未变，实测 `canDk: true`、`fwMi: 1000` | 正常 |
| **月度考勤查询** (`queryPadkKqAyListByXh`) | 返回 `bykq`（每日明细）与 `byhz`（汇总） | HTTP `200`，正常返回 31 天记录与汇总 | 正常 |
| **打卡提交** (`xspadk`) | 仅提交 7 个固定字段即可通过 | 服务端已上线防重放/时间戳字段，旧 7 字段逻辑已无法继续打卡；本次未调用提交接口 | **已失效（12-31 晚已适配，见第六节）** |

### 新增字段示例（2026-12-31 `queryKqDkbc` 只读实测返回）

```json
{
  "code": "200",
  "message": "成功",
  "data": {
    "fwqsj": 1798722242299,
    "sfmdk": 0,
    "dkbc": "校外租房打卡",
    "bkyy": null,
    "kqfwxx": [
      {
        "mc": "校外租房打卡范围（全校统一）",
        "dkfw": 1000,
        "kqdz": "学生申报并确认的租房坐标（自动取）"
      },
      {
        "mc": "长沙市内",
        "kqdz": "长沙市内"
      }
    ],
    "sfydk": 0,
    "lx": 1,
    "dkNonce": "70d5fb64512b4a08b4e838755068520d",
    "dksjfw": "20:00-23:30",
    "dksj": null,
    "gz": " ",
    "kdk": true,
    "bxwz": 0
  }
}
```

其中几个关键变化说明：

- **`dkNonce`**：32 位小写十六进制字符串，经连续请求实测**每次调用 `queryKqDkbc` 都会动态轮换**，属于典型的单次防重放随机值。
- **`fwqsj`**：13 位毫秒级服务器时间戳，用于时间窗口校验或参与请求校验。
- **`kqfwxx` / `sfmdk` / `bxwz` / `gz`**：新增的打卡范围规则列表及状态标识字段。
- **日志截断假象（解释 Windows 端 12-18 起的报错）**：Windows 版 [checkin.py](file:///C:/csu_dk_cli/csu_dk_cli/checkin.py) 将异常响应直接截断为前 160 个字符，而学校外层返回对象前面有一长串 `pageNo: -1, pageSize: -1, ... ywlx: null` 固定字段，真正的 `"code": "203", "message": "未登陆"` 被截掉没打印出来，看起来像字段解析异常。
- **Windows 端附带的本地 Bug**：在 [__main__.py](file:///C:/csu_dk_cli/csu_dk_cli/__main__.py) 中，`_resolve_username()` 与 `_prompt_password()` 调用了 `sys.stdin.isatty()` 而未先判断 `sys.stdin is not None`，在计划任务 `pythonw.exe` 无控制台环境下会直接抛出 `AttributeError: 'NoneType' object has no attribute 'isatty'`。

---

## 四、现在卡在哪里

### 1. 技术上的未知点
仅凭只读接口的返回值，只能确认学校在 `queryKqDkbc` 中增加了每次轮换的 `dkNonce` 和服务器时间戳 `fwqsj`，**无法得知新版提交阶段（`xspadk` 或可能新增的提交接口）到底如何使用这些字段**，例如：
- `dkNonce` / `fwqsj` 是直接放进请求体、请求头，还是与坐标/Token 一起参与签名或哈希；
- 是否更换了加密方式或增加了额外的二次加密、端点、定位/风控校验；
- 原开源仓库 `barkure/csu_dk_cli` 已于 2026-12-06 清空，没有现成的公开适配记录可参考。

### 2. 停止继续排查的边界原因
要补齐上述未知点，必须抓取并逆向分析中南大学线上前端 H5（`/znzhxgpt_h5/`）的 JavaScript 代码包，提取服务端新增的防重放、签名、加密或定位核验机制，进而恢复自动打卡。  
由于不能对第三方在线系统进行逆向以提取或绕过其访问控制、防自动化及定位核验逻辑，本次排查停在只读接口审计阶段，不再继续逆向前端或改造自动提交脚本。

---

## 五、后续可选的合规方案

1. **改为“每日未打卡提醒”（推荐）**
   - 保留已证实仍正常工作的只读接口（CAS 登录、`queryKqDkbc`），每天 `21:00` 仅检查当天是否已完成打卡。
   - 若尚未打卡，向手机/电脑发送通知提醒，并附上学校官方 H5 页面链接，由本人手动完成定位打卡；顺便修复 Windows 端 `code: "203"` 重登与 `sys.stdin is None` 的报错问题。
2. **清理失效的自动任务**
   - 停用或删除 Windows 计划任务 `CSU_Auto_Checkin`，并关闭 iPhone 快捷指令中的 3 个定时自动化，避免每天继续无效重试和报错打扰。

---

## 六、2026-12-31 晚：新版协议已核验并完成适配

对照智慧学工 H5（`/znzhxgpt_h5/`）前端代码包（`ywViews-qxjlfx-dk-index.*.js`、`ywViews-qxjlfx-lxsq-index.*.js`）后确认了 12-29 之后的提交逻辑：

- `queryKqDkbc` 返回的 `dkNonce` 与 `fwqsj` 用于打卡提交：`dkNonce` 原样放入提交体；`fwqsj` 只在前端用于换算服务器时钟偏移，不直接提交。
- 普通 PA 打卡的 `xspadk` 新版提交字段（前端 `doDk`）：

  ```json
  {
    "jd": 经度,
    "wd": 纬度,
    "dkbc": "打卡班次",
    "dkdz": "地点名称",
    "dksf": "湖南省",
    "dkcs": "长沙市",
    "dkNonce": "32 位十六进制",
    "accuracy": -1,
    "dwsj": 1798723008496,
    "dwly": "unknown",
    "wxCode": ""
  }
  ```

- `dwsj = 定位时刻 + (fwqsj - 拉取票据时的本机时间)`，即服务器时钟下的定位时间。
- `dkNonce` 每次调用 `queryKqDkbc` 都会轮换，前端在非新取票据超过 4 分钟时会重新拉取状态换取新 nonce；提交失败后前端也会重新刷新票据。
- 过期 token 仍是 `HTTP 200 + code "203"`（未登陆），前端对 `203/2031` 均重新登录。
- `sfwcdk` 只在留校（LX）外出打卡等额外分支出现，普通打卡不传；旧字段 `smsy`、`smfj` 已不再发送。

已据此更新 Windows Python 版（`csu_dk_cli/zhxg.py`、`checkin.py`、`__main__.py`、`auto_checkin.py`）与 iPhone Scriptable 版（`ios_scriptable_csu_dk.js`），并补充了 README 与测试。2026-12-31 21:18:23 用新协议实际提交成功，`--status` 复核显示当天已打卡。
