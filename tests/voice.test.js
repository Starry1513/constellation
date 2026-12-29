const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VoiceAdapter = require('../adapters/plugin/voice');
const { parseSrt, parseProgressLine, safeName, mdLink } = VoiceAdapter;
const { handle } = require('../lib/mcp');
const { SharedRemote } = require('../lib/shared');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'starry-voice-test-'));
}

test('SRT 解析、进度行解析与路径安全化', () => {
  const srt = [
    '1',
    '00:00:01,200 --> 00:00:04,500',
    '你好，这是模拟面试复盘。',
    '',
    '2',
    '00:01:05,000 --> 00:01:09,250',
    '重点聊聊 Android 权限机制。'
  ].join('\n');
  const segs = parseSrt(srt);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].t, 1.2);
  assert.equal(segs[0].text, '你好，这是模拟面试复盘。');
  assert.equal(segs[1].t, 65);
  assert.equal(segs[1].end, 69.25);

  const p1 = parseProgressLine('[01:23.450 --> 01:27.890] Spring Boot 相关问题');
  assert.ok(p1);
  assert.ok(Math.abs(p1.endSec - 87.89) < 0.01);
  assert.equal(p1.text, 'Spring Boot 相关问题');

  const p2 = parseProgressLine('[01:02:03.500 --> 01:02:08.000] 长时间录音');
  assert.ok(p2);
  assert.equal(p2.endSec, 3728);

  assert.equal(safeName('面试:复盘*记录?.'), '面试_复盘_记录_');
  assert.equal(safeName('CON'), '未命名录音');
  assert.equal(mdLink('面试复盘/2026-12-29_0015_test (1)#a/note.md'), './面试复盘/2026-12-29_0015_test%20%281%29%23a/note.md');
});

