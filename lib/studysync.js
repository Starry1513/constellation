// 群星学习 · Koofr 云端双向同步：
//   · 云端目录：群星/学习/
//       study.json                科目、手动/自动计时记录、日历配置、提醒设置
//       study_watch.json          UP 主名单、视频标题判定缓存
//       activity/YYYY-MM-DD.json  每天各设备活动时间线（最近 14 天）
//       journal/YYYY-MM-DD.json   每天早计划、晚复盘（最近 14 天）
//       weekly/YYYY-MM-DD.json    每周复盘报告
//   · 启动时、以及任何设备（Windows / Mac / 手机）进入群星学习页时自动拉取合并；
//   · 数据变化时防抖自动上传，多端合并不会覆盖掉任意一端的新记录。
const fs = require('fs');
const path = require('path');
const koofr = require('./koofr');
const { dateOf, addDays } = require('./studylog');

const BASE_DIRS = ['群星', '群星/学习', '群星/学习/activity', '群星/学习/journal', '群星/学习/weekly'];
const RECENT_DAYS = 14;
const PULL_THROTTLE_MS = 20000;

function mergeStudyDb(local, remote) {
  if (!remote || typeof remote !== 'object') return { db: local, changed: false };
  if (!local || typeof local !== 'object') return { db: remote, changed: true };
  let changed = false;
  const out = Object.assign({}, local);

  // 偏好设置：哪边更新用哪边，缺失的补上
  const rNewer = (+remote.updatedAt || 0) > (+local.updatedAt || 0);
  if (rNewer) {
    for (const k of ['mode', 'classAuto', 'icsUrl', 'jset']) {
      if (remote[k] !== undefined && JSON.stringify(remote[k]) !== JSON.stringify(local[k])) {
        out[k] = remote[k];
        changed = true;
      }
    }
    out.updatedAt = Math.max(+local.updatedAt || 0, +remote.updatedAt || 0);
  } else if (!local.icsUrl && remote.icsUrl) {
    out.icsUrl = remote.icsUrl;
    changed = true;
  }

  // 科目：按 id 合并（或同名字去重）
  const subById = new Map((local.subjects || []).map(s => [s.id, s]));
  const subByName = new Map((local.subjects || []).map(s => [String(s.name || '').toLowerCase(), s]));
  const subjects = (local.subjects || []).slice();
  for (const rs of (remote.subjects || [])) {
    const byId = subById.get(rs.id);
    if (byId) {
      if (rNewer && JSON.stringify(byId) !== JSON.stringify(rs)) {
        Object.assign(byId, rs);
        changed = true;
      }
      continue;
    }
    if (!subByName.has(String(rs.name || '').toLowerCase())) {
      subjects.push(rs);
      subById.set(rs.id, rs);
      subByName.set(String(rs.name || '').toLowerCase(), rs);
      changed = true;
    }
  }
  out.subjects = subjects;

  // 计时记录：按 sid+start+end 去重合并
  const sessKey = s => `${s.sid}|${s.start}|${s.end}`;
  const sessMap = new Map((local.sessions || []).map(s => [sessKey(s), s]));
  for (const rs of (remote.sessions || [])) {
    const k = sessKey(rs);
    const ex = sessMap.get(k);
    if (!ex) { sessMap.set(k, rs); changed = true; }
    else if (!ex.note && rs.note) { ex.note = rs.note; changed = true; }
  }
  out.sessions = [...sessMap.values()].sort((a, b) => a.start - b.start);

  // aw 游标：保留更新的时间戳
  const aw = Object.assign({}, local.aw || {});
  for (const [k, rv] of Object.entries(remote.aw || {})) {
    const lv = aw[k];
    if (!lv || (+rv.at || 0) > (+lv.at || 0)) { aw[k] = rv; changed = true; }
  }
  out.aw = aw;

  // 自定义分类规则（rules）：按 id 或 keyword/regex 双向合并，保留最新修改
  const ruleKey = r => r.id || (r.keyword ? 'kw:' + r.keyword : 're:' + (r.regex || ''));
  const ruleMap = new Map((local.rules || []).map(r => [ruleKey(r), r]));
  for (const rr of (remote.rules || [])) {
    const k = ruleKey(rr);
    const lr = ruleMap.get(k);
    if (!lr || (+rr.at || 0) > (+lr.at || 0)) {
      ruleMap.set(k, rr);
      changed = true;
    }
  }
  if (ruleMap.size || (local.rules && local.rules.length)) out.rules = [...ruleMap.values()];

  // awayAsk：合并待确认段
  const askMap = new Map((local.awayAsk || []).map(a => [a.id, a]));
  for (const ra of (remote.awayAsk || [])) {
    if (!askMap.has(ra.id)) { askMap.set(ra.id, ra); changed = true; }
  }
  out.awayAsk = [...askMap.values()];

  return { db: out, changed };
}

