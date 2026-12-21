# 外部账户与余额

面板的「外部账户」模块显示第三方平台的 API 余额/额度：DeepSeek、Kimi API（Moonshot）、智谱（BigModel）、MiniMax、阶跃星辰 StepFun、阶跃星辰 Step Plan（控制台 Token，未实测）。

**账户来源就是客户端自己的供应商配置**（`~/.kimi-code/config.toml`）。不需要向用户索取 key：面板每 60 秒读取客户端本地服务，拿到该供应商的 key 后直接请求厂商余额端点。key 只在面板内存中使用，不写文件、不进输出、不落盘；用户新增供应商后约 1 分钟自动显示，不需重装或重载。

## 三类供应商

| 类别 | 面板上的表现 |
|---|---|
| **已接入** | 常规列表里显示余额/额度，表头带「外部账户 · N 分钟前」 |
| **暂不支持余额查询** | 不进常规列表，只在模块的 ≡ 设置里列出并标注原因（厂商未开放接口 / 还没适配 / 没配 key） |
| **客户端托管账号**（`managed:kimi-code`） | 不列——它的额度显示在面板顶部的 5h/7d |

## 需要控制台 Token 或暂未适配的订阅额度

| 产品 | 状态 | 说明 |
|---|---|---|
| **阶跃星辰 Step Plan** | 手动添加可查（未实测） | 需要 `platform.stepfun.com` 控制台登录态的 `Oasis-Token`，不是模型 API Key；客户端自动发现时会提示需要控制台 Token，不会拿 API Key 去试控制台接口 |
| **火山方舟 Coding Plan / Agent Plan** | 暂未适配 | 官方接口需要账号 AK/SK 签名，推理 API Key 无法查询 |
| **阿里云百炼 Coding Plan / Token Plan** | 暂未适配 | 用量目前仅在控制台可见，没有公开额度查询接口 |

Step Plan 的端点与字段来自社区抓包，尚未在真实账号上验证；用户实测失败时请其提供脱敏报错，不要将“未实测”说成“已支持”。

## 探测（安装后跑一次，也可随时跑）

```bash
# macOS / Linux（Windows 用 <技能目录>\scripts\run.cmd，同参数）
bash <技能目录>/scripts/run.sh client-providers.mjs
```

输出按三类供应商汇总（`SUMMARY 探测 N 个：已接入外部账户… · 不支持余额查询… · 客户端托管账号…`）。退出码 1 表示探测不到客户端：客户端没开着，或补丁没装；先让用户打开客户端，刚更新过客户端则重装面板。脚本只读供应商名称、域名和 `has_api_key` 布尔值，不读取或输出 key。

## 用户要新增平台

在客户端里加供应商即可，本技能不存 key：
- 用户在客户端「模型设置」里添加；或
- 使用 CLI `kimi provider add` / `provider catalog`。
添加后告诉用户面板约一分钟内会自动显示，无需重装或重载。

## 用户问「我配的 X 怎么不显示」

先跑一次探测，按 SUMMARY 的三类如实解释（先给结论，再说明原因）：
- **暂不支持余额查询** → 该厂商没开放余额接口，不是没配上；面板已在模块设置里列出，不要承诺支持时间。
- **未配置 API key** → 客户端里那个供应商只填了地址、没填 key。
- **客户端托管账号** → Kimi Code 自己的账号，额度在面板顶部，不在外部账户重复显示。
- **一个都没有** → 用户还没在客户端里添加第三方供应商。

## 安全规则

1. **不要向用户索取 provider key**：面板从客户端配置读取，key 不经过对话。
2. 任何输出里不出现完整 key（尾 4 位可以，用于辨认）。
3. 只调用脚本内置的白名单端点（`src/providers.js` 适配表：api.deepseek.com / api.moonshot.cn / open.bigmodel.cn / minimaxi.com / api.stepfun.com / platform.stepfun.com），不手工构造其他请求。Step Plan 的 `Oasis-Token` 是控制台登录态凭据，只允许发往 `platform.stepfun.com`，不写日志、不进快照。
4. 若用户主动把 key 粘贴进对话，提醒对话记录会保留该 key、建议使用可轮换的 key，并说明面板不需要它。

## 加油包余额（Kimi 自己的账户）

面板标题行的余额走另一条链路，**活数据优先**：每 60 秒从客户端本地用量服务读取（`quota.extraUsage`，单位分），失败时沿用上次成功值。`wallet.js` 快照只是兜底——活数据未到位（刚打开面板 / 客户端未运行）或用户刚跑过「刷新余额」时才显示。

- 刷新快照：`bash <技能目录>/scripts/run.sh "<客户端>/Contents/Resources/desktop-dist/kcm/fetch-wallet.mjs" --out "<客户端>/Contents/Resources/desktop-dist/kcm/wallet.js"`
- 报「凭据已失效（401/403）」：请用户打开一次 Kimi Code 客户端（会自动续期凭据），再重试。
- 快照不反映两次刷新之间的消耗；安装补丁时会自动写一份。
- 凭据 token 只进请求头，不回显、不落盘；`wallet.js` 里只有余额数字。
