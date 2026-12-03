# 群星笔记本：把一个音频 / 视频文件整段识别成带时间的字幕（SenseVoice + silero VAD，和群星字幕同一套模型）
# 用法：python transcribe.py <媒体文件> <输出 json> <模型目录>
# 退出码 3 = 缺 av（中台会自动 pip install av 后重试）
import sys, json, time
try:
    import av
except ImportError:
    sys.exit(3)
import numpy as np
import sherpa_onnx

src, out, models = sys.argv[1], sys.argv[2], sys.argv[3]
SV = models + '/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17'
t0 = time.time()

# 解码成 16k 单声道 float
c = av.open(src)
st = next(s for s in c.streams if s.type == 'audio')
rs = av.AudioResampler(format='flt', layout='mono', rate=16000)
chunks = []
for frame in c.decode(st):
    for f in rs.resample(frame):
        chunks.append(f.to_ndarray().reshape(-1))
for f in rs.resample(None):
    chunks.append(f.to_ndarray().reshape(-1))
c.close()
x = np.concatenate(chunks).astype(np.float32) if chunks else np.zeros(0, np.float32)

rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
    model=SV + '/model.int8.onnx', tokens=SV + '/tokens.txt', num_threads=4, use_itn=True, language='auto')
cfg = sherpa_onnx.VadModelConfig()
cfg.silero_vad.model = models + '/silero_vad.onnx'
cfg.silero_vad.threshold = 0.45
cfg.silero_vad.min_silence_duration = 0.35
cfg.silero_vad.min_speech_duration = 0.2
cfg.silero_vad.max_speech_duration = 12
cfg.sample_rate = 16000
vad = sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=120)
W = cfg.silero_vad.window_size

segs = []
def drain():
    while not vad.empty():
        seg = vad.front
        s = rec.create_stream(); s.accept_waveform(16000, np.asarray(seg.samples, dtype=np.float32)); rec.decode_stream(s)
        text = s.result.text.strip()
        if text:
            segs.append({'t': round(seg.start / 16000, 1), 'text': text})
        vad.pop()

for i in range(0, len(x), W):
    vad.accept_waveform(x[i:i + W])
    drain()
vad.flush()
drain()

with open(out, 'w', encoding='utf-8') as f:
    json.dump({'segments': segs, 'duration': len(x) / 16000, 'secs': round(time.time() - t0, 1)}, f, ensure_ascii=False)
