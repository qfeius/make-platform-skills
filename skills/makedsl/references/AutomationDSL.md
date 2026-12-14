# Automation DSL：触发条件与执行动作

一条 `Make.Automation` 规则回答三个问题：**什么时候检查、满足什么条件、执行什么动作**。例如，采购单金额更新时，先判断订单是否已提交，再决定是否将大额订单推送给采购系统。如果接收方只要标准变更事件，业务判断由它自己做，用[事件订阅](../../makecli/references/event-subscriptions.md)，不需要编写自动化 DSL。

## 按需选择能力

完整 DSL 描述平台如何表达自动化，不是已上线功能清单。按需求查下表，再阅读对应的触发器、动作和变量说明；不必把示例中的所有节点都用上。

| 设计范围 | 本指南用于创建规则 | 设计中另有定义，不作为默认可执行能力 |
| --- | --- | --- |
| 触发器 | 定时、记录新增、更新、删除 | Webhook |
| 流程控制 | 串行步骤、一级 If（Then / Else） | Switch、Loop、Return |
| 执行动作 | HTTP 请求、飞书纯文本（单人或单群） | 记录 Create / Get / Update / UpdateField / Delete / List；其他飞书动作及 AI 动作属于设计保留 |

用户明确需要右栏能力时，先核实目标版本对该触发器与动作**组合**的执行支持。未确认时说明限制，不把未支持的节点写入待启用规则，也不擅自换成 HTTP 调用。

## 规则结构

| 位置 | 怎么填 |
| --- | --- |
| `key`、`name`、`type` | 稳定的规则标识、用户可见名称、固定值 `Make.Automation`。新规则建议用字母开头的简短英文 key，例如 `purchase_alert`。修改规则沿用原 key。 |
| `meta.version` | DSL 版本字符串，如 `"1.0.0"`，不是每次编辑都要递增的业务版本。示例也为触发器和动作标注版本。 |
| `appKey`、`status` | 用 makecli 创建时可省略：CLI 根据目标应用环境补入实际 appKey，新建规则默认停用。不要靠改文件里的 status 启停。 |
| `properties.trigger` | 恰好一个触发器，由 `type`、`meta`、`properties` 组成。需要两个独立触发入口时建两条规则。 |
| `properties.steps` | 按执行顺序排列的动作数组。每个步骤有自己的 `key`、`type`、`properties`；包括分支内在内，步骤 key 不重复。可选 `onFailure: abort`（默认）或 `continue`。 |

## 选择触发器

下表列的是 **trigger.properties**。对象和字段必须使用目标应用 Schema 里的 key，而不是页面显示名。

| trigger.type | 配置 | 步骤能读取什么 |
| --- | --- | --- |
| `Make.Trigger.RecordCreated` | `entityKey`；可选 `condition` | `_trigger.recordID`、`_trigger.entityKey`、`_trigger.record.<字段>`；record 是新增后的记录。 |
| `Make.Trigger.RecordUpdated` | `entityKey`；可用 `watchAnyOf: [amount, status]` 限定监听字段，再用 `condition` 过滤 | record 是修改后的值；`_trigger.before.<字段>` 是修改前的值，`_trigger.changedFields` 是本次变更字段。监听字段命中任一项即可，不要求全部改变。 |
| `Make.Trigger.RecordDeleted` | `entityKey`；可选 `condition` | record 是删除前的记录；用 `_trigger.record.<字段>`，不再去查已删除的记录。 |
| `Make.Trigger.Schedule` | 周期用五段 `cron`（分、时、日、月、周），例如 `"0 9 * * *"`；单次用未来的 `executeAt`，如 `"2030-06-01T09:00:00+08:00"`。二者必须且只能填一个。周期可显式指定 `timezone: Asia/Shanghai`，省略时创建规则按 App 时区确定 | 可读取 `_trigger.firedAt`、`_trigger.appKey`。定时触发不附带业务记录，不能引用 `_trigger.record`。不要把“每天九点”写成包含秒的六段 cron。 |

**触发条件决定是否启动，If 决定启动后走哪条路。** 记录触发器的 `condition` 直接写 CEL 布尔表达式，例如 `status == 'submitted' && amount > 0`。一个条件组可以有多个条件，用 `&&` 表示全部满足，`||` 表示任一满足。条件为假不启动；字段不存在或字段类型不适合比较，是配置问题，不应当成正常未命中。If 的条件在步骤上下文中执行，同一个金额字段要写作 `_trigger.record.amount`。两处都不用 `{{ }}` 包裹整个条件。

## 选择动作

