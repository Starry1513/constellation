# 群星 · 单词复习：读欧路词典本地生词本（只读，不改欧路的文件）
# 欧路的 study.db 是 SQLite，只是文件头前 16 字节被改掉了；WAL 里有最新改动，这里手动回放 WAL 再打开。
# 用法：python eudic_sync.py [欧路数据目录] > words.json
import json, os, re, sqlite3, struct, sys, tempfile

def open_study(src_dir):
    db = open(os.path.join(src_dir, 'study.db'), 'rb').read()
    walp = os.path.join(src_dir, 'study.db-wal')
    wal = open(walp, 'rb').read() if os.path.exists(walp) else b''
    psize = struct.unpack('>H', db[16:18])[0] or 65536
    pages, dbsize = {}, None
    if len(wal) >= 32:
        _, _, psz, _, s1, s2 = struct.unpack('>IIIIII', wal[:24])
        off, pend = 32, {}
        while off + 24 + psz <= len(wal):
            pg, commit, f1, f2 = struct.unpack('>IIII', wal[off:off + 16])
            if (f1, f2) != (s1, s2): break
            pend[pg] = wal[off + 24: off + 24 + psz]
            if commit: pages.update(pend); pend = {}; dbsize = commit
            off += 24 + psz
        psize = psz
    b = bytearray(db)
    if dbsize:
        need = dbsize * psize
        b = b[:need] if len(b) >= need else b + bytes(need - len(b))
    for pg, data in pages.items(): b[(pg - 1) * psize: pg * psize] = data
    b[:16] = b'SQLite format 3\x00'
    b[18] = 1; b[19] = 1
    fd, tmp = tempfile.mkstemp(suffix='.db'); os.write(fd, b); os.close(fd)
    return sqlite3.connect(tmp), tmp

def strip_tags(s): return re.sub(r'<[^>]+>', '', s or '').strip()

def main():
    src = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.environ.get('APPDATA', ''), 'Francochinois', 'eudic')
    c, tmp = open_study(src)
    try:
        words = {}
        for w, ts, rating, meta in c.execute("select word,time_stamp,rating,meta from cus_studyrate where deleted=0"):
            ctx = None
            try:
                m = json.loads(meta) if meta else {}
                ctx = strip_tags((m.get('context') or {}).get('line'))
            except Exception: pass
            words[w.lower()] = {'word': w, 'added': ts, 'star': rating, 'context': ctx or None}
        # 每日英语听力等存下来的"单词卡"：带原句和翻译
        for w, sent, tr, ts, cat in c.execute("select word,sentence,translation,time_stamp,category from cus_wordcard where deleted=0"):
            k = w.lower(); e = words.get(k) or {'word': w, 'added': ts, 'star': 1, 'context': None}
            e.setdefault('cards', []).append({'sentence': (sent or '').strip(), 'zh': (tr or '').strip(), 'from': cat})
            words[k] = e
        out = sorted(words.values(), key=lambda e: -(e['added'] or 0))
        json.dump({'ok': True, 'count': len(out), 'words': out}, sys.stdout, ensure_ascii=False)
    finally:
        c.close(); os.remove(tmp)

if __name__ == '__main__':
    try: sys.stdout.reconfigure(encoding='utf-8')
    except Exception: pass
    main()
