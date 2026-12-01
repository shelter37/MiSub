# 本地自定义规则模板支持 Mihomo YAML

## 目标

同一份本地自定义模板可以保存 INI 和 Clash / Mihomo YAML 两个版本，共用一个 `custom:<id>`。采用 MiSub 内置转换时，Mihomo 优先使用 YAML；其他客户端继续使用 INI。YAML 是一份独立的完整配置。MiSub 负责注入订阅节点，其他字段由模板指定，缺省值由 mihomo 决定。

能力基线为本地 mihomo `3c0d10a5` 的 `config.RawConfig`。模板可以在 `proxies` 中定义追加到订阅节点之后的静态出站；`proxy-providers` 只允许空映射。目标客户端是否应用某项配置，仍取决于它所用的核心版本和本地覆盖设置。

## 选择顺序

先按现有订阅组和全局设置选定模板来源，再决定这份模板用哪种格式。订阅组显式选择的模板优先；选择继承时才看全局。比如订阅组选了只有 INI 的模板 A，全局模板 B 虽然有 YAML，Mihomo 也使用 A 的 INI。

| 请求 | 选中的本地模板有 YAML 和 INI | 只有 YAML | 只有 INI |
| --- | --- | --- | --- |
| Mihomo / Clash Meta | YAML | YAML | INI |
| 传统 Clash、Stash 等兼容客户端 | INI | 内置配置 | INI |
| Sing-box、Surge、Loon、Quantumult X、Egern | INI | 内置配置 | INI |
| `base64`、`nodes`、`list=true` | 仅节点 | 仅节点 | 仅节点 |

- 增加 `target=mihomo`，实际输出仍走 `clash`，用于 UA 不明确时显式选中 Mihomo。自适应链接识别明确的 UA，例如 `mihomo`、`ClashMeta`、`Clash.Meta`、`Clash-Meta`、Clash Verge、FlClash 和 Clash Party。已有 `target=clash` / `?clash` 链接仍可通过 UA 识别 Mihomo；显式指定非 Clash 格式优先于 UA。
- 单独判定是否能用本地 Mihomo YAML。现有 `isMetaCore` 和 `meta=1` 继续控制生成节点所用的语法；它们也覆盖一些兼容核心，不能直接用于选择整份 Mihomo 配置。Hiddify 继续沿用现有的模板跳过逻辑，显式 `target=mihomo` 视为请求 Mihomo 格式。
- `ruleLevel=none` 应由实际使用的自定义模板触发。模板只有 YAML、请求却不能用时，使用该请求原本的内置规则等级，不借用其他模板。内置预设、远程模板和第三方转换继续使用各自现有的逻辑。

## YAML 与节点的边界

- 接受单文档 YAML 映射。`proxy-groups` 和 `rules` 都可省略；提供时分别校验为策略组对象数组和规则字符串数组。省略 `rules` 时，编辑器提示 MiSub 不会自动补规则。`sub-rules`、`rule-providers`、`dns`、`hosts`、`sniffer`、`tun`、`profile`、`geox-url`、`listeners` 和其他顶层字段以 YAML 中的值为准。MiSub 无需维护这些字段的白名单，新版本字段是否生效由核心决定。
- 顶层 `proxies` 可省略、保留空占位，或直接写静态出站列表。每项须有非空的 `name` 和 `type`；出站名称唯一，且不得与策略组或保留名称冲突。同名的订阅节点加数字后缀，保留对模板出站的引用。可以引用单个出站的别名，不能通过别名或合并键定义整个非空列表。策略组可以引用模板出站，也可以用 `include-all-proxies`、`include-all` 和过滤选项。`proxy-providers` 只允许空映射，`proxy-groups[].use` 只允许空列表。
- 用解析后的文档定位顶层 `proxies`，在模板出站前插入订阅节点；列表缺省或为空时插入或替换空列表。保留模板字段和静态出站的原始写法、顺序和缩进，包括可能覆盖合并键的空 `proxy-providers` 占位。这样 Mihomo 仍能按自己的规则区分八进制数值和带前导零的字符串。检查顶层合并键解析后的结果，避免 `<<` 或别名绕过 provider 校验。对重复键、多文档、循环别名或引用整个 `proxies` 列表的锚点给出明确的校验错误。
- 节点继续从当前订阅组和现有转换管线生成，沿用节点选项、过滤、去重和缓存。YAML 路径不跑 INI 的策略组修剪，不拆分规则，也不合并 INI 或内置生成器的 DNS、策略组、分流规则。MiSub 服务端不请求 YAML 内的 rule provider 或其他 URL。
- 旧版远程 YAML 仍用原有识别条件和处理策略。本地模板明确带有 YAML 字段，无需通过远程路径要求的 `proxy-groups` 和 `rules` 两个数组猜格式。两条路径可复用节点注入，校验规则各自保留。

