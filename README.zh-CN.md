# dsh-compaction-policy

[English](<README.md>) · [开发与宿主测试](<CONTRIBUTING.md>) · [安全说明](<SECURITY.md>)

**DeepSeek Harness 的实验性全局压缩策略。** 保留官方 Basic 摘要、checkpoint 记录、工具配对、token meter、UI 事件协议、原生 `/compact` 和溢出恢复；只调整主动压缩预算、范围与无进展重试，**不必切换特殊预设**。

**实验性 v0.2.4。** 已移植到 DSH **0.3.0-rc.1** 宿主代。bundle 按范围准入 DSH **`^0.3.0-rc.1`** 宿主线（该版本起的 0.3.x，含后续 rc）与 Cordis **`4.2.x`**；策略再在运行时校验七个 Basic 方法指纹，全部与已验证实现一致才启用。只改版本号的宿主升级无需更新插件；遇到未验证的宿主实现时，插件保持加载但停用自身、原生 Basic 照常工作，不会让启动失败。真实宿主组件上的合成会话、脚本化模型响应测试已通过，**不代表已验证实际 GUI 行为，也不证明原生 Windows／真实模型会话的摘要质量**。不宣称无损摘要或扩大模型窗口。

> **在用更早的 DSH？** DSH 0.2.2-rc.1 – 0.2.x 请继续使用 [v0.2.3](<CHANGELOG.md>)（它在 0.2.2-rc.1 – 0.2.2-rc.5 上启用，在 0.2.3 alpha 构建上保持加载但停用）；0.2.1-rc.1 – 0.2.1-rc.5 请继续使用 v0.2.2。0.3 这一代改变了 Basic 选择摘要路由的方式和检查切换模型的位置，Cordis 4.2 也移除了 `ctx.root`。0.2.3-alpha.4 与 0.3.0-alpha.1 已含相同的 Basic 实现，但属于未经验证的预发布版本，因此本次移植明确从已测试的 0.3.0-rc.1 起支持。

## 安装会改变什么

默认 bundle 只安装**一个根插件**：

```yaml
- id: compaction-policy-global
  name: dsh-compaction-policy/global
  config: {}
```

- **全局策略：**作用于**同一 Cordis runtime** 内符合条件的现有及未来官方 Basic 实例，包括普通预设。沿用 Basic 的原生 pressure 机制，不新增压缩引擎或自动压缩监听器，也不切换预设。只补丁一个宿主方法——Basic 的 `compactPressure`，两条自动检查都会经过它：步骤间的压力检查，以及（DSH 0.2.2+）某一步切换到另一个模型前的检查。手动 `/compact` 与已确认溢出恢复不经过它，完全保持原生。
- **无特殊预设：**本包不注册任何预设，也不过滤预设注册表。继续使用普通预设即可。
- **当前默认 provider 和预设保持不变。** 不改主请求输出上限、思考档位、provider/model 选择或 token 计量。

只接管指纹验证通过的官方 Basic 实现；跳过自定义 backend、子类及带有实例方法覆盖的引擎。没有 compaction 的预设（包括不带压缩的 minimal 组合）不受影响。“全局”不表示机器上所有 DSH 进程或 profile。

## 默认策略：90%，不重复扣余量

模型允许较大输出时，原生 Basic 可能很早触发：

```text
原生触发点 = floor(min(W × 0.8, W − 主请求输出上限 − 65536))

主动预留 = min(主请求输出上限, outputReserveCap)
策略触发点 = floor(min(W × thresholdRatio, W − 主动预留 − headroomTokens))
近期保留目标 = floor((W − 主动预留) × retainRatio)
```

默认 **`thresholdRatio: 0.9`、`outputReserveCap: 0`、`headroomTokens: 0`**，主动触发点就是 **`floor(W × 0.9)`**。剩余 10% 已是安全余量，**不会再扣一次**。262,144-token 窗口、131,072-token 输出上限对应的触发点从 65,536 变为 **235,929 token**。这是算术结果，不是性能实测。

**`pruneToolResults: false` 仅约束新策略的主动路径**（后台检查与切换模型检查）。该路径不先剪工具结果，旧内容交给 Basic 摘要；它不会禁用原生 pruner 服务，也不改变 stock 模式、手动或已确认溢出的行为。

> **输出上限不等于可用空间保证。** 256K 窗口装入 90% 的输入后，不可能同时容纳完整 128K 输出。适配器／服务端仍须处理实际剩余容量；严格校验 `input + max_tokens` 的服务可能更早拒绝，届时仍走原生溢出恢复。本插件不是 HTTP 输出预算裁剪器。