function mergeWatchDb(local, remote) {
  if (!remote || typeof remote !== 'object') return { db: local, changed: false };
  if (!local || typeof local !== 'object') return { db: remote, changed: true };
  let changed = false;
  const out = Object.assign({}, local);
  out.creators = Object.assign({}, local.creators || {});
  out.titles = Object.assign({}, local.titles || {});

  for (const [k, rv] of Object.entries(remote.creators || {})) {
    const lv = out.creators[k];
    if (!lv || (+rv.at || 0) > (+lv.at || 0)) { out.creators[k] = rv; changed = true; }
  }
  for (const [k, rv] of Object.entries(remote.titles || {})) {
    const lv = out.titles[k];
    if (!lv || (+rv.at || 0) > (+lv.at || 0)) { out.titles[k] = rv; changed = true; }
  }
  return { db: out, changed };
}

function mergeActivityDay(local, remote) {
  if (!remote || typeof remote !== 'object') return { db: local, changed: false };
  if (!local || typeof local !== 'object' || !local.devs) return { db: remote, changed: true };
  let changed = false;
  const out = { date: local.date || remote.date, devs: Object.assign({}, local.devs) };

  for (const [devId, rv] of Object.entries(remote.devs || {})) {
    const lv = out.devs[devId];
    if (!lv) { out.devs[devId] = rv; changed = true; continue; }
    const merged = Object.assign({}, lv);

    const segKey = s => `${s.f}|${s.t}|${s.label || ''}`;
    const segMap = new Map((lv.segs || []).map(s => [segKey(s), s]));
    for (const s of (rv.segs || [])) {
      const k = segKey(s);
      if (!segMap.has(k)) { segMap.set(k, s); changed = true; }
    }
    merged.segs = [...segMap.values()].sort((a, b) => a.f - b.f);

    const idleKey = x => `${x.lv}|${x.f}|${x.t}`;
    const idleMap = new Map((lv.idle || []).map(x => [idleKey(x), x]));
    for (const x of (rv.idle || [])) {
      const k = idleKey(x);
      if (!idleMap.has(k)) { idleMap.set(k, x); changed = true; }
    }
    merged.idle = [...idleMap.values()].sort((a, b) => a.f - b.f);

    const awayKey = x => `${x.f}|${x.t}|${x.cat || ''}`;
    const awayMap = new Map((lv.away || []).map(x => [awayKey(x), x]));
    for (const x of (rv.away || [])) {
      const k = awayKey(x);
      if (!awayMap.has(k)) { awayMap.set(k, x); changed = true; }
    }
    merged.away = [...awayMap.values()].sort((a, b) => a.f - b.f);

    const rAwNewer = (+rv.awAt || 0) > (+lv.awAt || 0) || (!(lv.aw && lv.aw.length) && rv.aw && rv.aw.length);
    if (rAwNewer) { merged.aw = rv.aw; merged.awAt = rv.awAt; changed = true; }

    out.devs[devId] = merged;
  }
  return { db: out, changed };
}

function mergeJournalDay(local, remote) {
  if (!remote || !remote.planAt) return { db: local, changed: false };
  if (!local || !local.planAt) return { db: remote, changed: true };
  if (remote.reviewAt && (!local.reviewAt || remote.reviewAt > local.reviewAt)) return { db: remote, changed: true };
  if (!local.reviewAt && !remote.reviewAt && (remote.planAt > local.planAt || (remote.items || []).length > (local.items || []).length)) {
    return { db: remote, changed: true };
  }
  return { db: local, changed: false };
}

class StudySync {
  constructor(study) {
    this.s = study;
    this.root = study.hub.root;
    this.made = new Set();
    this.dirty = new Set();
    this.status = { ok: null, msg: '未同步', at: null };
    this.lastPullAt = 0;
    this.pulling = null;
    this.pushing = null;
  }

  configured() { return !!koofr.readCfg(this.root); }

  mark(key) {
    this.dirty.add(key);
    clearTimeout(this.pushT);
    this.pushT = setTimeout(() => this.pushDirty().catch(() => {}), 8000);
  }

  async ensure() { await koofr.ensureDirs(this.root, BASE_DIRS, this.made); }

  async getJson(rel) {
    const r = await koofr.dav(this.root, 'GET', rel);
    if (r.status === 404) return null;
    if (r.status >= 300) throw new Error('GET ' + rel + ' ' + r.status);
    return JSON.parse(r.body.toString('utf8'));
  }

