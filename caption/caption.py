# 群星 · 实时字幕引擎
# 听电脑的声音（全局，或只听某一个软件）→ 本地语音识别（SenseVoice，中/英/日/韩/粤，CPU 就很快）→ 屏幕底部悬浮字幕。
# 由群星中台（adapters/caption.js）启动和管理；也能单独跑：
#   python caption.py --download                 下载模型（约 160MB，只需一次）
#   python caption.py --list                     列出正在出声的软件
#   python caption.py --source global            听全部声音
#   python caption.py --source app --app chrome.exe
# 输出：每行一个 JSON 到 stdout（中台读）：{"t":"partial"|"final"|"status"|"error"|"apps", ...}
import argparse, json, os, queue, sys, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, 'models')
SV_NAME = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'
SV_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/' + SV_NAME + '.tar.bz2'
VAD_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx'
SR = 16000

try: sys.stdout.reconfigure(encoding='utf-8', line_buffering=True)
except Exception: pass
_out_lock = threading.Lock()
_dbg = None
def out(**o):
    if _dbg:
        try: _dbg.write(time.strftime('%H:%M:%S ') + json.dumps(o, ensure_ascii=False) + '\n'); _dbg.flush()
        except Exception: pass
    with _out_lock:
        sys.stdout.write(json.dumps(o, ensure_ascii=False) + '\n'); sys.stdout.flush()

