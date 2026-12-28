const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const StudyAiClassifier = require('../lib/study-ai-classify');
const cat = require('../lib/studycat');

test('study-ai-classify: parseAiArray 兼容纯 JSON 与 Markdown 代码块', () => {
  const raw = '```json\n[{"id":"act:code","what":"VS Code 编程","cat":"study","subcat":"核心开发","sid":null,"keyword":"constellation"}]\n```';
  const arr = StudyAiClassifier.parseAiArray(raw);
  assert.equal(arr.length, 1);
  assert.equal(arr[0].subcat, '核心开发');
});

test('study-ai-classify: 保存高优先级细分类规则后能覆盖默认粗分类', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-ai-cls-'));
  fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });
  const mockStudy = {
    hub: { root: tmpRoot, adapter: () => null },
    db: { subjects: [], rules: [] },
    log: { load: () => ({ devs: {} }) },
    save() {},
    rules() { return [...cat.DEFAULT_RULES, ...(this.db.rules || [])]; },
  };
  const cls = new StudyAiClassifier(mockStudy);
  const res = cls.saveRules({
    rules: [{ cat: 'study', subcat: '群星内核开发', keyword: 'constellation', what: '个人多设备中台项目' }]
  });
  assert.equal(res.saved, 1);
  const hit = cat.classify({ app: 'Code', title: 'api-v1.js - constellation' }, mockStudy.rules());
  assert.equal(hit.cat, 'study');
  assert.equal(hit.cls, '学习 > 群星内核开发');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