test('录音导入 → 自动转写 → 独立子文件夹归档 → 目录.md 与分类迁移全流程', async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp, 'data');
  const storageDir = path.join(tmp, 'recordings');
  const sampleAudio = path.join(tmp, '模拟面试复盘.mp3');
  fs.writeFileSync(sampleAudio, Buffer.from('FAKE_MP3_PAYLOAD_12345'));

  const fakeSrt = [
    '1',
    '00:00:00,500 --> 00:00:03,200',
    '今天复盘一下安卓系统的漏洞经历。',
    '',
    '2',
    '00:00:04,000 --> 00:00:07,500',
    '尤其是跨进程通信和权限校验部分。'
  ].join('\n');

  const adapter = new VoiceAdapter({
    dataDir,
    storageDir,
    silentNotify: true,
    seInfo: {
      found: true,
      seDir: 'D:\\coding\\Subtitle Edit',
      seExe: 'D:\\coding\\Subtitle Edit\\SubtitleEdit.exe',
      xxlExe: 'D:\\coding\\Subtitle Edit\\SpeechToText\\Purfview-Faster-Whisper-XXL\\faster-whisper-xxl.exe',
      ffmpegExe: 'D:\\coding\\Subtitle Edit\\ffmpeg\\ffmpeg.exe',
      models: ['large-v3-turbo', 'large-v3', 'small'],
      seDefaults: { model: 'large-v3-turbo', lang: 'zh', extraArgs: '--standard --compute_type float16' }
    },
    transcribeFn: async () => ({
      srt: fakeSrt,
      duration: 8
    })
  });

  const fakeHub = { root: tmp, cfg: { http: { port: 8787 } }, state: { devices: {} } };
  await adapter.init(fakeHub);

  // 1. 创建并等待自动转写完成
  const it = adapter.createFromFile(sampleAudio, {
    origName: '模拟面试复盘.mp3',
    category: '面试复盘',
    tags: '面试,安卓,待复盘',
    note: '需要重点整理通信机制',
    device: 'x9'
  });
  await adapter.queue;

  assert.equal(it.status, 'done');
  assert.equal(it.segments.length, 2);
  assert.equal(it.device, 'X9');
  assert.deepEqual(it.tags, ['面试', '安卓', '待复盘']);

  const itemDir = adapter.itemDirOf(it);
  assert.ok(fs.existsSync(path.join(itemDir, it.audioFile)), '原音频已落盘');
  assert.ok(fs.existsSync(path.join(itemDir, it.srtFile)), '.srt 已落盘');
  assert.ok(fs.existsSync(path.join(itemDir, it.txtFile)), '.txt 已落盘');
  assert.ok(fs.existsSync(path.join(itemDir, it.mdFile)), '.md 已落盘');
  assert.ok(fs.existsSync(path.join(itemDir, 'meta.json')), 'meta.json 已落盘');

  // 校验总目录与分类目录
  const rootCatalog = fs.readFileSync(path.join(storageDir, '目录.md'), 'utf8');
  assert.match(rootCatalog, /# 群星录音目录/);
  assert.match(rootCatalog, /模拟面试复盘/);
  assert.match(rootCatalog, /#安卓/);
  const catCatalog = fs.readFileSync(path.join(storageDir, '面试复盘', '目录.md'), 'utf8');
  assert.match(catCatalog, /模拟面试复盘/);
  const jsonCatalog = JSON.parse(fs.readFileSync(path.join(storageDir, 'catalog.json'), 'utf8'));
  assert.equal(jsonCatalog.items.length, 1);
  assert.equal(jsonCatalog.items[0].category, '面试复盘');

  // 2. 修改标题、分类与星标 → 自动迁移磁盘文件夹并刷新目录
  const oldDir = itemDir;
  adapter.updateRecord({
    id: it.id,
    title: '安卓漏洞复盘终稿',
    category: '课程学习',
    tags: ['安卓', '已整理'],
    summary: '总结跨进程通信与权限校验要点',
    star: 4
  });
  const newDir = adapter.itemDirOf(it);
  assert.notEqual(oldDir, newDir);
  assert.ok(!fs.existsSync(oldDir), '旧文件夹已移走');
  assert.ok(fs.existsSync(path.join(newDir, '安卓漏洞复盘终稿.mp3')), '音频已随标题改名');
  assert.ok(fs.existsSync(path.join(newDir, '安卓漏洞复盘终稿.md')), '笔记已随标题改名');
  const mdBody = fs.readFileSync(path.join(newDir, '安卓漏洞复盘终稿.md'), 'utf8');
  assert.match(mdBody, /## 摘要/);
  assert.match(mdBody, /## 重点星标/);
  assert.match(mdBody, /★ `\[00:04\]`/);

  // 3. 模拟在 Subtitle Edit 中手工修改 .srt 后同步回写
  const srtFile = path.join(newDir, it.srtFile);
  fs.writeFileSync(srtFile, '1\n00:00:00,500 --> 00:00:03,200\n人工校对后的第一句。\n', 'utf8');
  adapter.reloadSrt(it.id);
  assert.equal(it.segments.length, 1);
  assert.equal(it.segments[0].text, '人工校对后的第一句。');
  assert.match(fs.readFileSync(path.join(newDir, it.txtFile), 'utf8'), /人工校对后的第一句/);

  // 4. 分类重命名与删除（删除分类时自动迁回「收件箱」）
  adapter.manageCategory({ op: 'rename', oldName: '课程学习', newName: '技术归档' });
  assert.equal(it.category, '技术归档');
  assert.ok(fs.existsSync(adapter.itemDirOf(it)));

  adapter.manageCategory({ op: 'del', name: '技术归档' });
  assert.equal(it.category, '收件箱');
  assert.ok(fs.existsSync(adapter.itemDirOf(it)));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('星链分享音频自动触发转写钩子（含开关、类型过滤与防重）', async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp, 'data');
  const storageDir = path.join(tmp, 'recordings');
  const slDir = path.join(tmp, 'downloads_starry');
  fs.mkdirSync(slDir, { recursive: true });

  const audioFile = path.join(slDir, '手机录音_01.m4a');
  const imageFile = path.join(slDir, '截图.png');
  fs.writeFileSync(audioFile, Buffer.from('FAKE_M4A_CONTENT'));
  fs.writeFileSync(imageFile, Buffer.from('FAKE_PNG'));

  const adapter = new VoiceAdapter({
    dataDir,
    storageDir,
    silentNotify: true,
    transcribeFn: async () => ({ srt: '1\n00:00:00,000 --> 00:00:02,000\n来自手机星链的语音。\n', duration: 2 })
  });
  await adapter.init({ root: tmp, cfg: {}, state: { devices: {} } });

  // 非音频跳过
  const rImg = adapter.onStarlinkFile(imageFile, { device: 'x9' });
  assert.equal(rImg.queued, false);
  assert.equal(rImg.reason, 'not_audio');

  // 音频自动复制入队并保留原文件
  const rAud = adapter.onStarlinkFile(audioFile, { device: 'x9' });
  assert.equal(rAud.queued, true);
  assert.equal(rAud.category, '收件箱');
  await adapter.queue;
  assert.ok(fs.existsSync(audioFile), '星链收件夹原始音频保持不动');
  const it = adapter.getItem(rAud.id);
  assert.equal(it.source, 'starlink');
  assert.equal(it.device, 'X9');
  assert.ok(it.tags.includes('星链导入'));
  assert.equal(it.status, 'done');

  // 短时间同文件防重
  const rDup = adapter.onStarlinkFile(audioFile, { device: 'x9' });
  assert.equal(rDup.queued, false);
  assert.equal(rDup.reason, 'duplicate');

  // 关闭开关后不再自动入队
  const audioFile2 = path.join(slDir, '手机录音_02.mp3');
  fs.writeFileSync(audioFile2, Buffer.from('FAKE_MP3_2'));
  adapter.settings.starlinkAuto = false;
  const rOff = adapter.onStarlinkFile(audioFile2, { device: 'x9' });
  assert.equal(rOff.queued, false);
  assert.equal(rOff.reason, 'starlink_auto_off');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('MCP voice 工具（list / read / search / update）与共享主机路由', async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp, 'data');
  const storageDir = path.join(tmp, 'recordings');
  const sample = path.join(tmp, '讨论会.wav');
  fs.writeFileSync(sample, Buffer.from('FAKE_WAV'));

  const adapter = new VoiceAdapter({
    dataDir,
    storageDir,
    silentNotify: true,
    transcribeFn: async () => ({
      srt: '1\n00:00:01,000 --> 00:00:05,000\n我们要把群星录音和 Subtitle Edit 打通。\n',
      duration: 5
    })
  });
  const hub = {
    root: tmp,
    cfg: {},
    state: { devices: {}, adapters: {} },
    adapters: [adapter],
    action: async (ad, act, args) => {
      assert.equal(ad, 'voice');
      return adapter.actions()[act](args);
    }
  };
  await adapter.init(hub);
  const it = adapter.createFromFile(sample, { origName: '讨论会.wav', category: '会议沟通', tags: '群星' });
  await adapter.queue;

  const rpc = (method, params, id = 1) => handle(hub, { jsonrpc: '2.0', id, method, params });

  // 列表
  const listRes = JSON.parse((await rpc('tools/call', { name: 'voice_list', arguments: { category: '会议沟通' } })).result.content[0].text);
  assert.equal(listRes.total, 1);
  assert.equal(listRes.items[0].id, it.id);

  // 全文搜索
  const searchRes = JSON.parse((await rpc('tools/call', { name: 'voice_search', arguments: { query: 'Subtitle Edit' } })).result.content[0].text);
  assert.equal(searchRes.count, 1);
  assert.equal(searchRes.results[0].matches.length, 1);

  // 读取逐字稿
  const readRes = JSON.parse((await rpc('tools/call', { name: 'voice_read', arguments: { id: it.id, format: 'text' } })).result.content[0].text);
  assert.match(readRes.text, /Subtitle Edit/);

  // 更新标记
  const updRes = JSON.parse((await rpc('tools/call', { name: 'voice_update', arguments: { id: it.id, summary: '讨论了录音转写方案', tags: ['群星', '设计'] } })).result.content[0].text);
  assert.equal(updRes.summary, '讨论了录音转写方案');
  assert.deepEqual(updRes.tags, ['群星', '设计']);

  // 共享主机路由匹配 /voice 与 /api/voice/*
  const sr = new SharedRemote({ cfg: {} }, 8787);
  assert.equal(sr.handles('/voice'), true);
  assert.equal(sr.handles('/api/voice/upload?name=a.mp3'), true);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('ui/voice.html 内嵌脚本语法合法且遵守移动端边界标记', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'voice.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length > 0);
  scripts.forEach((m, idx) => {
    assert.doesNotThrow(() => new Function(m[1]), `ui/voice.html script[${idx}] 存在语法错误`);
  });
  assert.match(html, /html\.is-mobile \[data-pc\]/);
  assert.match(html, /data-pc="1"/);
  assert.match(html, /<script\s+src="\/android-koofr\.js"><\/script>/);
  assert.match(html, /pin:on/);
  assert.match(html, /@media\(max-width:520px\)/);
});

test('小窗本机零拷贝 importLocalPaths（仅限 loopback）、HUD 快照与无手机灵动岛控制', async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp, 'data');
  const storageDir = path.join(tmp, 'recordings');
  const localAudio = path.join(tmp, '顶栏拖入录音.mp3');
  const badFile = path.join(tmp, '普通文档.txt');
  fs.writeFileSync(localAudio, Buffer.from('FAKE_MP3_DROP'));
  fs.writeFileSync(badFile, 'hello');

  const adapter = new VoiceAdapter({
    dataDir,
    storageDir,
    silentNotify: true,
    transcribeFn: async () => ({
      srt: '1\n00:00:00,000 --> 00:00:03,000\n拖到顶栏灵动岛后自动转写完成。\n',
      duration: 3
    })
  });
  const IslandAdapter = require('../adapters/plugin/island');
  const island = new IslandAdapter();
  const hub = {
    root: tmp,
    cfg: { devices: [] },
    state: { devices: {}, adapters: {} },
    adapter: id => (id === 'voice' ? adapter : id === 'island' ? island : null)
  };
  await adapter.init(hub);
  await island.init(hub);

  // 非 loopback 请求必须拒绝
  assert.throws(
    () => adapter.importLocalPaths([localAudio], {}, { socket: { remoteAddress: '192.168.1.99' } }),
    /仅允许本机/
  );

  // 本机 127.0.0.1 零拷贝导入（自动跳过非音频文件）
  const imp = adapter.importLocalPaths([localAudio, badFile], { source: 'island' }, { socket: { remoteAddress: '::ffff:127.0.0.1' } });
  assert.equal(imp.count, 1);
  assert.equal(imp.skipped.length, 1);
  await adapter.queue;

  // HUD 快照与 Island 快照包含刚完成的 fresh 记录
  const snap = await island.snapshot(true);
  assert.ok(snap.voice && snap.voice.recentDone);
  assert.equal(snap.voice.recentDone.isFresh, true);
  assert.match(snap.voice.recentDone.text, /顶栏灵动岛/);

  // 即使未启用 ADB / 无手机连接，island.control 的 voice_dismiss 也能独立工作
  const res = await island.control({ cmd: 'voice_dismiss', value: snap.voice.recentDone.id });
  assert.equal(res.voice.recentDone.isFresh, false);

  // 校验 Windows 原生壳 Main.cs 已包含灵动岛拖放层、转写层与托盘防失焦锁
  const cs = fs.readFileSync(path.join(__dirname, '..', 'app', 'win', 'Main.cs'), 'utf8');
  assert.match(cs, /AllowDrop='True'/);
  assert.match(cs, /x:Name='VoiceDropLayer'/);
  assert.match(cs, /x:Name='VoiceLayer'/);
  assert.match(cs, /x:Name='BtnVoiceCopy'/);
  assert.match(cs, /m == "pin:on"/);
  assert.match(cs, /CopyLatestVoiceTranscript/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Windows CUDA 退出码 0xC0000409 (3221226505) 时若已生成有效 .srt 仍判定成功且不丢产物', async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp, 'data');
  const storageDir = path.join(tmp, 'recordings');
  const fakeXxl = path.join(tmp, 'faster-whisper-xxl.exe');
  const sample = path.join(tmp, 'cuda退出测试.mp3');
  fs.writeFileSync(fakeXxl, 'stub');
  fs.writeFileSync(sample, Buffer.from('FAKE_MP3'));

  let calls = 0;
  const adapter = new VoiceAdapter({
    dataDir,
    storageDir,
    silentNotify: true,
    seInfo: {
      found: true,
      seDir: tmp,
      seExe: '',
      xxlExe: fakeXxl,
      ffmpegExe: '',
      models: ['large-v3-turbo'],
      seDefaults: { model: 'large-v3-turbo', lang: 'zh', extraArgs: '--standard --compute_type float16' }
    },
    runWhisperFn: async (_exe, _args, _it, _t0, outDir) => {
      calls++;
      fs.writeFileSync(
        path.join(outDir, 'cuda退出测试.srt'),
        '1\n00:00:00,000 --> 00:00:03,200\nCUDA 卸载崩溃前已成功写出字幕。\n',
        'utf8'
      );
      return { code: 3221226505, stdout: 'Operation finished in: 0:00:43.710', stderr: '' };
    }
  });
  await adapter.init({ root: tmp, cfg: {}, state: { devices: {} } });
  const it = adapter.createFromFile(sample, { origName: 'cuda退出测试.mp3', category: '收件箱' });
  await adapter.queue;

  assert.equal(calls, 1, '已有有效字幕产物不应重复触发 ffmpeg 回退');
  assert.equal(it.status, 'done');
  assert.equal(it.segments.length, 1);
  assert.equal(it.text, 'CUDA 卸载崩溃前已成功写出字幕。');
  assert.ok(fs.existsSync(path.join(adapter.itemDirOf(it), it.srtFile)));

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('StarLink.receivePayload 支持多候选地址回退（首选不通时自动切到备用可达地址）', async () => {
  const tls = require('node:tls');
  const { PassThrough } = require('node:stream');
  const { loadOrCreate } = require('../lib/starlink/cert');
  const { StarLink } = require('../lib/starlink/core');
  const tmp = makeTempDir();
  const idA = loadOrCreate(path.join(tmp, 'a'), 'A', 'phone');
  const idB = loadOrCreate(path.join(tmp, 'b'), 'B', 'laptop');
  const slB = new StarLink({ identity: idB, trustDir: path.join(tmp, 'trust') });

  const payloadBuf = Buffer.from('STARLINK_MULTI_HOST_PAYLOAD_TEST_1234567890');
  const srv = tls.createServer({
    key: idA.keyPem,
    cert: idA.certPem,
    requestCert: true,
    rejectUnauthorized: false
  }, sock => {
    sock.end(payloadBuf);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const out = new PassThrough();
    const chunks = [];
    out.on('data', c => chunks.push(c));
    // d.address 指向一个必定超时的黑洞网段，但同时提供回环备选地址（通过 d.address='127.0.0.1' 测试或先试不可达 LAN 再回退 d.address）
    const d = { address: '127.0.0.1', certDer: idA.certDer };
    const n = await slB.receivePayload(
      d,
      { payloadSize: payloadBuf.length, payloadTransferInfo: { port } },
      out,
      null,
      { extraHosts: ['192.0.2.1', '10.255.255.1'], lanTimeoutMs: 200, connectTimeoutMs: 2000 }
    );
    assert.equal(n, payloadBuf.length);
    assert.equal(Buffer.concat(chunks).toString('utf8'), payloadBuf.toString('utf8'));
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
