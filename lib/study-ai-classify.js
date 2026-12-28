// 群星学习 · DeepSeek AI 细粒度分类引擎
// 扫描最近活动（窗口 / 网页 / App）与本机项目/配置文件，后台调用 DeepSeek API 解释每个条目是干啥的并给出细分类建议，
// 用户在 UI 里确认或微调后保存为高优先级规则（study.db.rules, priority=120），立即同步生效到实时与历史统计。
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const cat = require('./studycat');
const { dateOf, addDays } = require('./studylog');

const CAT_CN = { study: '学习', slack: '摸鱼', neutral: '其他' };
const escRegex = s => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class StudyAiClassifier {
  constructor(study) {
    this.study = study;
    this.cacheFile = path.join(study.hub.root, 'data', 'study-ai-cache.json');
    try { this.cache = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); } catch (e) { this.cache = {}; }
  }

  saveCache() {
    try {
      const tmp = this.cacheFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.cache, null, 2));
      fs.renameSync(tmp, this.cacheFile);
    } catch (e) {}
  }

  getDeepSeekKey() {
    const keysAd = this.study.hub && this.study.hub.adapter('keys');
    const rec = keysAd && keysAd.get ? keysAd.get('deepseek') : null;
    const key = (rec && rec.key) || process.env.DEEPSEEK_API_KEY || '';
    const model = (rec && rec.model) || 'deepseek-chat';
    return { key: String(key).trim(), model };
  }

  // 扫描最近 N 天活动 + 本机 ~/coding 项目与常见配置文件
  scan({ days = 7, includeProjects = true } = {}) {
    const R = this.study.rules();
    const map = new Map();
    const today = dateOf();

    // 1. 扫描最近 N 天真实活动记录
    for (let i = 0; i < Math.min(14, Math.max(1, +days || 7)); i++) {
      const d = addDays(today, -i);
      const dayData = this.study.log.load(d);
      if (!dayData || !dayData.devs) continue;
      for (const [devId, dev] of Object.entries(dayData.devs)) {
        for (const g of dev.segs || []) {
          const mins = Math.max(0.5, ((g.t || 0) - (g.f || 0)) / 60e3);
          const label = String(g.label || g.app || g.ti || '').trim();
          if (!label || label === '?') continue;
          const title = String(g.ti || '').trim();
          const key = 'act:' + (g.app || label).toLowerCase() + '|' + (title ? title.slice(0, 36).toLowerCase() : '');
          const cur = map.get(key) || {
            id: key,
            kind: g.app ? 'app' : (g.url ? 'web' : 'window'),
            name: label,
            sample: title || g.url || label,
            pkg: g.app || '',
            url: g.url || '',
            dev: devId,
            minutes: 0,
          };
          cur.minutes += mins;
          if (title && title.length > cur.sample.length) cur.sample = title.slice(0, 120);
          if (g.url && !cur.url) cur.url = g.url;
          map.set(key, cur);
        }
        for (const e of dev.aw || []) {
          const mins = Math.max(0.5, ((e.t || 0) - (e.f || 0)) / 60e3);
          const pkg = String(e.pkg || '').trim();
          if (!pkg) continue;
          const key = 'aw:' + pkg.toLowerCase();
          const cur = map.get(key) || {
            id: key,
            kind: 'app',
            name: cat.appName(pkg),
            sample: pkg,
            pkg,
            dev: devId,
            minutes: 0,
          };
          cur.minutes += mins;
          map.set(key, cur);
        }
      }
    }

    // 2. 扫描本机 ~/coding 下的项目目录与关键配置文件（便于按具体项目/配置做细粒度归类）
    if (includeProjects) {
      const rootDir = path.join(os.homedir(), 'coding');
      try {
        for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          const projDir = path.join(rootDir, ent.name);
          const files = [];
          try {
            for (const f of fs.readdirSync(projDir)) {
              if (/^(package\.json|pyproject\.toml|Cargo\.toml|README\.md|config\.json|docker-compose\.ya?ml|Makefile)$/i.test(f)) {
                files.push(f);
              }
            }
          } catch (e) {}
          const key = 'proj:' + ent.name.toLowerCase();
          if (!map.has(key)) {
            map.set(key, {
              id: key,
              kind: 'project',
              name: ent.name,
              sample: files.length ? `项目目录 ~/coding/${ent.name}（含 ${files.slice(0, 4).join(', ')}）` : `项目目录 ~/coding/${ent.name}`,
              pkg: '',
              dev: 'pc',
              minutes: 0,
            });
          }
        }
      } catch (e) {}
    }

    // 计算每条当前命中的规则 + 合并 AI 缓存
    const items = [...map.values()].map(it => {
      const hit = cat.classify({ app: it.name, pkg: it.pkg, title: it.sample, url: it.url }, R);
      const cached = this.cache[it.id] || null;
      return {
        id: it.id,
        kind: it.kind,
        name: it.name,
        sample: it.sample,
        pkg: it.pkg,
        url: it.url || '',
        minutes: Math.round(it.minutes),
        current: hit,
        ai: cached,
      };
    });

    // 排序：优先展示有使用时长的（未命中专门规则的靠前），其次项目配置
    items.sort((a, b) => {
      const ua = a.current.unclassified ? 1 : 0;
      const ub = b.current.unclassified ? 1 : 0;
      if (ua !== ub && (a.minutes > 0 || b.minutes > 0)) return ub - ua;
      if (b.minutes !== a.minutes) return b.minutes - a.minutes;
      return a.name.localeCompare(b.name);
    });

    const ds = this.getDeepSeekKey();
    return {
      hasKey: !!ds.key,
      model: ds.model,
      subjects: (this.study.db.subjects || []).filter(s => !s.hidden).map(s => ({ id: s.id, name: s.name })),
      rules: (this.study.db.rules || []).map((r, idx) => Object.assign({ idx }, r)),
      items: items.slice(0, 60),
    };
  }

  // 调用 DeepSeek Chat Completions API（零第三方依赖）
  callDeepSeek(prompt, { key, model }) {
    const body = Buffer.from(JSON.stringify({
      model: model || 'deepseek-chat',
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: '你是个人时间统计与开发效率分类专家。请分析用户提供的每个软件、窗口标题、项目或配置文件，用简洁中文说明它是干啥的，并给出精细化的学习/摸鱼/其他分类建议。必须只返回合法 JSON 数组，不要 Markdown 代码块，不要额外文字。'
        },
        { role: 'user', content: prompt }
      ]
    }));
    return new Promise((resolve, reject) => {
      const req = https.request('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + key,
          'Content-Length': body.length,
        },
        timeout: 45000,
      }, res => {
        let raw = '';
        res.on('data', c => { raw += c; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`DeepSeek HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
          }
          try {
            const j = JSON.parse(raw);
            const content = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '';
            resolve(content);
          } catch (e) { reject(new Error('DeepSeek 响应解析失败：' + e.message)); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('DeepSeek 请求超时')); });
      req.write(body);
      req.end();
    });
  }

  static parseAiArray(text) {
    const clean = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const s = clean.indexOf('[');
    const e = clean.lastIndexOf(']');
    if (s < 0 || e < s) throw new Error('AI 未返回 JSON 数组');
    const arr = JSON.parse(clean.slice(s, e + 1));
    if (!Array.isArray(arr)) throw new Error('AI 返回格式不是数组');
    return arr;
  }

  async ask({ ids, force = false } = {}) {
    const ds = this.getDeepSeekKey();
    if (!ds.key) throw new Error('尚未配置 DeepSeek API Key，请先在群星「设置 → API 密钥」里填入 DeepSeek Key');

    const scanned = this.scan({ days: 7, includeProjects: true });
    let targets = scanned.items;
    if (Array.isArray(ids) && ids.length) {
      const set = new Set(ids);
      targets = targets.filter(x => set.has(x.id));
    }
    if (!force) targets = targets.filter(x => !x.ai);
    targets = targets.slice(0, 12);
    if (!targets.length) return Object.assign(scanned, { analyzed: 0, msg: '所选条目都已分析过（可勾选「强制重问」刷新）' });

    const subNames = scanned.subjects.map(s => `${s.id}:${s.name}`).join('、') || '无';
    const listText = targets.map((t, i) => `${i + 1}. id="${t.id}" | 类型=${t.kind} | 名称="${t.name}" | 样本="${t.sample}" | 当前分类="${t.current.cls}"`).join('\n');
    const prompt = `用户已有学习科目（id:名称）：${subNames}。\n\n请逐条分析下面 ${targets.length} 个条目，返回严格 JSON 数组，每项字段：\n- id: 原样返回条目 id\n- what: 15-35字中文，直白说明这个文件/配置/软件/窗口是干啥的\n- cat: "study"（学习/正事）| "slack"（摸鱼/娱乐）| "neutral"（沟通/日常工具）\n- subcat: 2-6字精细子分类名（如：核心开发、算法刷题、系统配置、AI协作、英语精读、资料检索、社媒娱乐、即时沟通等）\n- sid: 若明确属于用户已有科目之一，填对应科目 id，否则填 null\n- keyword: 建议用于以后自动匹配的精准关键词（尽量简短不误伤，如项目名、包名或特征词）\n\n待分析条目：\n${listText}`;

    const content = await this.callDeepSeek(prompt, ds);
    const arr = StudyAiClassifier.parseAiArray(content);
    let count = 0;
    for (const row of arr) {
      if (!row || !row.id) continue;
      const catVal = ['study', 'slack', 'neutral'].includes(row.cat) ? row.cat : 'neutral';
      this.cache[row.id] = {
        what: String(row.what || '').slice(0, 120),
        cat: catVal,
        subcat: String(row.subcat || CAT_CN[catVal]).slice(0, 24),
        sid: row.sid ? String(row.sid) : null,
        keyword: String(row.keyword || '').slice(0, 60),
        at: Date.now(),
      };
      count++;
    }
    this.saveCache();
    return Object.assign(this.scan({ days: 7, includeProjects: true }), { analyzed: count, msg: `DeepSeek 已分析 ${count} 条` });
  }

  saveRules({ rules } = {}) {
    if (!Array.isArray(rules) || !rules.length) throw new Error('没有要保存的规则');
    this.study.db.rules = this.study.db.rules || [];
    let added = 0;
    for (const r of rules) {
      const kw = String(r.keyword || r.regex || '').trim();
      if (!kw) continue;
      const catVal = ['study', 'slack', 'neutral'].includes(r.cat) ? r.cat : 'neutral';
      const subcat = String(r.subcat || CAT_CN[catVal]).trim().slice(0, 24) || CAT_CN[catVal];
      const regex = r.isRegex ? kw : escRegex(kw);
      const id = r.id || ('r_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5));
      const entry = {
        id,
        name: catVal === 'slack' ? ['摸鱼'] : [CAT_CN[catVal], subcat],
        regex,
        keyword: kw,
        cat: catVal,
        sid: r.sid || null,
        what: String(r.what || '').slice(0, 120),
        priority: 120,
        by: 'ai-ui',
        at: Date.now(),
      };
      const exIdx = this.study.db.rules.findIndex(x => x.keyword === kw || (r.id && x.id === r.id));
      if (exIdx >= 0) this.study.db.rules[exIdx] = entry;
      else this.study.db.rules.push(entry);
      added++;
    }
    this.study.save();
    return { saved: added, total: this.study.db.rules.length, msg: `已保存 ${added} 条细分类规则，统计已实时生效` };
  }

  deleteRule({ idx, id } = {}) {
    this.study.db.rules = this.study.db.rules || [];
    const i = id ? this.study.db.rules.findIndex(x => x.id === id) : Number(idx);
    if (!Number.isInteger(i) || i < 0 || i >= this.study.db.rules.length) throw new Error('找不到这条规则');
    this.study.db.rules.splice(i, 1);
    this.study.save();
    return { deleted: 1, total: this.study.db.rules.length, msg: '已删除该规则' };
  }
  // 后台静默分析：定时扫描高频未分类条目并写入缓存，不打扰主看板
  async backgroundAnalyze(limit = 6) {
    const ds = this.getDeepSeekKey();
    if (!ds.key) return { skipped: true, reason: 'no_key' };
    const snap = this.scan({ days: 7, includeProjects: false });
    const pending = (snap.items || []).filter(x => x.current && x.current.unclassified && !x.ai && (x.minutes || 0) >= 3).slice(0, limit);
    if (!pending.length) return { skipped: true, reason: 'clean' };
    try {
      return await this.analyze({ ids: pending.map(x => x.id), limit });
    } catch (e) {
      return { skipped: true, reason: e.message };
    }
  }
}

module.exports = StudyAiClassifier;