# ---------------- 模型下载 ----------------
def download():
    import urllib.request, tarfile
    os.makedirs(MODELS, exist_ok=True)
    def fetch(url, dst):
        def hook(n, bs, total):
            if total > 0 and n % 200 == 0: out(t='status', msg='下载中 %d%%' % min(100, n * bs * 100 // total))
        urllib.request.urlretrieve(url, dst, hook)
    if not os.path.exists(os.path.join(MODELS, 'silero_vad.onnx')):
        out(t='status', msg='下载语音检测模型'); fetch(VAD_URL, os.path.join(MODELS, 'silero_vad.onnx'))
    if not os.path.exists(os.path.join(MODELS, SV_NAME, 'model.int8.onnx')):
        tmp = os.path.join(MODELS, SV_NAME + '.tar.bz2')
        out(t='status', msg='下载识别模型（约 160MB）'); fetch(SV_URL, tmp)
        out(t='status', msg='解压'); tarfile.open(tmp, 'r:bz2').extractall(MODELS); os.remove(tmp)
    if not nemotron_ready():
        tmp = os.path.join(MODELS, NM_NAME + '.tar.bz2')
        out(t='status', msg='下载英文流式模型（约 460MB）'); fetch(NM_URL, tmp)
        out(t='status', msg='解压'); tarfile.open(tmp, 'r:bz2').extractall(MODELS); os.remove(tmp)
    if not parakeet_ready():
        tmp = os.path.join(MODELS, PK_NAME + '.tar.bz2')
        out(t='status', msg='下载英文识别模型（约 480MB）'); fetch(PK_URL, tmp)
        out(t='status', msg='解压'); tarfile.open(tmp, 'r:bz2').extractall(MODELS); os.remove(tmp)
    out(t='status', msg='模型就绪')

def models_ready():
    return os.path.exists(os.path.join(MODELS, 'silero_vad.onnx')) and os.path.exists(os.path.join(MODELS, SV_NAME, 'model.int8.onnx'))

# ---------------- 声音来源 ----------------
def to16k_mono(x, sr, ch):
    import numpy as np
    x = np.asarray(x, dtype=np.float32)
    if ch > 1: x = x.reshape(-1, ch).mean(axis=1)
    if sr != SR and len(x):
        n = int(len(x) * SR / sr)
        x = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)
    return x

def list_apps():
    """正在出声的软件：[{name, pid, active}]（Windows 音频会话）"""
    apps = {}
    try:
        from pycaw.pycaw import AudioUtilities
        for s in AudioUtilities.GetAllSessions():
            p = s.Process
            if not p: continue
            name = p.name()
            try: active = s.State == 1   # AudioSessionStateActive
            except Exception: active = False
            a = apps.setdefault(name.lower(), {'name': name, 'pids': [], 'active': False})
            a['pids'].append(p.pid); a['active'] = a['active'] or active
    except Exception as e:
        out(t='error', msg='列出软件失败：%s' % e)
    return sorted(apps.values(), key=lambda a: (not a['active'], a['name'].lower()))

def app_pid(exe):
    """这个软件正在用的音频会话的进程（Chrome/Edge 的声音在专门的音频子进程里，直接抓它）。
    不扫全部进程的父子关系——那在 Windows 上非常慢，会把整个程序拖住。"""
    hit = [a for a in list_apps() if a['name'].lower() == exe.lower()]
    if not hit: return None
    return hit[0]['pids'][0]

def src_global(q, stop):
    import pyaudiowpatch as pa
    p = pa.PyAudio()
    dev = p.get_default_wasapi_loopback()
    sr, ch = int(dev['defaultSampleRate']), dev['maxInputChannels']
    out(t='status', msg='在听：全部声音（%s）' % dev['name'])
    def cb(data, frames, info, flags):
        import numpy as np
        q.put(to16k_mono(np.frombuffer(data, dtype=np.float32), sr, ch)); return (None, pa.paContinue)
    st = p.open(format=pa.paFloat32, channels=ch, rate=sr, input=True, input_device_index=dev['index'],
                frames_per_buffer=int(sr * 0.1), stream_callback=cb)
    st.start_stream()
    while not stop.is_set() and st.is_active(): time.sleep(0.2)
    st.stop_stream(); st.close(); p.terminate()

def src_app(q, stop, exe):
    import numpy as np, psutil
    from proctap import ProcessAudioCapture, STANDARD_SAMPLE_RATE, STANDARD_CHANNELS
    waiting = False
    while not stop.is_set():
        pid = app_pid(exe)
        if not pid:
            if not waiting: out(t='status', msg='等 %s 出声…（打开它、放点东西）' % exe); waiting = True
            time.sleep(3); continue
        waiting = False
        out(t='status', msg='在听：%s（pid %d）' % (exe, pid))
        # proc-tap 1.1：统一输出 48kHz 双声道 float32；抓这个进程连同它的子进程
        tap = ProcessAudioCapture(pid, on_data=lambda pcm, frames: q.put(
            to16k_mono(np.frombuffer(pcm, dtype=np.float32), STANDARD_SAMPLE_RATE, STANDARD_CHANNELS)))
        tap.start()
        n = 0
        while not stop.is_set() and psutil.pid_exists(pid):
            time.sleep(1); n += 1
            if n % 10 == 0 and app_pid(exe) not in (pid, None): break   # 换了一个进程在出声（比如浏览器重启了音频进程）
        try: tap.close()
        except Exception: pass
        if not stop.is_set(): out(t='status', msg='%s 的声音进程变了，重新找' % exe)

def src_file(q, stop, path):
    """测试用：按真实速度播放一个 wav"""
    import soundfile as sf
    x, sr = sf.read(path, dtype='float32', always_2d=True)
    x = to16k_mono(x.reshape(-1), sr, x.shape[1])
    for i in range(0, len(x), 1600):
        if stop.is_set(): break
        q.put(x[i:i + 1600]); time.sleep(0.1)
    import numpy as np
    q.put(np.zeros(SR, dtype=np.float32)); time.sleep(1.5); stop.set()

# ---------------- 稳定输出用的小工具 ----------------
PUNCT = set('。.？?！!，,、；;：:“”"\'‘’（）() -—…·')
def ncount(s):
    """不算标点和空格的字数（识别器常常改标点：'升级，是吗' ↔ '升级是吗'，比较时忽略它们）"""
    return sum(1 for c in s if c not in PUNCT)
def after_n(t, n):
    """t 里跳过前 n 个"实字"之后剩下的部分"""
    if n <= 0: return t
    k = 0
    for i, c in enumerate(t):
        if c not in PUNCT:
            k += 1
            if k == n: return t[i + 1:]
    return ''
def strip_norm(s): return ''.join(c for c in s if c not in PUNCT)
def rest_after(t, committed):
    """新识别结果 t 里，已显示文字之后的那部分。
    先用已显示文字的最后几个字当"锚"，在 t 里找离预期位置最近的那一处接上；
    找不到再按字数对齐。（光按字数会错位：识别器在前面多认/少认一个字，后面就会重复或漏字，比如"东西西"）"""
    n = ncount(committed)
    if n <= 0: return t
    cn = strip_norm(committed)
    idx = [i for i, c in enumerate(t) if c not in PUNCT]
    tn = ''.join(t[i] for i in idx)
    for k in (4, 3, 2):
        if len(cn) < k: continue
        a, best, j = cn[-k:], None, tn.find(cn[-k:])
        while j >= 0:
            end = j + k
            if best is None or abs(end - n) < abs(best - n): best = end
            j = tn.find(a, j + 1)
        if best is not None and abs(best - n) <= 6:
            return t[idx[best - 1] + 1:]
    return after_n(t, n)

# ---------------- 识别 ----------------
# 两个模型：
#   · 英文（--lang en）：NVIDIA Parakeet TDT 0.6B（int8，CPU）——英文准确率比 SenseVoice 高一大截，自带标点和大小写
#   · 其他语言 / auto：SenseVoice（中/英/日/韩/粤）
# 两个都给每个词的时间戳，下面的"定稿"就靠它。
LANGS = {'auto': 'auto', 'zh': 'zh', 'en': 'en', 'ja': 'ja', 'ko': 'ko', 'yue': 'yue'}
PK_NAME = 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8'
PK_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/' + PK_NAME + '.tar.bz2'

def parakeet_ready():
    return os.path.exists(os.path.join(MODELS, PK_NAME, 'encoder.int8.onnx'))

def default_threads():
    return max(2, min(8, (os.cpu_count() or 4) // 2))

def recognizer(lang, threads, model='auto'):
    """返回 {'sv': SenseVoice 或 None, 'pk': Parakeet 或 None}。
    英语 → 只用 Parakeet；自动 → 两个都加载，每句话先用 SenseVoice 认语种，是英语就交给 Parakeet"""
    threads = threads or default_threads()
    if nemotron_ready() and (model == 'stream' or (model == 'auto' and lang == 'en')):
        out(t='status', msg='识别模型：Nemotron 流式（英文，边听边出字）')
        return {'nm': load_nm(threads)}
    pk_ok = parakeet_ready() and model != 'sensevoice'
    if pk_ok and (model == 'parakeet' or lang == 'en'):
        out(t='status', msg='识别模型：Parakeet（英文）')
        return {'sv': None, 'pk': load_pk(threads)}
    sv = load_sv(lang, threads)
    if pk_ok and lang == 'auto':
        out(t='status', msg='识别模型：自动（英文 Parakeet / 其他 SenseVoice）')
        return {'sv': sv, 'pk': load_pk(threads)}
    out(t='status', msg='识别模型：SenseVoice')
    return {'sv': sv, 'pk': None}

def load_pk(threads):
    import sherpa_onnx
    d = os.path.join(MODELS, PK_NAME)
    return sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=os.path.join(d, 'encoder.int8.onnx'), decoder=os.path.join(d, 'decoder.int8.onnx'),
            joiner=os.path.join(d, 'joiner.int8.onnx'), tokens=os.path.join(d, 'tokens.txt'),
            model_type='nemo_transducer', num_threads=threads)

def load_sv(lang, threads):
    import sherpa_onnx
    d = os.path.join(MODELS, SV_NAME)
    return sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=os.path.join(d, 'model.int8.onnx'), tokens=os.path.join(d, 'tokens.txt'),
        num_threads=threads, use_itn=True, language=LANGS.get(lang, 'auto'))

def is_cjk(s): return any(ord(c) >= 0x2e80 for c in s)
def norm_w(s): return ''.join(c for c in s.lower() if c not in PUNCT)
END_P = set('。.？?！!')

def to_words(res, t0):
    """识别结果 → 词列表 [[文字, 开始时间(秒, 这句话里的绝对时间)], ...]
    英文：带前导空格的 token 开新词，其余（半个词、标点）接在上一个词后面；中日韩：一个字一个词"""
    ws = []
    space = False
    for tok, t in zip(res.tokens, res.timestamps):
        tok = tok.replace('▁', ' ')
        if not tok or tok.startswith('<|'): continue
        s = tok.strip()
        if not s: space = True; continue          # 单独一个"▁"：下一个 token 开新词（不然 "get 50" 会粘成 "get50"）
        if space and not tok.startswith(' ') and not is_cjk(tok): tok = ' ' + tok
        space = False
        punct = all(c in PUNCT for c in s)
        if ws and (punct or (not tok.startswith(' ') and not is_cjk(tok) and not is_cjk(ws[-1][0]))):
            ws[-1][0] += tok
        else:
            ws.append([tok, t0 + float(t)])
    return ws

def asr_loop(q, stop, rec, on_text):
    """边听边出字，定下来的字永远不再改：
    · silero VAD 断句（停顿 0.3 秒算一句说完）
    · 说话过程中反复识别"还没定下来的那一小段"（不是整句重来，所以不会越说越慢）
    · 连续两次识别结果里一样的词 → 定稿（白字），之后不管识别器怎么改都不动；其余是灰字预览
    · 定稿的词用时间戳记住位置，识别窗口往前滑，只留 1 秒上下文
    · 一句说完：把剩下的灰字定稿；整句不会再被重新识别替换"""
    import numpy as np, sherpa_onnx
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = os.path.join(MODELS, 'silero_vad.onnx')
    cfg.silero_vad.threshold = 0.45
    cfg.silero_vad.min_silence_duration = 0.3
    cfg.silero_vad.min_speech_duration = 0.2
    cfg.silero_vad.max_speech_duration = 60      # 长句我们自己按标点分，VAD 不切
    cfg.sample_rate = SR
    vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=90)
    W = cfg.silero_vad.window_size
    pending = np.zeros(0, dtype=np.float32)
    preroll = np.zeros(0, dtype=np.float32)
    lv_at, lv_sum, lv_n = time.time(), 0.0, 0
    # 调试：把听到的声音存下来（16kHz float32，只存这一次运行的前 15 分钟，下次运行覆盖）
    try: rec_f = open(os.path.join(HERE, 'last_audio.f32'), 'wb', buffering=0)
    except Exception: rec_f = None
    rec_n = [0]

    st = {}
    def reset():
        st.update(buf=[], blen=0, t0=0.0, cut=0.0, prev=[], text='', last=None, sent_t=0.0, last_dec=0.0, dec_dt=0.2, dec_len=0, rec=None, fin=False)
    reset()

    def run(r, audio):
        s = r.create_stream(); s.accept_waveform(SR, audio); r.decode_stream(s); return s.result

    def decode():
        audio = np.concatenate(st['buf']) if st['buf'] else np.zeros(0, dtype=np.float32)
        if len(audio) < SR * 0.15: return []
        t = time.time()
        r = st['rec']
        if r is None:
            if not rec['pk']: r = rec['sv']
            elif not rec['sv']: r = rec['pk']
            elif len(audio) >= SR * 1.0 or st['fin']:
                lg = run(rec['sv'], audio).lang          # 这句话说的是什么语言：英语交给 Parakeet
                r = rec['pk'] if 'en' in lg else rec['sv']
            else:
                return []                                # 还不到 1 秒，先不猜
            st['rec'] = r
        class _S: pass
        s = _S(); s.result = run(r, audio)
        st['dec_dt'] = time.time() - t; st['last_dec'] = time.time(); st['dec_len'] = st['blen']
        return to_words(s.result, st['t0'])

    def commit(words):
        for w, t in words:
            if not st['text']: w = w.lstrip()
            st['text'] += w; st['last'] = (norm_w(w), t)
            if w.rstrip()[-1:] in END_P:              # 句号/问号/叹号定下来了 → 这句交出去，下一句另起一行
                on_text('final', st['text']); st['text'] = ''; st['sent_t'] = time.time()

    def step(final):
        ws = decode()
        cut = st['cut']
        new = [w for w in ws if w[1] >= cut - 0.08]
        # 窗口滑动后，上一个定稿的词有时会被再认一遍：去掉
        while new and st['last'] and norm_w(new[0][0]) == st['last'][0] and new[0][1] < cut + 0.35: new.pop(0)
        # 再按文字查一遍：开头几个词拼起来正好是已定稿文字的结尾（"wish to" / "any more" 被认了两遍）→ 去掉
        done = norm_w(st['text'][-60:])
        for j in range(min(5, len(new)), 0, -1):
            sj = ''.join(norm_w(w) for w, _ in new[:j])
            if len(sj) >= 2 and done.endswith(sj) and new[j - 1][1] < cut + 1.2:
                new = new[j:]; break
        if final:
            if new: commit(new)
            return
        end_t = st['t0'] + st['blen'] / SR
        k = 0
        prev = st['prev']
        while k < len(new) - 1 and k < len(prev) and norm_w(new[k][0]) == norm_w(prev[k][0]) and new[k][1] < end_t - 0.4:
            k += 1                                 # 最后一个词永远先不定（可能只听到半个、句号也是识别器瞎补的）
        # 背景音乐吵、结果一直不稳定时：超过 4 秒的老词不等了，直接定稿（保证窗口不会越拖越长、越来越慢）
        while k < len(new) - 1 and new[k][1] < end_t - 4.0: k += 1
        if k:
            commit(new[:k])
            st['cut'] = new[k][1] - 0.04
        st['prev'] = new[k:]
        tail = ''.join(w for w, _ in new[k:]).rstrip('。.？?！!，,、；;：: ')
        if not st['text']: tail = tail.lstrip()
        if st['text'] or (tail and st['blen'] > SR * 0.6): on_text('partial', st['text'], tail)   # 刚开口不到 0.6 秒先不出灰字（容易瞎猜）
        # 识别窗口往前滑：定稿位置之前只留 1 秒上下文，后面的识别永远只算几秒音频
        if k and st['blen'] > SR * 4:
            keep_from = int((st['cut'] - 1.0 - st['t0']) * SR)
            if keep_from > 0:
                audio = np.concatenate(st['buf'])[keep_from:]
                st['buf'] = [audio]; st['blen'] = len(audio); st['t0'] += keep_from / SR
                st['dec_len'] -= keep_from        # 窗口往前滑了，"上次识别到哪"也要跟着挪，不然会以为没有新声音、卡住好几秒
        # 一口气说很久：在句末标点处把这句交出去（只交已经定下来的字，不会改）
        long_for = time.time() - st['sent_t']
        if k and st['text'] and (long_for > 10 and st['text'][-1] in END_P or long_for > 25):
            on_text('final', st['text']); st['text'] = ''; st['sent_t'] = time.time()

    while not stop.is_set():
        try: chunk = q.get(timeout=0.3)
        except queue.Empty: chunk = None
        now = time.time()
        if chunk is not None and len(chunk): lv_sum += float(np.sqrt(np.mean(chunk * chunk))); lv_n += 1
        if now - lv_at > 3:
            out(t='level', rms=round(lv_sum / lv_n, 4) if lv_n else 0, chunks=lv_n); lv_at, lv_sum, lv_n = now, 0.0, 0
        if chunk is None: continue
        # 识别比音频慢的时候（积压），一次把队列里攒的都拿出来，不要一块一块慢慢追
        chunks = [chunk]
        while True:
            try: chunks.append(q.get_nowait())
            except queue.Empty: break
        chunk = np.concatenate(chunks)
        if rec_f and rec_n[0] < SR * 900:
            rec_f.write(chunk.astype(np.float32).tobytes()); rec_n[0] += len(chunk)
        pending = np.concatenate([pending, chunk])
        # 一小格（32ms）一小格地喂 VAD：每格声音归哪句话，跟 VAD 的判断严格对齐，
        # 不然一句结束时，下一句开头的声音会被算进上一句（"presented / Presented" 这种重复和断错）
        while len(pending) >= W:
            w, pending = pending[:W], pending[W:]
            vad.accept_waveform(w)
            if vad.is_speech_detected():
                if not st['buf']:
                    st['buf'].append(preroll.copy()); st['blen'] += len(preroll); st['sent_t'] = time.time()
                st['buf'].append(w); st['blen'] += len(w)
            else:
                preroll = np.concatenate([preroll, w])[-int(SR * 0.4):]
            while not vad.empty():                 # 一句说完：剩下的灰字定稿
                vad.pop()
                preroll = np.zeros(0, dtype=np.float32)   # 预留的开头只要这句话之后的声音，不带上一句的尾巴
                if st['buf']: st['fin'] = True; step(True)
                if st['text']: on_text('final', st['text'])
                reset()
        # 上一次识别花多久，就至少隔多久再识别（CPU 慢时自动放慢，不积压）；新音频不到 0.15 秒不识别
        if (st['buf'] and vad.is_speech_detected() and time.time() - st['last_dec'] > max(0.25, st['dec_dt'] * 1.2)
                and st['blen'] - st['dec_len'] > SR * 0.15):
            step(False)