### 范围与失败保护

- 近期保留为 **16% 的软目标**。完整消息和工具调用／结果单元保持原子性；最新单元始终原样保留，过大时允许超过目标。
- 可以将较早的大消息纳入摘要，避免反复只压它前面的短 checkpoint。system 节点受保护；历史中途出现的 system 节点是范围屏障。
- 所选范围至少包含 **2,048 token 的非旧检查点内容**，才发起主动摘要。
- 每个 pressure 步骤最多**一次摘要事务**，不立即再次压缩刚生成的 checkpoint。
- 失败后按 **60 秒、120 秒、240 秒……最多 10 分钟**退避。到期只允许下一次压力检查探测一次，不会后台调用模型。候选内容实质变化可提前重试；追加无关尾部不会清除退避。
- 保留原生手动及已确认溢出路径的重试上限、事务结束和实际进展校验；它们绕过主动策略的失败保护。

### 切换模型（DSH 0.2.2+）

自 DSH 0.2.2-rc.1 起，请求切换到另一个 provider/model 之前（0.3.0-rc.1 起在使用新选模型的那一步开始时），Basic 还会按**目标**路由的窗口给**拟用**请求头估价，压缩后仍超阈值则拒绝切换。不处理的话，这条检查无论本插件对普通步骤做了什么，都会按原生阈值压缩（声明了 524,288 输出上限的路由，在 1,000,000-token 窗口里只到 41%）。启用策略后：

- 由目标路由的**策略阈值**决定是否执行：在两个 1M 级模型之间、上下文占窗口 60% 时切换，不压缩任何内容；切到 100K 窗口的路由且已有 95K token 时，则先压缩再切换。
- 需要压缩时，使用相同的范围选择和**与原生 Basic 相同的尝试次数**（`compactionRetries + 1`），并以策略阈值判断。若无法降到阈值之下，切换会像原生一样被**宿主自己的错误拒绝**（`MODEL_SWITCH_COMPACTION_FAILED`）。
- 切换是用户的明确操作：不受后台重试冷却限制，其失败也不会开启冷却。该会话若有后台检查正在运行，切换会等它结束后再各自判断。
- 非 dry-run 时，若策略无法给该路由估价（容量未知、预算无效），或历史需要压缩但已有其他事务未结束，则**原生检查原样运行**，包括它对容量未知路由的拒绝。低于策略阈值时，未结束的事务不阻止切换。在 policy 模式下，`dryRun` 只观测、不改动内容，上述回退情形也不例外；`mode: stock` 的路由始终保持原生检查。
- `/compaction-policy-global status` 对这些决定报告 `via: "model-switch"`。

## 安装

通过 GitHub 分发，尚未发布 npm 包。安装 **v0.2.4 预发布标签**：

```text
github:huohua-dev/dsh-compaction-policy#v0.2.4
```

### Desktop 管理的 profile

**必须通过 Desktop 插件管理器 UI** 添加或更新上述 GitHub 来源，然后**彻底退出并重新启动 Desktop**，确保替换现有宿主进程。升级后仅刷新页面或重新加载 profile 不能替代完整重启：已观察到旧进程导致导入失败，完整重启后消失。CLI 会拒绝修改 Desktop 管理的插件；不要用 `--profile desktop` 绕过。

加载后继续使用现有普通预设，不需要选择特殊预设。在会话中运行 `/compaction-policy-global status` 查看覆盖情况和实际策略。安装不会替你更换默认 provider 或预设。

### 仅限非 Electron 管理的 web profile

如果 web profile **不由 Electron／Desktop 管理**，才使用：

```sh
dsh plugin --profile web add github:huohua-dev/dsh-compaction-policy#v0.2.4
```

然后重新加载／重启该现有宿主。这个 CLI 示例不是 Desktop 的替代安装方式。

## 配置全局条目

在用户 profile 覆盖中修改 **`compaction-policy-global`**，策略字段放在 **`config.policy`** 下。row config 是整项替换，不是深合并；需要保留的自定义值必须重述。修改后重新加载 profile。

例如：其余路由保持原生，仅在一个精确路由启用新策略：

```yaml
- id: compaction-policy-global
  config:
    policy:
      mode: stock
      modelPolicies:
        - provider: your-local-provider
          model: your-model-id
          mode: policy
          thresholdRatio: 0.9
          outputReserveCap: 0
          headroomTokens: 0
          pruneToolResults: false
```

provider/model 精确匹配、区分大小写。不使用这类按路由启用的配置时，默认策略作用于所有符合条件的 Basic 实例。

