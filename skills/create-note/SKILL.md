---
name: create-note
description: >-
  Create, update, or reorganize technical interview ("八股") notes in the user's
  Obsidian vault configured by PI_NOTE_ROOT using a strict
  300-500 Chinese character main-card format, flat sub-note splitting, Mermaid
  blue-gray diagrams, and incremental MOC routing without full-vault scans. Use
  whenever the user asks to create, add, ingest, or reorganize a technical note
  or invokes /create-note.
---

# Create Note（八股主卡 + 扁平子卡增量入库技能）

本技能用于向 `$PI_NOTE_ROOT/21_八股` 新增、补充或重构技术八股文档。`PI_NOTE_ROOT` 是 `21_八股` 的上级目录；若未设置或目标目录不存在，先向用户确认，不要搜索家目录。核心原则：**不全局扫描整库**，通过「专题 MOC 路由 + 主卡速查 + 扁平子卡深挖」低成本维护知识网络。

## 1. 增量入库工作流（零全局扫描）

1. **定位专题 MOC**：根据内容所属专题，**只读取 1 份对应专题 MOC**（如 `JS 基础.md`、`React.md`、`Vue.md`、`CSS.md`、`HTML.md`、`TypeScript.md`、`浏览器.md`、`计算机网络.md`、`Web 安全.md`、`Web性能优化.md`、`工程化.md`、`设计模式与架构.md`、`RAG.md`、`MySQL.md`、`后端与中间件.md`）。若不确定专题，先读 `_八股总览.md`。
2. **局部关联检索**：从专题 MOC 的「主卡 + 关键词」列表中挑出最相关的 **1~3 篇已有主卡**并读取，禁止扫描整个目录。
3. **决策落位**：
   - **已有主卡的细节补充** → 新建扁平子卡 `主主题-子维度.md`，并只在所属主卡的 `## 5 延伸阅读` 加 1 行链接（不动 MOC）。
   - **独立新知识点** → 新建主卡 `主题名.md`（若正文 > 500 字则同步拆分扁平子卡），在专题 MOC 补 1 行 `- [[主题名]] — 关键词1、关键词2、关键词3`。
   - **覆盖/更新旧卡结论** → 直接精简更新旧主卡，把旧卡溢出的详细内容下沉到子卡。
4. **最小化双向链接**：
   - 新主卡在正文或 `## 5 延伸阅读` 主动链出 1~3 个相关旧主卡；
   - 仅当新内容直接补充了旧主卡的核心结论或高频坑时，才去旧主卡的 `## 5 延伸阅读` 补 1 行；其余弱关联依赖 Obsidian 反向链接（Backlinks），不手工全网同步。
5. **自动校验**：从本技能目录运行校验脚本，验证字数区间与断链：
   ```bash
   python3 scripts/check_note.py "$PI_NOTE_ROOT/21_八股/主题名.md"
   ```

## 2. 主卡固定结构（正文严格 300–500 字，不含 YAML 与 Mermaid 代码）

```markdown
---
type: 八股主卡
topic: JS # JS / CSS / HTML / React / Vue / TypeScript / 浏览器 / 网络 / 安全 / 性能 / 工程化 / 设计模式 / AI / 数据库 / 后端
priority: P0 # P0必背 / P1高频 / P2了解
---

## 1 是什么
（50–80 字）一句话本质定义 + 解决的核心痛点（Why）。

## 2 核心原理
（100–150 字）3~5 条核心机制/流程/数据结构结论。需要图示时在此放 1 张核心 Mermaid 图。

## 3 怎么用 / 适用场景
（80–120 字）典型场景、何时用/不用，以及 ≤ 8 行的极简用法或精简对比表。

## 4 注意点 & 高频坑
（80–120 字）2~4 条最易踩坑点、边界条件或面试高频追问结论。

## 5 延伸阅读
- [[主题-子维度1]]：一句话说明包含内容
- [[相关旧主卡]]：一句话说明关联点
```

## 3. 扁平子卡拆分规范（方案 B）

- **触发条件**（满足任一即拆）：正文 > 500 字；单段代码 > 10 行；多维度大表格；源码逐行解析；长实战案例；可独立成题的深挖追问。
- **同目录扁平命名**：`主主题-子维度.md`（例如 `事件循环-Node事件循环.md`），与主卡同在 `21_八股/` 下。
- **顶部回链**：每个子卡第一行必须写：
  ```markdown
  > 上级主卡：[[主主题]]
  ```
- **零信息丢失**：重构旧长文档时，原文档中的代码、表格、图示外链（如阿里云 OSS 图片）和细节必须完整迁移至子卡，不得丢弃。

## 4. 图文风格规范（Mermaid 技术蓝灰极简风）

- **按需配图**：仅在涉及「执行流程/流水线、跨角色时序、状态流转、内存/数据结构引用」时配图；纯概念对比用小表格，不为画图而画图。
- **数量上限**：主卡最多 **1 张**总览图；复杂细节图放子卡。
- **固定 4 图型**：
  - 流程/管道：`flowchart LR`（优先横向，≤ 7 节点）
  - 跨端交互：`sequenceDiagram`
  - 状态机：`stateDiagram-v2`
  - 内存/指针/层级：`flowchart TD`
- **固定 4 色低饱和语义配色**：
  - 主流程/核心实体（雾蓝）：`fill:#DBEAFE,stroke:#2563EB,color:#1E3A8A`
  - 关键机制/决策点（琥珀）：`fill:#FEF3C7,stroke:#D97706,color:#78350F`
  - 产出/命中/成功（薄荷绿）：`fill:#D1FAE5,stroke:#059669,color:#064E3B`
  - 风险/阻塞/坑点（浅珊瑚红）：`fill:#FEE2E2,stroke:#DC2626,color:#7F1D1D`
  - 中性/已释放（浅灰）：`fill:#F8FAFC,stroke:#64748B,color:#334155`
- **图文互证**：节点文案 ≤ 8 字、箭线动词 ≤ 6 字；每张图下方必配一行 `> 图解：...`（≤ 35 字总结路径口诀）。
