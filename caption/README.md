# 群星 · 实时字幕

听电脑里的声音，实时在屏幕下方出字幕。可以听全部声音，也可以只听某一个软件（浏览器、播放器、会议软件……）。

- 识别：语言选「英语」用 Parakeet TDT 0.6B（英文更准，自带标点大小写）；其他用 SenseVoice（中/英/日/韩/粤）。都是 sherpa-onnx int8，CPU 本地跑
- 断句：silero VAD（停顿 0.3 秒）；只反复识别还没定下来的那一小段，连续两次一致的词定稿成白字，之后永远不改；灰字是预览
- 旧版备份：caption.py.bak_v1
- 只听某个软件：Windows 10 2004+ 的进程音频捕获（proc-tap），连同子进程一起听（Chrome/Edge 的声音在子进程里）
- 全局：WASAPI loopback（PyAudioWPatch）
- 字幕窗：置顶、透明、鼠标穿透，6 秒没新字自动淡出

管理：群星面板 → 控制台 → 实时字幕（安装 / 选软件 / 语言 / 字号 / 开始停止）。
设置存在 `data/caption.json`，群星重启后会自动接着开。

手动运行：`.venv\Scripts\python caption.py --source app --app chrome.exe`（`--list` 看有哪些软件在出声）