# ---------------- 真流式（英文）：Nemotron Speech Streaming 0.6B ----------------
# 和 YouTube / 系统实时字幕一样的做法：模型边听边出字（每 160ms 一小块），
# 出来的字只往后加、永远不回头改，所以白字一出来就是最终结果，没有灰字、没有"等一会儿再改"。
NM_NAME = 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-160ms-int8-2026-04-25'
NM_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/' + NM_NAME + '.tar.bz2'

def nemotron_ready():
    return os.path.exists(os.path.join(MODELS, NM_NAME, 'encoder.int8.onnx'))

def load_nm(threads):
    import sherpa_onnx
    d = os.path.join(MODELS, NM_NAME)
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        encoder=os.path.join(d, 'encoder.int8.onnx'), decoder=os.path.join(d, 'decoder.int8.onnx'),
        joiner=os.path.join(d, 'joiner.int8.onnx'), tokens=os.path.join(d, 'tokens.txt'),
        num_threads=threads, decoding_method='greedy_search',
        enable_endpoint_detection=False)

def stream_loop(q, stop, rec, on_text):
    import numpy as np
    rec = rec['nm']
    s = rec.create_stream()
    done = 0                       # 这段识别结果里，已经作为整句交出去的字数
    shown = None
    lv_at, lv_sum, lv_n = time.time(), 0.0, 0
    try: rec_f = open(os.path.join(HERE, 'last_audio.f32'), 'wb', buffering=0)
    except Exception: rec_f = None
    rec_n = 0
    last_text, last_change = '', time.time()
    quiet = 0.0                    # 连续多少秒完全没声音（视频暂停）：不喂模型，省 CPU

    def flush(text, final_all):
        nonlocal done, shown
        cur = text[done:]
        # 模型有时停顿后才补上一句的标点：新一行开头的标点直接丢掉（不然会出现 ", the …" 或单独一个 "."）
        k = 0
        while k < len(cur) and (cur[k] == ' ' or cur[k] in PUNCT): k += 1
        if k and k < len(cur) or (k and k == len(cur)): done += k; cur = text[done:]
        # 句号/问号/叹号后面已经开始下一个词了 → 前面这句交出去，下一句另起一行
        while True:
            m = None
            for i, c in enumerate(cur):
                if c in END_P and i + 1 < len(cur) and cur[i + 1] == ' ':
                    m = i; break
            if m is None: break
            sent = cur[:m + 1].strip()
            if sent: on_text('final', sent)
            done += m + 1; cur = text[done:]
        cur_s = cur.strip()
        if final_all:
            if cur_s: on_text('final', cur_s)
            shown = None
        elif cur_s and cur_s != shown:
            on_text('partial', cur_s, ''); shown = cur_s

    while not stop.is_set():
        try: chunk = q.get(timeout=0.3)
        except queue.Empty: chunk = None
        now = time.time()
        if chunk is not None and len(chunk): lv_sum += float(np.sqrt(np.mean(chunk * chunk))); lv_n += 1
        if now - lv_at > 3:
            out(t='level', rms=round(lv_sum / lv_n, 4) if lv_n else 0, chunks=lv_n); lv_at, lv_sum, lv_n = now, 0.0, 0
        if chunk is None: continue
        chunks = [chunk]
        while True:
            try: chunks.append(q.get_nowait())
            except queue.Empty: break
        chunk = np.concatenate(chunks)
        if rec_f and rec_n < SR * 900:
            rec_f.write(chunk.astype(np.float32).tobytes()); rec_n += len(chunk)
        if float(np.max(np.abs(chunk))) < 1e-4:
            quiet += len(chunk) / SR
            if quiet > 2.0: continue
        else:
            quiet = 0.0
        s.accept_waveform(SR, chunk)
        while rec.is_ready(s): rec.decode_stream(s)
        text = rec.get_result(s)
        # 停顿判断自己做：超过 1 秒没出新字 → 这句交出去，下一句另起一行。
        # （不用模型自带的 endpoint：那个只有 reset 才会清掉，不 reset 就会每个词都被当成一句）
        if text != last_text: last_text, last_change = text, now
        if text[done:].strip() and now - last_change > 1.0:
            flush(text, True); done = len(text)
            if len(text) > 1500: rec.reset(s); done = 0; last_text = ''   # 攒太多字才清空一次（清空会丢上下文）
        else:
            flush(text, False)