| 策略字段 | 默认值 | 说明 |
|---|---:|---|
| `mode` | `policy` | `policy` 使用新主动策略；`stock` 委托 Basic（含其切换模型检查）。 |
| `thresholdRatio` | `0.9` | 主动触发窗口比例，仍受剩余容量分支约束。 |
| `outputReserveCap` | `0` | 主动输出预留封顶，**不是** API 输出上限。 |
| `headroomTokens` | `0` | 额外主动扣减；默认 10% 余量已包含在比例中。 |
| `pruneToolResults` | `false` | 新主动路径是否先调用原生工具结果剪枝器。 |
| `retainRatio` | `0.16` | `(W − 主动预留)` 的近期尾部软目标比例。 |
| `retainTokens` | 不设 | 绝对软目标，与 `retainRatio` 互斥。 |
| `minFreshTokens` | `2048` | 所选非旧检查点内容的最低 token 权重。 |
| `retryAfterTokens` | `4096` | 冷却到期前允许重试所需的候选变化量。 |
| `retryCooldownMs` | `60000` | 首次失败冷却时间。 |
| `maxRetryCooldownMs` | `600000` | 指数退避上限，不能小于首次冷却。 |
| `modelPolicies` | `[]` | 精确 `{ provider, model, ...policyFields }` 覆盖。 |
| `dryRun` | `false` | 新主动路径（后台检查与切换模型检查）只观测、不剪枝或摘要；stock、手动和溢出路径仍正常运行。 |

除 `modelPolicies`、`dryRun` 外的策略字段均可按路由覆盖。未知键或非法值被拒绝；主动预算无效时给出诊断，不虚构更大的模型窗口。

### 主输出与摘要配置仍然独立

全局条目**没有 `basic` 字段**，`config.policy` 下也没有。每个引擎保留其**原有 Basic 配置**：摘要 provider/model、摘要输出预算、思考行为、自动启用状态，以及 stock／手动／溢出设置。需要修改时，请在该引擎已有的 Basic 行上配置，不要放进全局插件。

使用上游默认值时，**65,536-token 摘要上限保持不变**。策略 headroom 为 `0` 不会把摘要上限改成零。主请求输出上限、思考配置同样不变。Basic 的 `auto: false` 仍按原生语义关闭自动 pressure 和 overflow 监听，手动 `/compact` 保留。

## 状态与恢复

```text
/compaction-policy-global [status|reset]
/compact
```

`status` 提供覆盖情况与主动策略诊断，不输出会话原文；`via` 区分后台检查（`pressure`）与切换模型检查（`model-switch`）。`reset` 只清理当前会话的主动失败保护，不压缩、不重写历史、不改模型。手动压缩仍使用原生 `/compact`。有缩减但仍超阈值时报告 `compacted-still-above-threshold`，不会谎报已回到预算内。失败状态按 live session 保存在内存，重启后不保留。

宿主升级后也可先看 `status`：`enabled: true` 表示已验证指纹仍一致。若未来宿主真的改动了某个已验证方法，插件仍会加载、记录警告，并以 `enabled: false`、原因 `unsupported-host` 报告，原生 Basic 不受影响地继续工作；等有经审查的新插件版本再更新即可。维护者可对新宿主运行 `npm run compat:host` 查看完整指纹报告（见 CONTRIBUTING）。

卸载运行中的全局策略时，先将其标记为**不活跃**，再等待正在执行的工作完成，安全恢复原方法。不覆盖其他插件的 wrapper：若其他插件已包装被修改的方法，本插件的 wrapper 会**保持惰性，直到可安全恢复或重启**。禁用不会强制重新绑定运行中的 agent。

## 从 0.2.3 升级

0.2.4 需要 DSH **0.3.0-rc.1 或更新**；DSH 0.3 会在准入阶段拒绝 v0.2.3（`incompatible-version`，`engines.dsh: ^0.2.2-rc.1`），更旧的宿主同样会拒绝 v0.2.4，因此 0.2.2 宿主请继续使用 v0.2.3。配置无需改动：`config.policy` 字段、默认值、status/reset 命令和安装步骤都不变。本次移植跟随三处宿主变化：Cordis 4.2 用 `ctx[Context.root]` 取代 `ctx.root`；Basic 的摘要钩子改从每个引擎自己的 answered-route 投影读取路由（未配置摘要路由时，摘要发往最近一次作答的路由）；切换模型检查移入 `agent/pre-step`。通过 Desktop 插件管理器 UI 把 GitHub 来源更新为 `#v0.2.4`，若该 bundle 因拒绝加载被停用则重新启用，**彻底退出并重新启动 Desktop**，再运行 `/compaction-policy-global status`：`enabled: true` 表示已验证指纹一致。

