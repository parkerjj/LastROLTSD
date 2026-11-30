# KE 角色换绑审批实施计划

网页审批与 LROBrowser 面板使用同一接口约定。

**目标**　保留未绑定角色的静默首次绑定。已有角色满 30 天后可以申请换绑，由原 LTSD 账号批准生效。

**设计依据**　已确认的「原账号批准」界面和旧版 KE 绑定兼容规则。审批区位于 `/ke/my` 的工作台标题与角色区之间，仅在有待处理申请时显示。

**接口约定**

- 普通 `POST /api/v1/ke/instances/bind` 对其他账号已绑定的角色一律返回 `409 KE_CHARACTER_BOUND`。保留 `bound_at`，在现有 `error.action` JSON 字符串内提供 `transfer_status`（`locked`、`available`、`pending`）和 `transfer_available_at`（毫秒时间戳或 `null`）。
- `POST /api/v1/ke/character-transfer-requests` 使用 KE Bearer 登录。请求体为 `{ aid, cid, nid }`，成功返回 `200 { id: number, status: "pending" }`。请求者即当前 LTSD 账号。重复提交同一待处理申请返回同一 ID。
- `GET /api/v1/ke/character-transfer-requests` 使用网页会话，响应为 `{ requests: [{ id, aid, cid, nid, char_name, created_at, target_user: { id, display_name } }] }`。只列当前账号可处理的请求。
- `POST /api/v1/ke/character-transfer-requests/:id/decision` 使用受信任网页来源和会话，请求体为 `{ approve: boolean }`，成功返回 `204`。

## 实施与验证

- [x] 在 `apps/worker/test/ke.test.ts` 验证新旧客户端使用同一 bind 请求时的行为。既有归属在 30 天到期前后均受保护，无主角色和自己账号的角色照常通过。待处理状态只对发起申请的账号可见。托管登记、启动和领取凭据使用相同的归属约束。
- [x] 在 `migrations/mysql/033_ke_character_transfer_requests.sql` 新增审批记录。批准事务复核原归属及绑定时间，提交新归属、计时和决议，并释放该角色的旧托管占用。真实 MySQL 用例覆盖重复申请、并发审批、管理员先行转移和相邻大整数账号 ID。
- [x] 在 `apps/web/src/ke-page.ts` 接入工作台审批区。验证空列表隐藏、目标账号显示、批准或拒绝后刷新，以及切换账号时丢弃上个账号的响应。在实际页面检查桌面和移动端。
- [x] 在 LROBrowser 的 KE 授权面板处理 `locked`、`available`、`pending`。仅在用户操作时提交申请，批准后用普通绑定重试。用集成测试验证切换角色或 LTSD 账号后，迟到的请求响应无法更新当前面板。
- [x] 运行两个仓库的聚焦测试、类型检查和构建。LTSD 全量测试与 7 项真实 MySQL 集成测试通过。LROBrowser 的 285 项 KE 测试、本地构建与 IWA 审计通过，解包用例在 WSL 验证。

角色审批处理绑定归属，配置按各 LTSD 账号保存。现有管理员核验转移仍可用于处理已经误绑的角色。

上线顺序为先应用迁移 033 并发布 LTSD，再分发新版 LROBrowser。
