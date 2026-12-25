-- 034_ke_hosting_admin.sql
-- 托管管理后台（/account/admin/hosting）：按角色停用、换服务器目标、失败原因、VPS 平均负载。
-- 只新增表、可空列与索引，旧版 Worker 可以在新结构上继续运行。
-- 约定：时间戳 BIGINT UNSIGNED（毫秒 epoch）。

-- 停用认角色（nid + aid + cid），不认托管记录：同一角色可能在多个账号下各有一条记录。
CREATE TABLE ke_hosted_blocks (
  nid INT UNSIGNED NOT NULL,
  aid INT UNSIGNED NOT NULL,
  cid INT UNSIGNED NOT NULL,
  reason VARCHAR(200) NOT NULL,
  blocked_by BIGINT UNSIGNED NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (nid, aid, cid),
  CONSTRAINT fk_ke_hosted_blocks_actor FOREIGN KEY (blocked_by) REFERENCES auth_users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE ke_agents
  ADD COLUMN load1 DECIMAL(6,2) NULL,
  ADD COLUMN load5 DECIMAL(6,2) NULL,
  ADD COLUMN load15 DECIMAL(6,2) NULL,
  ADD COLUMN cpu_cores SMALLINT UNSIGNED NULL;

ALTER TABLE ke_hosted_instances
  ADD COLUMN move_target CHAR(28) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN last_error VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN last_error_at BIGINT UNSIGNED NULL,
  ADD COLUMN last_error_agent CHAR(28) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD KEY idx_ke_hosted_char (nid, aid, cid);