## 从 0.2.2 升级

0.2.3 需要 DSH **0.2.2-rc.1 或更新**；更旧的宿主会在准入阶段拒绝该 bundle（`engines.dsh`），请在那里继续使用 v0.2.2。配置无需改动：`config.policy` 字段、状态命令和安装步骤都不变。变化的是策略的挂载点（改为 `compactPressure`，不再补丁 `compactIfNeeded`），以及切换模型现在被覆盖。通过 Desktop 插件管理器 UI 更新后，**彻底退出并重新启动 Desktop**，再运行 `/compaction-policy-global status`：`enabled: true` 表示已验证指纹一致。

宿主更新后如果 profile 里的 `dsh-compaction-policy` 不再处于启用状态，请在更新后重新启用；在此之前，你自己补丁文件里遗留的 `compaction-policy-global` 条目只会记录 `entry not found`。

## 从旧测试版本升级

旧测试预设 `compaction-policy` 不再注册。新版**不提供旧会话恢复兼容**，之前的测试会话不属于支持的升级目标。本包不会删除或重写会话日志。

1. 删除用户 profile 中过时的 **`compaction-policy-legacy` 和 `compaction-policy-preset` 覆盖**，以及指向这些已移除入口的自定义引用。安装包不会偷偷修改用户 profile。
2. 如果默认项仍指向测试预设，请显式恢复为**已有普通预设**。
3. 通过 Desktop 插件管理器 UI 更新，然后**彻底退出并重新启动 Desktop**。非 Electron 管理的 web profile 通过其插件管理器更新并重启该宿主。使用普通预设新建会话，运行 `/compaction-policy-global status` 检查。

### 自定义组合

根 **`dsh-compaction-policy` backend** 与 **`dsh-compaction-policy/global` 入口**继续保留；`/preset` 和 `/legacy` 导出已移除。默认 bundle 只加载全局入口。自定义组合仍须保证 compaction 隔离组内只有一个 backend；全局插件不是替代 backend。Headless 使用全局入口需要宿主的 **`commands` 和 `agentPresets` 服务**；缺少这些服务的组合不能原样加载它。

## 禁用或卸载

- 停用全局策略：**禁用 `compaction-policy-global`**；或设置 `config.policy.mode: stock`，并移除仍启用 policy 模式的路由覆盖。
- 完全卸载前，结束／停止相关任务，删除自己添加的插件覆盖及自定义组合引用，并确认默认项为已有普通预设。
- **Desktop：**使用 Desktop 插件管理器 UI 移除 bundle，然后彻底退出并重新启动 Desktop。
- **仅非 Electron 管理的 web：**执行 `dsh plugin --profile web remove dsh-compaction-policy`，然后重启该宿主。
- 卸载后用**普通预设新建会话**，确认能够加载并使用宿主正常的压缩行为。

卸载不会删除或重写会话日志，不迁移测试预设身份，也不会把全部压缩前历史重新塞回活动上下文。

## 限制与验证

摘要质量和服务端容量仍取决于模型／上游。计量采用宿主估算；插件不篡改 token 计数，不降低主请求思考，不新增压缩服务，不包装全局 `fetch`，不补丁修改 ASAR，也不另带 DSH 内核。宿主插件拥有宿主权限，**模型工具审批不会沙箱化插件代码**。

兼容性分两层：声明的 DSH 范围只决定 bundle 能否加载，因此 0.3.x 宿主线内的 rc／补丁升级不再需要插件跟着改版本号；七方法指纹（被补丁的 `compactPressure`、分发器 `compactIfNeeded`、监听器接线 `_registerAutomaticCompaction`，以及四个事务相关方法，其中手动入口仅作兼容性校验、不被全局拦截）决定策略能否启用，它是刻意的安全门槛，不承诺支持已变化的上游内部实现。指纹一旦不一致，策略会安全退回原生行为，上游新接缝必须重新阅读和测试后才可刷新指纹，不能盲目放宽或重录。真实宿主合成测试不能证明实际 UI 或原生 Windows 摘要质量。

```sh
npm test
npm run check
npm run pack:check
```

合成真实宿主测试见[开发与宿主测试说明](<CONTRIBUTING.md>)；这些检查不等于真实模型验收。

## 许可与参考

MIT © 2026 huohua-dev。上游契约及相关工作见 [NOTICE](<NOTICE.md>)。不内置第三方插件实现或 DSH 内核。
