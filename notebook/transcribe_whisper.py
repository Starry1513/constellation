# 群星笔记本：整段识别（faster-whisper）——语速快、口语、背景音乐多的视频比 SenseVoice 准得多，还带每个词的时间
# 用法：
#   python transcribe_whisper.py <媒体文件> <输出 json> [--model large-v3-turbo] [--device auto|cuda|cpu] [--compute auto|float16|int8_float16|int8|float32] [--lang en|auto]
#   python transcribe_whisper.py --probe        → 打印 JSON：显卡、CUDA、已下载的模型
# 进度：stdout 一行一个 "P <已识别到秒> <总秒>"
# 退出码 3 = 缺 faster_whisper / av（中台会 pip 装后重试）
import sys, json, time, os, glob, subprocess, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, 'whisper_models')

# pip 装的 NVIDIA 运行库（nvidia-cublas-cu12 / nvidia-cudnn-cu12）在 site-packages/nvidia/*/bin，Windows 要手动加进 DLL 搜索路径
def add_cuda_dlls():
    found = []
    for sp in sys.path:
        for b in glob.glob(os.path.join(sp, 'nvidia', '*', 'bin')):
            try:
                os.add_dll_directory(b)
            except Exception:
                pass
            os.environ['PATH'] = b + os.pathsep + os.environ.get('PATH', '')
            found.append(os.path.basename(os.path.dirname(b)))
    return found

def gpu_names():
    try:
        out = subprocess.run(['powershell', '-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController).Name'],
                             capture_output=True, text=True, timeout=15, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout
        return [l.strip() for l in out.splitlines() if l.strip()]
    except Exception:
        return []

def probe():
    r = {'gpus': gpu_names(), 'cudaLibs': add_cuda_dlls(), 'cuda': 0, 'models': [], 'cpu': os.cpu_count()}
    try:
        import ctranslate2
        r['ct2'] = ctranslate2.__version__
        r['cuda'] = ctranslate2.get_cuda_device_count()
    except Exception as e:
        r['err'] = str(e)
    try:
        import faster_whisper
        r['fw'] = faster_whisper.__version__
    except Exception:
        pass
    for d in glob.glob(os.path.join(MODELS, 'models--*')):
        name = os.path.basename(d).split('--')[-1]
        if glob.glob(os.path.join(d, 'snapshots', '*', 'model.bin')):
            r['models'].append(name.replace('faster-whisper-', '').replace('faster-', ''))
    print(json.dumps(r, ensure_ascii=False))

if '--probe' in sys.argv:
    probe(); sys.exit(0)

def arg(name, default):
    if name in sys.argv:
        i = sys.argv.index(name)
        if i + 1 < len(sys.argv): return sys.argv[i + 1]
    return default

src, out = sys.argv[1], sys.argv[2]
# 兼容旧调用：第三个位置参数是模型名
name = arg('--model', sys.argv[3] if len(sys.argv) > 3 and not sys.argv[3].startswith('--') else 'large-v3-turbo')
device = arg('--device', 'auto')
compute = arg('--compute', 'auto')
lang = arg('--lang', 'en')

# 连不上 huggingface.co 就走国内镜像（必须在 import faster_whisper 之前设）
if not os.environ.get('HF_ENDPOINT'):
    try: urllib.request.urlopen('https://huggingface.co', timeout=4)
    except Exception: os.environ['HF_ENDPOINT'] = 'https://hf-mirror.com'
add_cuda_dlls()
try:
    import numpy as np, av
    from faster_whisper import WhisperModel
except ImportError:
    sys.exit(3)

def load16k(path):
    # 自己用 PyAV 解码成 16k 单声道（faster-whisper 自带的解码和新版 av 不兼容：metadata_errors）
    c = av.open(path); rs = av.audio.resampler.AudioResampler(format='s16', layout='mono', rate=16000); buf = []
    for fr in c.decode(audio=0):
        for o in (rs.resample(fr) or []): buf.append(o.to_ndarray().reshape(-1))
    for o in (rs.resample(None) or []): buf.append(o.to_ndarray().reshape(-1))
    c.close()
    return (np.concatenate(buf).astype(np.float32) / 32768.0) if buf else np.zeros(0, np.float32)

t0 = time.time()
audio = load16k(src)
total = len(audio) / 16000.0
print('P 0 %.1f' % total, flush=True)

tries = []
if device in ('auto', 'cuda'): tries.append(('cuda', compute if compute != 'auto' else 'float16'))
if device in ('auto', 'cpu'): tries.append(('cpu', compute if compute not in ('auto', 'float16', 'int8_float16') else 'int8'))
res = None; used = ''
for d, ct in tries:
    try:
        model = WhisperModel(name, device=d, compute_type=ct, download_root=MODELS)
        segs, info = model.transcribe(audio, language=None if lang == 'auto' else lang, vad_filter=True,
                                      word_timestamps=True, beam_size=5, condition_on_previous_text=False)
        res = []
        for s in segs:   # 生成器：边识别边出进度
            print('P %.1f %.1f' % (s.end, total), flush=True)
            text = s.text.strip()
            if not text: continue
            res.append({'t': round(s.start, 1), 'end': round(s.end, 1), 'text': text,
                        'words': [{'w': w.word.strip(), 's': round(w.start, 2), 'e': round(w.end, 2)} for w in (s.words or [])]})
        used = '%s@%s/%s' % (name, 'GPU' if d == 'cuda' else 'CPU', ct)
        break
    except Exception as e:
        sys.stderr.write('%s 失败：%s\n' % (d, e)); res = None
if res is None:
    sys.exit(2)
with open(out, 'w', encoding='utf-8') as f:
    json.dump({'segments': res, 'duration': total, 'secs': round(time.time() - t0, 1), 'engine': 'whisper ' + used,
               'lang': getattr(info, 'language', lang)}, f, ensure_ascii=False)
