import { describe, expect, it } from 'vitest';
import { BLOCK_DEFS, CONFIG_SCALARS, CONDITION_KEYS, defaultDoc, emptyDoc, parseConfig, serializeConfig, validateConfigDoc } from '../src/ke-schema';

describe('ke config schema', () => {
  it('only preserves a supported poison item on Poisoning Weapon blocks', () => {
    for (const selector of ['2027', '+02027', 'GC_POISONINGWEAPON', '剧毒武器']) {
      const doc = parseConfig(`useSelf_skill\t${selector} {\n\tpoisonItem\t12721\n}\n`);
      expect(doc.blocks.useSelf_skill?.[0]?.fields.poisonItem).toBe('12721');
      expect(validateConfigDoc(doc)).toEqual([]);
      expect(serializeConfig(doc)).toContain('\tpoisonItem 12721\n');
    }
    const invalid = parseConfig('useSelf_skill 2027 {\n\tpoisonItem 12725\n}\n');
    expect(validateConfigDoc(invalid)).toEqual([expect.stringContaining('使用的新毒')]);
    const other = parseConfig('useSelf_skill 29 {\n\tpoisonItem 12721\n}\n');
    expect(serializeConfig(other)).not.toContain('poisonItem');
  });

  it('respects explicit blank poison fields and preserves a valid value before an invalid duplicate', () => {
    const text = (finalLine: string) => `useSelf_skill 2027 {\n\tpoisonItem 12721\n\t${finalLine}\n}\n`;
    const cleared = parseConfig(text('poisonItem'));
    expect(serializeConfig(cleared)).not.toContain('poisonItem');
    expect(validateConfigDoc(cleared)).toEqual([expect.stringContaining('使用的新毒')]);
    const fallback = parseConfig(text('poisonItem 12725'));
    expect(serializeConfig(fallback)).toContain('\tpoisonItem 12721\n');
    expect(validateConfigDoc(fallback)).toEqual([]);
  });

  it('allows an unchanged legacy rule without poison but requires poison for new or edited rules', () => {
    const text = 'useSelf_skill 2027 {\n\tlvl 5\n}\n';
    const saved = parseConfig(text);
    const edited = parseConfig(`lockMap prontera\n${text}`);
    expect(validateConfigDoc(edited, saved)).toEqual([]);
    expect(validateConfigDoc(edited)).toEqual([expect.stringContaining('使用的新毒')]);
    expect(validateConfigDoc(parseConfig(text + text), saved)).toHaveLength(1);
    edited.blocks.useSelf_skill![0]!.fields.lvl = '4';
    expect(validateConfigDoc(edited, saved)).toEqual([expect.stringContaining('使用的新毒')]);
  });

  it('serializeConfig 只输出有值的标量，格式为 "key value"', () => {
    const doc = emptyDoc();
    doc.scalars = { lockMap: 'prt_fild08', attackAuto: '2', route_randomWalk: '1' };
    const text = serializeConfig(doc);
    expect(text).toBe('attackAuto 2\nlockMap prt_fild08\nroute_randomWalk 1\n');
  });

  it('parseConfig 提取标量，忽略注释/空行/未知 block', () => {
    const text = [
      '# 注释',
      'lockMap prt_fild08',
      'attackAuto 2',
      'unknownBlock {',
      'foo bar',
      '}',
      'unknownKey 123',
    ].join('\n');
    const doc = parseConfig(text);
    expect(doc.scalars).toEqual({ lockMap: 'prt_fild08', attackAuto: '2' });
    expect(doc.blocks).toEqual({});
  });

  it('标量序列化后反序列化还原', () => {
    const doc = emptyDoc();
    doc.scalars = { lockMap: 'prt_fild08', attackAuto: '2', teleportAuto_hp: '10' };
    expect(parseConfig(serializeConfig(doc)).scalars).toEqual(doc.scalars);
  });

  it('满格回城默认开启，旧配置可省略，关闭后可保存和重新读取', () => {
    const key = 'itemsFull_sellOrStore';
    const original = 'itemsMaxWeight_sellOrStore 70\n';
    const doc = parseConfig(original);
    expect(defaultDoc().scalars[key]).toBe('1');
    expect(serializeConfig(doc)).toBe(original);

    doc.scalars[key] = '0';
    const saved = serializeConfig(doc);
    expect(saved).toBe(`${original}${key} 0\n`);
    expect(parseConfig(saved)).toEqual(doc);
  });

  it('block 序列化/反序列化还原（含 selector、字段、条件）', () => {
    const doc = emptyDoc();
    doc.blocks.attackSkillSlot = [{
      selector: 'Coldbolt',
      fields: { lvl: '5', dist: '9', maxDist: '12', maxCastTime: '0' },
      conditions: { 'hp': '< 50%', 'target_hp': '< 30%' },
    }];
    const text = serializeConfig(doc);
    expect(text).toContain('attackSkillSlot Coldbolt {');
    expect(text).toContain('\tlvl 5');
    expect(text).toContain('\tmaxDist 12');
    expect(text).toContain('\thp < 50%');
    const parsed = parseConfig(text);
    expect(parsed.blocks.attackSkillSlot).toEqual(doc.blocks.attackSkillSlot);
  });

  it('多个同名 block 保留顺序', () => {
    const doc = emptyDoc();
    doc.blocks.useSelf_skill = [
      { selector: 'Increase AGI', fields: { lvl: '10' }, conditions: {} },
      { selector: 'Blessing', fields: { lvl: '10' }, conditions: {} },
    ];
    const parsed = parseConfig(serializeConfig(doc));
    expect(parsed.blocks.useSelf_skill).toHaveLength(2);
    expect(parsed.blocks.useSelf_skill![0]!.selector).toBe('Increase AGI');
    expect(parsed.blocks.useSelf_skill![1]!.selector).toBe('Blessing');
  });

  it('每个标量/block key 唯一，条件 key 唯一', () => {
    const scalarKeys = CONFIG_SCALARS.map((s) => s.key);
    expect(new Set(scalarKeys).size).toBe(scalarKeys.length);
    const blockTypes = BLOCK_DEFS.map((b) => b.type);
    expect(new Set(blockTypes).size).toBe(blockTypes.length);
  });

  it('风筝（runFromTarget）四项配置在攻击分组里，默认关闭，数值项可序列化并校验', () => {
    const byKey = Object.fromEntries(CONFIG_SCALARS.map((s) => [s.key, s]));
    for (const key of ['runFromTarget', 'runFromTarget_dist', 'runFromTarget_minStep', 'runFromTarget_maxPathDistance']) {
      expect(byKey[key], key).toBeDefined();
      expect(byKey[key]!.group, key).toBe('攻击');
    }
    expect(byKey.runFromTarget!.type).toBe('enum');
    expect(byKey.runFromTarget!.default).toBe('0');
    // 数值项不写默认值：留空时由 KE 用自己的默认（5 / 7 / 13），不在网页里重复一份。
    for (const key of ['runFromTarget_dist', 'runFromTarget_minStep', 'runFromTarget_maxPathDistance']) {
      expect(byKey[key]!.type, key).toBe('int');
      expect(byKey[key]!.default, key).toBeUndefined();
    }

    const doc = emptyDoc();
    doc.scalars = { runFromTarget: '1', runFromTarget_dist: '5', runFromTarget_minStep: '7', runFromTarget_maxPathDistance: '13' };
    const text = serializeConfig(doc);
    expect(text).toBe('runFromTarget 1\nrunFromTarget_dist 5\nrunFromTarget_minStep 7\nrunFromTarget_maxPathDistance 13\n');
    expect(parseConfig(text).scalars).toEqual(doc.scalars);
    expect(validateConfigDoc(doc)).toEqual([]);

    doc.scalars['runFromTarget_minStep'] = '很远';
    expect(validateConfigDoc(doc).some((e) => e.includes('数字'))).toBe(true);
  });

  it('attackCanSnipe 不再被说成风筝：它只管隔障碍攻击', () => {
    const snipe = CONFIG_SCALARS.find((s) => s.key === 'attackCanSnipe')!;
    expect(snipe.label).toBe('隔障碍攻击');
    expect(snipe.help).not.toContain('边后退边攻击');
    expect(snipe.help).toContain('不是放风筝');
  });

  it('smartEncore 文案表示舞娘/诗人专用的自动安可', () => {
    const field = BLOCK_DEFS.find((block) => block.type === 'useSelf_skill')?.fields.find((item) => item.key === 'smartEncore');
    expect(field?.label).toBe('自动安可');
    expect(field?.help).toContain('舞娘/诗人专用');
  });

  it('新方案默认启用优化寻路、自动出售和自动存仓', () => {
    const defaults = Object.fromEntries(CONFIG_SCALARS.map(({ key, default: value }) => [key, value]));
    expect(defaults.route_randomWalk).toBe('2');
    expect(defaults.sellAuto).toBe('1');
    expect(defaults.sellAuto_npc).toBe('prontera 105 87');
    expect(defaults.storageAuto).toBe('1');
  });

  it('equipAuto：槽位/块级字段/双条件组序列化后还原', () => {
    const doc = emptyDoc();
    doc.blocks.equipAuto = [{
      selector: '',
      fields: { topHead: 'Poring Hat', rightHand: '+5 深红之弓', arrow: '银箭矢', weight: '50', whileSitting: '1', target: '1002' },
      conditions: { hp: '> 30%', target_hp: '> 50%', target_dist: '< 8', inInventoryID: '501 > 1', target_is_aggressive: '1' },
    }];
    const text = serializeConfig(doc);
    expect(text).toContain('equipAuto {');
    expect(text).toContain('\ttopHead Poring Hat');
    expect(text).toContain('\tarrow 银箭矢');
    expect(text).toContain('\tweight 50');
    expect(text).toContain('\ttarget 1002');
    expect(text).toContain('\thp > 30%');
    expect(text).toContain('\ttarget_hp > 50%');
    expect(text).toContain('\ttarget_is_aggressive 1');
    const parsed = parseConfig(text);
    expect(parsed.blocks.equipAuto).toEqual(doc.blocks.equipAuto);
  });

  it('equipAuto 的 11 个槽位字段都走 item picker，怪物条件不含 target_timeout', () => {
    const def = BLOCK_DEFS.find((b) => b.type === 'equipAuto')!;
    const slots = def.fields.filter((f) => f.picker === 'item').map((f) => f.key);
    expect(slots).toEqual(['topHead', 'midHead', 'lowHead', 'rightHand', 'leftHand', 'leftAccessory', 'rightAccessory', 'robe', 'armor', 'shoes', 'arrow']);
    expect(def.conditions).toEqual(['equipSelf', 'equipMonster']);
    const monsterKeys = CONDITION_KEYS.equipMonster.map((k) => k.key);
    expect(monsterKeys).not.toContain('target_timeout');
    expect(monsterKeys).toContain('target_misses');
    expect(monsterKeys).toContain('target_is_aggressive');
  });

  it('validateConfigDoc：合法配置通过', () => {
    const doc = emptyDoc();
    doc.blocks.useSelf_skill = [{
      selector: '28',
      fields: { lvl: '10', dist: '9' },
      conditions: { hp: '< 50%', aggressives: '>= 2', timeout: '10', whenStatusActive: 'EFST_BLESSING' },
    }];
    doc.blocks.equipAuto = [{
      selector: '',
      fields: { weight: '50', whileSitting: '1', target: '1002' },
      conditions: { target_dist: '3..8', target_misses: '> 2', inInventory: '红色药水 > 1', manualAI: '2', stopWhenHit: '1' },
    }];
    expect(validateConfigDoc(doc)).toEqual([]);
  });

  it('validateConfigDoc：逐类错误都能报出', () => {
    const doc = emptyDoc();
    // 未选技能 + int 字段非整数 + 比较条件格式错误 + timeout 非数字
    doc.blocks.useSelf_skill = [{
      selector: '',
      fields: { lvl: 'abc' },
      conditions: { hp: '半血', timeout: '十秒' },
    }];
    // bool 条件填了非 0/1 + 物品数量格式错误 + enum 越界（放进 equipAuto 的条件）
    doc.blocks.equipAuto = [{
      selector: '',
      fields: { weight: '50' },
      conditions: { stopWhenHit: 'yes', inInventory: '红色药水很多', manualAI: '9' },
    }];
    // autoSwitch 的 distance 是数值字段：非数字应报错
    doc.blocks.autoSwitch = [{ selector: '', fields: { distance: '很远' }, conditions: {} }];
    const errors = validateConfigDoc(doc);
    expect(errors.some((e) => e.includes('未选择技能'))).toBe(true);
    expect(errors.some((e) => e.includes('技能等级') && e.includes('数字'))).toBe(true);
    expect(errors.some((e) => e.includes('自身 HP') && e.includes('格式错误'))).toBe(true);
    expect(errors.some((e) => e.includes('冷却时间') && e.includes('应为数字'))).toBe(true);
    expect(errors.some((e) => e.includes('距离') && e.includes('数字'))).toBe(true);
    expect(errors.some((e) => e.includes('被打时禁用') && e.includes('开启(1)或关闭(0)'))).toBe(true);
    expect(errors.some((e) => e.includes('背包物品（名称）') && e.includes('格式错误'))).toBe(true);
    expect(errors.some((e) => e.includes('AI 模式') && e.includes('取值无效'))).toBe(true);
  });

  it('validateConfigDoc：标量 int 校验；范围与带 % 写法均合法', () => {
    const doc = emptyDoc();
    doc.scalars['attackDistance'] = '很远';
    const errors = validateConfigDoc(doc);
    expect(errors.some((e) => e.includes('攻击距离') && e.includes('数字'))).toBe(true);

    const ok = emptyDoc();
    ok.blocks.attackSkillSlot = [{
      selector: '1',
      fields: { lvl: '10' },
      conditions: { target_hp: '30%..80%', aggressives: '2-5', sp: '> 10%' },
    }];
    expect(validateConfigDoc(ok)).toEqual([]);
  });

  it('validateConfigDoc：数值字段允许小数（dist 1.5 / minCastTime 0.1）', () => {
    const doc = emptyDoc();
    doc.blocks.attackSkillSlot = [{
      selector: '1',
      fields: { lvl: '10', dist: '1.5', maxDist: '12.5' },
      conditions: {},
    }];
    doc.blocks.useSelf_skill = [{
      selector: '28',
      fields: { lvl: '5' },
      conditions: {},
    }];
    expect(validateConfigDoc(doc)).toEqual([]);
  });

  it('autoSwitch 旧配置可解析并序列化保留', () => {
    const text = 'autoSwitch {\n\trightHand 弓\n\tdistance 10\n\tuseWeapon 1\n}\n';
    const doc = parseConfig(text);
    expect(doc.blocks.autoSwitch).toHaveLength(1);
    expect(doc.blocks.autoSwitch![0]!.fields['rightHand']).toBe('弓');
    expect(serializeConfig(doc)).toContain('autoSwitch {');
    expect(serializeConfig(doc)).toContain('\trightHand 弓');
  });

  it('equipSelf 条件不包含 weight（避免与块级字段重复）', () => {
    expect(CONDITION_KEYS.equipSelf.map((k) => k.key)).not.toContain('weight');
    // 块级字段保留 weight，接受纯数字或比较式
    const def = BLOCK_DEFS.find((d) => d.type === 'equipAuto')!;
    expect(def.fields.some((f) => f.key === 'weight')).toBe(true);
  });

  it('全角符号/数字自动归一化为半角，校验不误报、序列化写半角', () => {
    const doc = emptyDoc();
    doc.blocks.attackSkillSlot = [{
      selector: '30',
      fields: { lvl: '10', maxAttempts: '５' },
      conditions: { sp: '＜５０％', hp: '＞ ３０' },
    }];
    expect(validateConfigDoc(doc)).toEqual([]);
    const text = serializeConfig(doc);
    expect(text).toContain('\tmaxAttempts 5');
    expect(text).toContain('\tsp <50%');
    expect(text).toContain('\thp > 30');
  });

  it('parseConfig 读入旧配置里的全角符号时归一化', () => {
    const doc = parseConfig('attackSkillSlot 30 {\n\tsp ＜５０％\n}\n');
    expect(doc.blocks.attackSkillSlot![0]!.conditions['sp']).toBe('<50%');
  });
});
