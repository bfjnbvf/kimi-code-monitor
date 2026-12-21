# 用量监控面板更新记录

## v4.0.0（2026-12-18）

- 面板接入统一 JSON 组件注册表和生命周期管理。
- 设置中的中英文切换会约在一秒内自动同步到面板，无需手动刷新。
- 外部账户整宽列表显示各额度窗口的重置时间（[PR #22](https://github.com/bfjnbvf/kimi-code-monitor/pull/22)）。
- 支持手动添加阶跃星辰 Step Plan 控制台 Token 查询（未实测），明确提示火山方舟与阿里云百炼的额度边界；周额度标签统一为 `7d`（[PR #23](https://github.com/bfjnbvf/kimi-code-monitor/pull/23)、[#28](https://github.com/bfjnbvf/kimi-code-monitor/issues/28)）。
- Step Plan 空字符串比例不再误报为已用 100%；收藏 HTML 移除 `ping` 外发属性。

### 感谢

感谢 **@YunfanGoForIt** 提交外部账户重置时间显示与额度边界识别改进，感谢 **@liuendong** 反馈周额度标签口径问题。
