# 架构决策记录（ADR）索引

本目录保存本仓库的架构决策记录（Architecture Decision Records）。每项决策一个文件、编号递增；**ADR 是决策的唯一真源**，其它文档只保留摘要与本索引链接，不复写正文（唯一副本原则见 [`AGENTS.md`](../../AGENTS.md)）。

## 命名与编号

- 文件名：`NNNN-kebab-case-title.md`，`NNNN` 为 4 位十进制编号（`0001` 起），不复用、不跳号。
- 标题：`# ADR-NNNN：<一句话决策主题>`。
- 编号按创建顺序分配；被否或撤回的提案若曾占号，保留占位说明，不把编号让给新提案。
- 一项 ADR 只记录一个决策范围；拆分时新开编号，并在旧 ADR 中标注 `Amended` / `Superseded`。

## 状态机

| 状态 | 含义 | 进入条件 |
|---|---|---|
| Proposed | 草案/框架，待证据或维护者决策；允许修改结构与候选，不对外承诺 | 建档 |
| Accepted | 已拍板：写清结论、被否选项、已知缺口、回滚路径与重评触发条件 | 满足该 ADR 的解锁清单 + 维护者确认 |
| Amended | 原决策仍有效，但范围或细节有增量修订 | 记增量与生效日期，保留原结论 |
| Superseded | 被新 ADR 取代 | 新 ADR 生效并在双方互相链接 |

状态为 `Proposed` 时**不得**按 `Accepted` 实现或对外承诺；证据不足但需收口时，只能 `Accepted` 为「暂缓 / 降级 / 不实现」。

## 索引

| 编号 | 标题 | 状态 | 日期 | 来源 | 摘要 |
|---|---|---|---|---|---|
| [ADR-0001](./0001-deeplink-credential-model.md) | BOOTH deeplink 的凭据模型、scheme / 桥接与扩展边界 | Proposed | 2026-12-24 | [#119](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/119)（父任务 [#116](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/116)） | [#118](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118) E1/E4 已回填：最小权限模型 A 判 No-go，拟定模型 B（离线 `.crx`/`.xpi` 扩展 + `boothvault://`）为主路径、官方 BLM 协议 opt-in 接管为免 Cookie 辅助路径；MSRV 1.90、Win+macOS 首期、免费+已购目标（已购待 E1-6 核验），就绪待维护者终签 Accepted |

## 后续 ADR 占位

- **ADR-0002（未创建，暂不占号）**：预留给 #119 决策落地后派生的独立决策，例如方案选定后的 `dlurl` 兑换与桥接实现边界、或扩展发布与权限评审。是否拆分由维护者在 #119 决定；创建前不写入索引，也不在本文件预写结论。
- 与 #116 下其它子任务（#117 输入解析、#118 证据采集、#120–#122 实现单）的关系：实现单以本 ADR 及其后续 ADR 为准；输入解析（#117 / [PR #123](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/pull/123)）不依赖 A/B 选型，可独立合入。

## 相关文档与约定

- 现状与架构边界：`docs/ARCHITECTURE.md`。其 ADR 表待 ADR-0001 进入 `Accepted` 后统一补链接，避免在 `Proposed` 阶段预写结论。
- 证据：ADR-0001 的 E0 已核实结论已回填正文；完整报告与原始抓包仅保留在 [#118 评论](https://github.com/VRChatCN-Kipfel/booth-vault-toolhub/issues/118#issuecomment-7822017075)，**不复制进仓库**（除非维护者另行同意；原始抓包可能含会话与签名等敏感材料）。
- 变更记录：每个 ADR 末尾维护「变更记录」；状态变更时同步本索引的「状态/日期」列。
- 引用检查：本文与各 ADR 的相对链接以 `docs/adr/` 为基准解析；合并前检查无失效相对链接与机器相关路径。
