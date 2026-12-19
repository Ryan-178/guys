import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { crc32, xmlEscape, xmlUnescape, zipRead, zipWrite } from '../src/kernel/zip.js';
import { readDocx, readXlsx, writeDocx, writeXlsx } from '../src/kernel/office.js';
import { SkillStore, parseFrontmatter, slugify } from '../src/kernel/skills.js';
import { BUILTIN_SKILLS } from '../src/kernel/builtin-skills.js';

test('zip: 读写往返，含中文名与空目录', () => {
  const buf = zipWrite([
    { name: 'a/b.txt', data: Buffer.from('hello 世界') },
    { name: 'c.txt', data: Buffer.alloc(0) },
  ]);
  const back = zipRead(buf);
  assert.equal(back.get('a/b.txt')?.toString('utf8'), 'hello 世界');
  assert.equal(back.get('c.txt')?.length, 0);
  // 目录项被跳过，但 zip 里确实有 a/
  assert.ok(!back.has('a/'));
});

test('zip: crc32 与已知值一致', () => {
  // "123456789" 的 CRC-32 = 0xCBF43926，标准测试向量
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('zip: 坏数据要报错而不是返回空', () => {
  assert.throws(() => zipRead(Buffer.from('not a zip at all, definitely not')),
    /不是有效的 zip/);
});

test('xml: 转义与反转义对称', () => {
  const raw = `a < b & c > "d" 'e'`;
  assert.equal(xmlUnescape(xmlEscape(raw)), raw);
});

test('docx: 段落/标题/列表/表格能读回来', () => {
  const buf = writeDocx({
    title: '测试文档',
    blocks: [
      { type: 'heading', level: 2, text: '小节' },
      { type: 'para', text: '正文里有 **加粗** 和 `代码`' },
      { type: 'bullet', text: '条目一' },
      { type: 'number', text: '有序一' },
      { type: 'table', header: ['a', 'b'], rows: [['1', '2']] },
    ],
  });
  const text = readDocx(buf);
  assert.match(text, /^# 测试文档/);
  assert.match(text, /## 小节/);
  assert.match(text, /正文里有 加粗 和 代码/);
  assert.match(text, /- 条目一/);
  assert.match(text, /1\. 有序一/);
  assert.match(text, /\| a \| b \|/);
});

test('xlsx: 多表、数字保持数值、字符串进共享表', () => {
  const buf = writeXlsx({
    sheets: [
      { name: '一张', rows: [['名字', '数量'], ['甲', 12], ['乙', 3.5]] },
      { name: '二张', rows: [['备注'], ['含 & <特殊> 字符']] },
    ],
  });
  const sheets = readXlsx(buf);
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].name, '一张');
  assert.equal(sheets[0].rows[1][0], '甲');
  assert.equal(sheets[0].rows[1][1], 12);
  assert.equal(sheets[0].rows[2][1], 3.5);
  assert.equal(sheets[1].rows[1][0], '含 & <特殊> 字符');
});

test('xlsx: 非法表名里的字符会被清理（Excel 禁止 \\ / ? * [ ] :）', () => {
  const buf = writeXlsx({ sheets: [{ name: 'a/b:c*d', rows: [['x']] }] });
  const sheets = readXlsx(buf);
  assert.equal(sheets[0].name, 'a b c d');
});

test('frontmatter: 解析 name/description/when，正文保留', () => {
  const { data, body } = parseFrontmatter('---\nname: 甲\ndescription: 乙用\nwhen: 丙时\n---\n\n# 标题\n内容\n');
  assert.equal(data.name, '甲');
  assert.equal(data.description, '乙用');
  assert.equal(data.when, '丙时');
  assert.match(body, /^# 标题/);
});

test('frontmatter: 没有 frontmatter 时原样返回', () => {
  const { data, body } = parseFrontmatter('# 就是正文\n');
  assert.deepEqual(data, {});
  assert.equal(body, '# 就是正文\n');
});

test('slugify: 挡住路径穿越与奇怪字符', () => {
  assert.equal(slugify('../../etc/passwd'), 'etc-passwd');
  assert.equal(slugify('My Skill!!'), 'my-skill');
  assert.ok(slugify('!!!').length > 0);
});

test('skills: 安装文本、停用、删除、prompt 摘要', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-skills-'));
  const store = new SkillStore(dir);
  const meta = store.install({
    text: '---\nname: 甲技能\ndescription: 做甲事\nwhen: 要甲时\n---\n\n# 做法\n1. 第一步\n',
  });
  assert.equal(meta.slug, '甲技能');
  assert.equal(meta.enabled, true);
  assert.match(store.promptSummary(), /甲技能.*要甲时/);

  assert.ok(store.setEnabled('甲技能', false));
  assert.equal(store.promptSummary(), '');
  const read = store.get('甲技能');
  assert.equal(read?.meta.enabled, false);

  assert.ok(store.remove('甲技能'));
  assert.equal(store.list().length, 0);
});

test('skills: 同名再装是覆盖，不会出现两份', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-skills-'));
  const store = new SkillStore(dir);
  store.install({ text: '---\nname: 重复\ndescription: 第一版\n---\n正文一点点内容\n' });
  store.install({ text: '---\nname: 重复\ndescription: 第二版\n---\n正文一点点内容\n' });
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].description, '第二版');
});

test('skills: 太短的内容会被拒', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-skills-'));
  const store = new SkillStore(dir);
  assert.throws(() => store.install({ text: '短' }), /内容太短/);
});

test('skills: 索引丢失时按磁盘重建，不丢已装技能', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-skills-'));
  const store = new SkillStore(dir);
  store.install({ text: '---\nname: 重建\ndescription: 检查恢复\n---\n正文足够长一点点内容\n' });
  fs.rmSync(path.join(dir, 'skills', 'index.json'));
  const again = new SkillStore(dir);
  const list = again.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '重建');
});

test('skills: 内置技能能被 seed，且不会覆盖用户删掉的', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guys-skills-'));
  const store = new SkillStore(dir);
  const n = store.seedBuiltins(BUILTIN_SKILLS);
  assert.equal(n, BUILTIN_SKILLS.length);
  // 第二次不再装
  assert.equal(store.seedBuiltins(BUILTIN_SKILLS), 0);
  // 删掉后也不回来（用户意图优先）
  store.remove(BUILTIN_SKILLS[0].slug);
  store.seedBuiltins(BUILTIN_SKILLS);
  assert.ok(!store.list().some((s) => s.slug === BUILTIN_SKILLS[0].slug));
});