| step.type | step.properties | 用法与边界 |
| --- | --- | --- |
| `Make.Action.Control.If` | `condition`、非空 `then` 步骤数组、可选 `else` 步骤数组 | 只执行选中的一侧；未填 else 且条件为假时，继续后续步骤。可以按顺序放多个一级 If，不在 then/else 中再放 If。 |
| `Make.Action.HTTP.Request` | `method`、`url`；按需设 `headers`、`queryParams`、`body`、`timeoutSeconds`（1–60） | 调用接收方确认的业务接口。JSON 请求体直接写对象或数组，不必转义成整段字符串。成功输出包括 `statusCode`、`headers`、`body`。 |
| `Make.Action.Lark.SendMessage` | `receiverType: user` 或 `chat`、`receiverId`、`messageType: text`、`content` | 到达该节点才发送，不是任务结束通知。一个节点一个接收目标：个人用租户内 Org 用户 ID 字符串；群聊用用户确认的飞书 chat_id（`oc_…`），不用群名或变量。租户需已绑定飞书。成功输出 `messageId`。 |

**变量按使用位置填写：**

- **消息或请求中的业务值**用模板，例如 `"订单 {{_trigger.record.orderNo}} 已提交"`。只能引用该触发器或实际已执行的前序步骤提供的值，不把界面文案或整条 CEL 判断写进模板槽。
- **前序结果**按步骤 key 引用，不按数组下标猜。例如 HTTP 步骤 key 为 `push_order`，其后同一路径上的消息可以写 `"采购系统返回 {{_push_order.outputs.statusCode}}"`。不要在另一条分支或分支外依赖只在 then 中执行的步骤；`onFailure: continue` 也不保证失败步骤有正常输出。
- **业务日期**可用 `_context.today`，执行时间可用 `_context.now`。不要自造 `_today`。时间值要对应明确的时区。
- **敏感认证头**只填完整 Secret 引用，如 `Authorization: "{{_context.secrets.purchasing_auth}}"`；若接口要求 Bearer，把完整认证头值保存在 Secret 中，不在 DSL 拼接前缀或写明文。引用 Secret 的请求头不启用 `followRedirects`。普通文本字段仍支持拼接。

## 完整例子：已提交的大额采购单

假设目标应用中确有对象 `purchase_order`，其中 `amount` 是数值、`status` 是字符串、`orderNo` 是订单号。用户要的是：**金额或状态变化时，只处理已提交订单；金额超过 10 万才向采购系统推送订单号。** 地址是示例，使用前替换为用户授权的 HTTPS 接口。

```yaml
key: purchase_alert
name: 大额采购单推送
type: Make.Automation
meta: {version: "1.0.0"}
properties:
  trigger:
    type: Make.Trigger.RecordUpdated
    meta: {version: "1.0.0"}
    properties:
      entityKey: purchase_order
      watchAnyOf: [amount, status]
      condition: "status == 'submitted'"
  steps:
    - key: check_amount
      type: Make.Action.Control.If
      meta: {version: "1.0.0"}
      properties:
        condition: "_trigger.record.amount > 100000"
        then:
          - key: push_order
            type: Make.Action.HTTP.Request
            meta: {version: "1.0.0"}
            properties:
              method: POST
              url: https://purchasing.example.com/order-alerts
              body:
                orderNumber: "{{_trigger.record.orderNo}}"
```

同一次金额更新，若状态是草稿，不启动规则；若已提交且金额是 8 万，启动但不发送 HTTP；若已提交且金额是 12 万，执行 `push_order`。这是对**每次匹配的变更**执行，不等于“一张订单终身只推一次”。如果所有不满足金额条件的订单都不需要执行记录，直接把金额判断并入触发条件，删除 If 即可。

## 对照例子：定时提醒

与采购单变更不同，若用户只要工作日早上 9 点提醒某个人，不需要监听对象，也不需要 If。下例的接收人 ID 仅作示意，使用时选择已绑定飞书租户中的实际接收人：

```yaml
key: purchasing_reminder
name: 工作日采购提醒
type: Make.Automation
meta: {version: "1.0.0"}
properties:
  trigger:
    type: Make.Trigger.Schedule
    meta: {version: "1.0.0"}
    properties: {cron: "0 9 * * 1-5", timezone: Asia/Shanghai}
  steps:
    - key: notify_buyer
      type: Make.Action.Lark.SendMessage
      meta: {version: "1.0.0"}
      properties:
        receiverType: user
        receiverId: "10001"
        messageType: text
        content: "请核对 {{_context.today}} 的采购事项。"
```

## 生成与验证

1. 先确认应用环境、对象和字段类型、触发时机、条件不成立时的行为，以及真实的接收人或接口。选择能表达需求的最少节点。
2. 新建文件先按 create 校验；准备启用前按 enable 校验同一份定义。保存成功不代表运行成功，也不能代替真实投递验收。对已有规则先取完整定义再修改；具体命令、环境选择和运行记录检查见 [makecli 自动化指南](../../makecli/references/automation.md)。