最小示例。测速、过滤、子规则、远程或内联规则集等可以在此基础上直接按 mihomo YAML 写法增加：

```yaml
mode: rule
dns:
  enable: true
  enhanced-mode: fake-ip
  nameserver: [1.1.1.1]
profile:
  store-selected: true
proxy-groups:
  - name: 节点选择
    type: select
    include-all-proxies: true
    empty-fallback: DIRECT
rules:
  - IP-CIDR,192.0.2.0/24,DIRECT,no-resolve
  - MATCH,节点选择
```

## 存储与编辑

- 沿用 `misub_rule_templates_v1` 和 `custom:<id>`。新增可选字符串 `clashYamlContent`。`content` 仍是 INI；原 `type: 'ini'` 作为兼容字段保留，选格式时依据两个内容字段，不再用 `type` 推断。两种内容可以只填一种。旧记录无须迁移，原设置链接、ID 和启用状态继续有效。
- 编辑器提供「Clash / Mihomo YAML」和「通用 INI」两个标签页，切换或复制时保留两份内容；模板选择器显示「YAML」「INI」标记，只有 YAML 时说明其他客户端会使用内置配置。订阅链接提供一个显式的 Mihomo 选项。编辑器提示 YAML 会随订阅输出，避免把不应发给订阅方的控制器或规则源凭据误放进去。
- 保存时先校验整批；新增 YAML 错误返回模板 ID、字段和可用的行列号，保留草稿和已保存版本。沿用现有 50 条、单条 128 × 1024 的 JS 字符串长度和请求 1 MiB 的限制，两份内容合用单条额度。对 WebDAV/文件恢复在写入前使用同一 YAML 校验；旧版备份仍可读取。读取模板列表不批量解析 YAML；生成前只检查当前选中的版本，防止旧备份或直接写库的数据未经校验就下发。
- 已保存的 YAML 若生成时未通过本地校验，有可用 INI 就回退到 INI，否则用内置配置。响应头标明实际使用的格式和回退原因，日志只记录模板 ID 与错误类别，不包含 YAML 原文。本地校验只确认文件形态和节点边界；规则和策略组引用、平台特性等仍由 mihomo 核心校验。

## 实施与验收

1. 更新模板保存、读取、备份和恢复，先验证旧记录兼容、两种内容往返、非法 YAML 不写入，以及别名和合并键无法绕过 provider 限制。
2. 在请求链路先选模板来源，再选实际格式和内置规则等级。覆盖 Mihomo 同 ID 优先 YAML、`target=mihomo`、旧 Clash 链接、传统 Clash 和其他客户端回退、订阅组优先于全局，以及节点列表模式始终只返节点。缓存继续只存节点；测试同一订阅链接换 UA 时能得到不同模板输出。
3. 更新模板编辑器、链接选择、用户指南和数据模型文档。输出测试对比 `dns.nameserver-policy` 的顺序、规则字符串、`sub-rules`、`rule-providers`、组类型专用选项和其他代表性顶层字段。用本地 mihomo 对包含测试节点的生成结果跑配置检查；兼容性测试不依赖远程规则集或真实凭据。