# ---------------- 悬浮字幕窗口 ----------------
class Overlay:
    """屏幕下方的滚动字幕（像电视直播字幕）：
    · 左对齐、最多两行，满了旧行往上推 —— 整行不会左右晃
    · 定下来的字一个个打出来（积压多了自动加速），不会一下蹦一串
    · 还没定下来的最后几个字用灰色跟在后面；定下来的字不再改
    · 一句说完用整句识别结果为准（准确率优先：和预览不同时只在这时改一次）
    · 深色底条 + 白字，只更新变了的地方，不闪；置顶、鼠标穿透、7 秒没新字自动隐藏"""
    def __init__(self, font=26, bottom=90, lines=2):
        import tkinter as tk, tkinter.font as tkfont
        if sys.platform == 'win32':   # 高分屏下字不发虚
            try: import ctypes; ctypes.windll.shcore.SetProcessDpiAwareness(1)
            except Exception: pass
        self.root = tk.Tk()
        self.root.overrideredirect(True)
        self.root.attributes('-topmost', True)
        KEY = '#010203'
        self.root.configure(bg=KEY)
        try: self.root.attributes('-transparentcolor', KEY); self.root.attributes('-alpha', 0.94)
        except Exception: pass
        sw, sh = self.root.winfo_screenwidth(), self.root.winfo_screenheight()
        self.f = tkfont.Font(family='Microsoft YaHei UI', size=font, weight='bold')
        self.lh = int(self.f.metrics('linespace') * 1.25)
        self.N = lines
        self.W = int(sw * 0.66)
        self.H = self.lh * lines + 8
        # 位置：上次拖到哪就在哪（没拖过：屏幕下方居中）
        self.pos_file = os.path.join(HERE, 'overlay_pos.json')
        x, y = (sw - self.W) // 2, sh - self.H - bottom
        try:
            p = json.load(open(self.pos_file, encoding='utf-8')); x, y = int(p['x']), int(p['y'])
            x = max(-self.W // 2, min(sw - self.W // 2, x)); y = max(0, min(sh - self.H // 2, y))
        except Exception: pass
        self.root.geometry('%dx%d+%d+%d' % (self.W, self.H, x, y))
        self.c = tk.Canvas(self.root, width=self.W, height=self.H, bg=KEY, highlightthickness=0)
        self.c.pack()
        # 鼠标按住深色字幕条拖动（透明的地方鼠标照样点到下面的视频）
        self.c.configure(cursor='fleur')
        self._drag = None
        def down(e): self._drag = (e.x_root - self.root.winfo_x(), e.y_root - self.root.winfo_y()); self.last = time.time()
        def move(e):
            if self._drag: self.root.geometry('+%d+%d' % (e.x_root - self._drag[0], e.y_root - self._drag[1])); self.last = time.time()
        def up(e):
            self._drag = None
            try: json.dump({'x': self.root.winfo_x(), 'y': self.root.winfo_y()}, open(self.pos_file, 'w', encoding='utf-8'))
            except Exception: pass
        self.c.bind('<ButtonPress-1>', down); self.c.bind('<B1-Motion>', move); self.c.bind('<ButtonRelease-1>', up)
        self.padx = 14
        self.maxw = self.W - 2 * self.padx - 8
        self.items = []
        for i in range(lines):
            y = 4 + i * self.lh
            bg = self.c.create_rectangle(0, y, 0, y + self.lh - 4, fill='#0b0e1c', outline='', state='hidden')
            tx = self.c.create_text(self.padx, y + (self.lh - 4) // 2, text='', font=self.f, fill='#ffffff', anchor='w')
            tl = self.c.create_text(self.padx, y + (self.lh - 4) // 2, text='', font=self.f, fill='#8f96aa', anchor='w')
            self.items.append((bg, tx, tl))
        self.history = []         # 已经说完的句子
        self.target = ''          # 当前这句已经定下来的字
        self.shown = ''           # 当前这句已经打出来的字（追着 target 跑）
        self.tail = ''            # 还没定下来的尾巴（灰色）
        self.done = False         # 当前这句已经收到定稿
        self.last = 0
        self.drawn = None
        self.q = queue.Queue()
        self.root.after(200, self._clickthrough)
        self.root.after(30, self._pump)

    def _clickthrough(self):
        if sys.platform != 'win32': return
        import ctypes
        hwnd = ctypes.windll.user32.GetParent(self.root.winfo_id())
        GWL_EXSTYLE, WS_EX_LAYERED, WS_EX_TRANSPARENT, WS_EX_TOOLWINDOW, WS_EX_NOACTIVATE = -20, 0x80000, 0x20, 0x80, 0x08000000
        st = ctypes.windll.user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        # 不再整窗鼠标穿透：透明色（KEY）的地方系统本来就会让鼠标穿过去，只有深色字幕条能被按住拖动
        st &= ~WS_EX_TRANSPARENT
        ctypes.windll.user32.SetWindowLongW(hwnd, GWL_EXSTYLE, st | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)

    def push(self, kind, text, tail=''): self.q.put((kind, text, tail))

    def _wrap(self, text):
        """按实际像素宽度折行；英文尽量在空格处断"""
        out, line = [], ''           # 折行不丢字：各行拼起来 == 原文（方便按位置分白字/灰字）
        for ch in text:
            if self.f.measure((line + ch).rstrip()) <= self.maxw: line += ch; continue
            i = line.rfind(' ')
            if i > len(line) * 0.5 and ch != ' ': out.append(line[:i + 1]); line = line[i + 1:] + ch
            else: out.append(line); line = ch
        if line: out.append(line)
        return out

    def _finish(self):
        if self.shown: self.history = (self.history + [self.shown])[-3:]
        self.target = self.shown = self.tail = ''; self.done = False

    def _pump(self):
        now = time.time()
        try:
            while True:
                kind, text, tail = self.q.get_nowait()
                self.last = now
                if kind == 'partial':
                    if self.done: self.shown = self.target; self._finish()   # 上一句还没打完下一句就来了：直接补全上一句
                    if text.startswith(self.target) or not self.shown: self.target = text
                    else: self.target = self.target + rest_after(text, self.target)
                    self.tail = tail
                elif kind == 'final':
                    # 定稿和已显示的只差标点 → 保留已显示的，只把后面补上；实字不一样才整句换成定稿（准确率优先）
                    if self.shown and strip_norm(text).startswith(strip_norm(self.shown)):
                        self.target = self.shown + rest_after(text, self.shown)
                    else:
                        self.target = text
                    self.tail, self.done = '', True
        except queue.Empty: pass
        # 打字机：每帧打 1 个字，积压越多打得越快
        if not self.target.startswith(self.shown):
            self.shown = self.target                       # 定稿和预览不一样：以定稿为准，直接换
        elif len(self.shown) < len(self.target):
            back = len(self.target) - len(self.shown)
            self.shown = self.target[:len(self.shown) + 1 + back // 12]   # 平时一帧一个字，积压 12 个以上才加速
        if self.done and self.shown == self.target: self._finish()
        # 排版：上一句 + 当前这句，折行后取最后两行
        if now - self.last > 7: self.history = []; cur = ''; tail = ''
        else: cur, tail = self.shown, self.target[len(self.shown):] + self.tail   # 还没打出来的字先灰着，打到了变白，不会忽隐忽现
        rows = []
        if self.history: rows += [(l.rstrip(), '', True) for l in self._wrap(self.history[-1])]
        if cur or tail:              # 白字 + 灰字一起折行，灰字跟着换行，不会因为一行放不下就消失
            pos, n = 0, len(cur)
            for l in self._wrap(cur + tail):
                w = max(0, min(len(l), n - pos))
                rows.append((l[:w].rstrip() if w == len(l) else l[:w], l[w:].rstrip(), False))
                pos += len(l)
        rows = rows[-self.N:]
        if rows != self.drawn:
            self.drawn = rows
            for i, (bg, tx, tl) in enumerate(self.items):
                if i >= len(rows):
                    for it in (bg, tx, tl): self.c.itemconfig(it, state='hidden')
                    continue
                text, t2, old = rows[i]
                w = self.f.measure(text)
                self.c.itemconfig(tx, text=text, fill='#b9c0d0' if old else '#ffffff', state='normal')
                self.c.itemconfig(tl, text=t2, state='normal')
                self.c.coords(tl, self.padx + w, self.c.coords(tx)[1])
                x1 = self.padx + w + (self.f.measure(t2) if t2 else 0)
                y = 4 + i * self.lh
                self.c.coords(bg, self.padx - 10, y, x1 + 10, y + self.lh - 4)
                self.c.itemconfig(bg, state='normal')
        self.root.after(30, self._pump)

    def run(self, stop):
        def check():
            if stop.is_set(): self.root.destroy()
            else: self.root.after(300, check)
        check(); self.root.mainloop()

# ---------------- 主程序 ----------------
def hotkeys(stop):
    """全局快捷键：Ctrl+Alt+G = 标记「猜猜看」，Ctrl+Alt+L = 标记「查过了」。
    只往 stdout 报一行 {"t":"mark"}，群星收到后把这一刻前后的字幕句子存进英语标记收件箱。"""
    if sys.platform != 'win32': return
    import ctypes
    from ctypes import wintypes
    u32 = ctypes.windll.user32
    MOD = 0x0001 | 0x0002 | 0x4000          # Alt + Ctrl + 不重复触发
    keys = {1: ('G', 0x47), 2: ('L', 0x4C)}
    ok = [i for i, (_, vk) in keys.items() if u32.RegisterHotKey(None, i, MOD, vk)]
    if len(ok) < len(keys): out(t='status', msg='有快捷键被别的软件占了：' + ','.join('Ctrl+Alt+' + keys[i][0] for i in keys if i not in ok))
    msg = wintypes.MSG()
    while not stop.is_set():
        if u32.PeekMessageW(ctypes.byref(msg), None, 0x0312, 0x0312, 1):   # WM_HOTKEY
            k = keys.get(msg.wParam)
            if k:
                fg = ''
                try:
                    h = u32.GetForegroundWindow(); n = u32.GetWindowTextLengthW(h)
                    b = ctypes.create_unicode_buffer(n + 1); u32.GetWindowTextW(h, b, n + 1); fg = b.value
                except Exception: pass
                out(t='mark', kind=k[0], window=fg[:200])
        else: time.sleep(0.05)
    for i in ok: u32.UnregisterHotKey(None, i)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--download', action='store_true')
    ap.add_argument('--list', action='store_true')
    ap.add_argument('--source', default='global', choices=['global', 'app', 'file'])
    ap.add_argument('--app', default='')
    ap.add_argument('--file', default='')
    ap.add_argument('--lang', default='auto')
    ap.add_argument('--threads', type=int, default=0)
    ap.add_argument('--model', default='auto', choices=['auto', 'stream', 'parakeet', 'sensevoice'])
    ap.add_argument('--font', type=int, default=26)
    ap.add_argument('--bottom', type=int, default=90)
    ap.add_argument('--no-overlay', action='store_true')
    ap.add_argument('--managed', action='store_true', help='由群星启动：stdin 关闭就退出')
    a = ap.parse_args()

    if a.download: download(); return
    if a.list: out(t='apps', apps=list_apps()); return
    if not models_ready(): out(t='error', msg='模型还没下载'); sys.exit(2)
    # 诊断：每 20 秒把所有线程在干什么写进 caption.log（卡住时看这里）
    import faulthandler
    global _dbg
    _dbg = open(os.path.join(HERE, 'caption.log'), 'w', encoding='utf-8')
    faulthandler.dump_traceback_later(20, repeat=True, file=_dbg)

    # 先在主线程把所有带 C 扩展的库导入、模型加载好，再开窗口和线程。
    # （Windows 上在子线程里第一次 import numpy 等，和 Tk 窗口一起会卡死——就是"Python 未响应"）
    out(t='status', msg='加载模型…')
    import numpy, sherpa_onnx, psutil  # noqa: F401
    if a.source == 'app': list_apps()   # comtypes/pycaw 也在主线程先初始化一次
    if a.source == 'app':
        import proctap  # noqa: F401
        from pycaw.pycaw import AudioUtilities  # noqa: F401
    elif a.source == 'global':
        import pyaudiowpatch  # noqa: F401
    rec = recognizer(a.lang, a.threads, a.model)

    q, stop = queue.Queue(maxsize=200), threading.Event()
    ov = None if a.no_overlay else Overlay(a.font, a.bottom)
    def on_text(kind, text, tail=''):
        if kind == 'partial': out(t=kind, text=text + tail, stable=text)
        else: out(t=kind, text=text)
        if ov: ov.push(kind, text, tail)

    def guard(fn, *args):
        def run():
            try: fn(*args)
            except Exception as e:
                out(t='error', msg='%s：%s' % (fn.__name__, e)); stop.set()
        return threading.Thread(target=run, daemon=True)

    src = {'global': lambda: guard(src_global, q, stop), 'app': lambda: guard(src_app, q, stop, a.app),
           'file': lambda: guard(src_file, q, stop, a.file)}[a.source]()
    asr = guard(stream_loop if 'nm' in rec else asr_loop, q, stop, rec, on_text)
    asr.start(); src.start()
    threading.Thread(target=lambda: hotkeys(stop), daemon=True).start()
    out(t='status', msg='字幕已开始')
    # 中台关掉 stdin = 让我退出
    if a.managed: threading.Thread(target=lambda: (sys.stdin.read(), stop.set()), daemon=True).start()
    try:
        if ov: ov.run(stop)
        else:
            while not stop.is_set(): time.sleep(0.2)
    except KeyboardInterrupt: pass
    stop.set(); time.sleep(0.3)
    out(t='status', msg='字幕已停止')

if __name__ == '__main__':
    main()