  async putJson(rel, obj) {
    const r = await koofr.dav(this.root, 'PUT', rel, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });
    if (r.status >= 300) throw new Error('PUT ' + rel + ' ' + r.status);
  }

  async pullAll(force = false) {
    if (!this.configured()) { this.status = { ok: false, msg: '未配置 WebDAV（可在设置里配置）', at: Date.now() }; return { changed: false, status: this.status }; }
    if (!force && Date.now() - this.lastPullAt < PULL_THROTTLE_MS) return { changed: false, status: this.status, throttled: true };
    if (this.pulling) return this.pulling;
    this.pulling = this._pullAll().finally(() => { this.pulling = null; });
    return this.pulling;
  }

  async _pullAll() {
    let changed = false;
    try {
      await this.ensure();
      this.lastPullAt = Date.now();

      // 1. study.json
      const rStudy = await this.getJson('群星/学习/study.json');
      if (rStudy) {
        const m = mergeStudyDb(this.s.db, rStudy);
        if (m.changed) {
          this.s.db = m.db;
          fs.writeFileSync(this.s.file, JSON.stringify(this.s.db, null, 1));
          changed = true;
        }
      }

      // 2. study_watch.json
      const rWatch = await this.getJson('群星/学习/study_watch.json');
      if (rWatch) {
        const m = mergeWatchDb(this.s.watch.db, rWatch);
        if (m.changed) {
          this.s.watch.db = m.db;
          fs.writeFileSync(this.s.watch.file, JSON.stringify(this.s.watch.db, null, 1));
          changed = true;
        }
      }

      // 3. 最近 14 天 activity & journal
      const today = dateOf();
      for (let i = 0; i < RECENT_DAYS; i++) {
        const d = addDays(today, -i);
        const rAct = await this.getJson('群星/学习/activity/' + d + '.json');
        if (rAct) {
          const lAct = this.s.log.load(d);
          const m = mergeActivityDay(lAct, rAct);
          if (m.changed) {
            if (d === today) this.s.log.cache[d] = m.db;
            fs.writeFileSync(this.s.log.file(d), JSON.stringify(m.db));
            changed = true;
          }
        }
        const rJour = await this.getJson('群星/学习/journal/' + d + '.json');
        if (rJour) {
          const lJour = this.s.journal.get(d);
          const m = mergeJournalDay(lJour, rJour);
          if (m.changed) {
            fs.writeFileSync(this.s.journal.file(d), JSON.stringify(m.db, null, 1));
            changed = true;
          }
        }
      }

      // 4. weekly（通过 PROPFIND 列目录，拉回本机缺失或更旧的周报）
      const pf = await koofr.dav(this.root, 'PROPFIND', '群星/学习/weekly/', null, { Depth: '1' });
      if (pf.status >= 200 && pf.status < 300) {
        const xml = pf.body.toString('utf8');
        const weeks = [...new Set((xml.match(/\d{4}-\d{2}-\d{2}\.json/g) || []).map(x => x.slice(0, 10)))];
        for (const mon of weeks) {
          const lRep = this.s.weekly.get(mon);
          const rRep = await this.getJson('群星/学习/weekly/' + mon + '.json');
          if (rRep && (!lRep || (+rRep.at || 0) > (+lRep.at || 0))) {
            fs.writeFileSync(this.s.weekly.file(mon), JSON.stringify(rRep, null, 1));
            changed = true;
          }
        }
      }

      this.status = { ok: true, msg: '已同步' + (changed ? '（已拉取云端更新）' : ''), at: Date.now() };
      return { changed, status: this.status };
    } catch (e) {
      this.status = { ok: false, msg: '拉取失败：' + e.message, at: Date.now() };
      return { changed: false, status: this.status };
    }
  }

  async pushDirty() {
    if (!this.configured() || !this.dirty.size) return;
    if (this.pushing) return this.pushing;
    this.pushing = this._pushDirty().finally(() => { this.pushing = null; });
    return this.pushing;
  }

  async _pushDirty() {
    const keys = [...this.dirty];
    this.dirty.clear();
    try {
      await this.ensure();
      for (const k of keys) {
        if (k === 'study') await this.putJson('群星/学习/study.json', this.s.db);
        else if (k === 'watch') await this.putJson('群星/学习/study_watch.json', this.s.watch.db);
        else if (k.startsWith('activity:')) {
          const d = k.slice(9);
          await this.putJson('群星/学习/activity/' + d + '.json', this.s.log.load(d));
        } else if (k.startsWith('journal:')) {
          const d = k.slice(8);
          await this.putJson('群星/学习/journal/' + d + '.json', this.s.journal.get(d));
        } else if (k.startsWith('weekly:')) {
          const m = k.slice(7);
          const rep = this.s.weekly.get(m);
          if (rep) await this.putJson('群星/学习/weekly/' + m + '.json', rep);
        }
      }
      this.status = { ok: true, msg: '已同步', at: Date.now() };
    } catch (e) {
      for (const k of keys) this.dirty.add(k);
      this.status = { ok: false, msg: '上传失败：' + e.message, at: Date.now() };
    }
  }

  async syncAll() {
    if (!this.configured()) throw new Error('未配置 WebDAV 同步（请在「设置 → WebDAV 云同步」配置）');
    this.made.clear();
    await this.pullAll(true);
    this.dirty.add('study');
    this.dirty.add('watch');
    this.dirty.add('activity:' + dateOf());
    const jToday = this.s.journal.get(dateOf());
    if (jToday && jToday.planAt) this.dirty.add('journal:' + dateOf());
    for (const mon of this.s.weekly.list().slice(0, 4)) this.dirty.add('weekly:' + mon);
    await this.pushDirty();
    if (this.status.ok === false) throw new Error(this.status.msg);
    return this.status.msg;
  }
}

module.exports = { StudySync, mergeStudyDb, mergeWatchDb, mergeActivityDay, mergeJournalDay };
