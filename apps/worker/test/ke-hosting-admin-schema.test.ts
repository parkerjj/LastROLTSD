import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const ddl = readFileSync(new URL('../../../migrations/mysql/034_ke_hosting_admin.sql', import.meta.url), 'utf8');
const sql = ddl.split('\n').filter((line) => !line.startsWith('--')).join('\n');

describe('迁移 034：托管管理后台', () => {
  it('停用表按角色做主键；其余只加可空列与索引，旧版 Worker 仍能运行', () => {
    expect(sql).toMatch(/CREATE TABLE ke_hosted_blocks \(/u);
    expect(sql).toMatch(/PRIMARY KEY \(nid, aid, cid\)/u);
    for (const column of ['load1', 'load5', 'load15', 'cpu_cores', 'move_target', 'last_error', 'last_error_at', 'last_error_agent']) {
      // DECIMAL(6,2) 自带逗号，所以按行匹配。
      expect(sql).toMatch(new RegExp(`ADD COLUMN ${column} [^\\n]* NULL[,;]?$`, 'um'));
      expect(sql).not.toMatch(new RegExp(`ADD COLUMN ${column} [^\\n]*NOT NULL`, 'u'));
    }
    expect(sql).toMatch(/ADD (?:INDEX|KEY) idx_ke_hosted_char \(nid, aid, cid\)/u);
    expect(sql).not.toMatch(/\b(?:DROP|UPDATE|MODIFY)\b/u);
  });

  it('引用 VPS 的列与 ke_agents.agent_id 字符集一致', () => {
    for (const column of ['move_target', 'last_error_agent']) {
      expect(sql).toMatch(new RegExp(`${column} CHAR\\(28\\) CHARACTER SET ascii COLLATE ascii_bin`, 'u'));
    }
  });
});
