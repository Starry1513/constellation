const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const {
  COMPANY_ID,
  MAGIC_V2,
  PACKET_LEN,
  encodeV2,
  decodeV2,
  pickLanIp,
} = require('../lib/ble-crypto');
const ShineAdapter = require('../adapters/plugin/shine');

const TEST_SECRET = 'starry-test-shared-secret-2026';
const FIXED_NONCE = Buffer.from('0102030405060708', 'hex');

test('BLE v2 加密广播包严格为 24 字节，加解密正确且含防追踪随机 Nonce', () => {
  const pkt1 = encodeV2(TEST_SECRET, { ip: '192.168.1.25', port: 1716, id: 'a1b2' });
  const pkt2 = encodeV2(TEST_SECRET, { ip: '192.168.1.25', port: 1716, id: 'a1b2' });

  assert.equal(COMPANY_ID, 0xFFFF);
  assert.equal(pkt1.length, PACKET_LEN);
  assert.equal(pkt1.length, 24);
  assert.deepEqual(pkt1.subarray(0, 2), MAGIC_V2);
  // 两次广播相同 IP/端口，因动态 Nonce 不同，密文与校验码应完全不同（防 BLE 嗅探追踪）
  assert.notEqual(pkt1.toString('hex'), pkt2.toString('hex'));

  const dec1 = decodeV2(TEST_SECRET, pkt1);
  const dec2 = decodeV2(TEST_SECRET, pkt2);
  assert.deepEqual(dec1, { version: 2, ip: '192.168.1.25', port: 1716, id: 'a1b2' });
  assert.deepEqual(dec2, { version: 2, ip: '192.168.1.25', port: 1716, id: 'a1b2' });
});

test('BLE v2 错误密钥或篡改任意字节均拒绝解密', () => {
  const pkt = encodeV2(TEST_SECRET, { ip: '10.20.30.40', port: 1717, id: 'cafe', nonce: FIXED_NONCE });
  assert.equal(decodeV2('wrong-secret', pkt), null);
  assert.equal(decodeV2('', pkt), null);
  assert.equal(decodeV2(TEST_SECRET, pkt.subarray(0, 23)), null);

  for (let i = 0; i < pkt.length; i++) {
    const tampered = Buffer.from(pkt);
    tampered[i] ^= 0x01;
    assert.equal(decodeV2(TEST_SECRET, tampered), null, `篡改第 ${i} 字节应被拒绝`);
  }
});

test('pickLanIp 优先选择私有局域网 IPv4，跳过 Tailscale 与回环地址', () => {
  assert.equal(pickLanIp(['127.0.0.1', '100.88.12.34', '169.254.1.2', '192.168.50.10']), '192.168.50.10');
  assert.equal(pickLanIp(['100.64.0.1', '10.12.0.5']), '10.12.0.5');
  assert.equal(pickLanIp(['100.64.0.1', '172.20.10.3']), '172.20.10.3');
});

test('Node.js 与 Windows Python (starry_shine.py) 字节级互通', () => {
  const root = path.resolve(__dirname, '..');
  const venvPy = path.join(root, 'shine', '.venv', process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python');
  const py = fs.existsSync(venvPy) ? venvPy : (process.platform === 'win32' ? 'python' : 'python3');

  const nodeFixed = encodeV2(TEST_SECRET, { ip: '192.168.31.88', port: 1716, id: 'beef', nonce: FIXED_NONCE });
  const pyScript = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(root, 'shine'))})`,
    'import starry_shine as s',
    `secret = ${JSON.stringify(TEST_SECRET)}`,
    `nonce = bytes.fromhex(${JSON.stringify(FIXED_NONCE.toString('hex'))})`,
    `node_hex = ${JSON.stringify(nodeFixed.toString('hex'))}`,
    'py_fixed = s.encode_v2(secret, "192.168.31.88", 1716, bytes.fromhex("beef"), nonce=nonce)',
    'dec_from_node = s.decode_v2(secret, bytes.fromhex(node_hex))',
    'py_rand = s.encode_v2(secret, "172.16.8.9", 1720, bytes.fromhex("1234"))',
    'print(json.dumps({"pyFixed": py_fixed.hex(), "decFromNode": dec_from_node, "pyRand": py_rand.hex()}))',
  ].join('\n');

  const out = execFileSync(py, ['-c', pyScript], { encoding: 'utf8', timeout: 15000 }).trim();
  const res = JSON.parse(out);

  assert.equal(res.pyFixed, nodeFixed.toString('hex'), '固定 Nonce 下 Node 与 Python 输出应字节完全一致');
  assert.deepEqual(res.decFromNode, { version: 2, ip: '192.168.31.88', port: 1716, id: 'beef' });
  assert.deepEqual(decodeV2(TEST_SECRET, Buffer.from(res.pyRand, 'hex')), {
    version: 2,
    ip: '172.16.8.9',
    port: 1720,
    id: '1234',
  });
});

test('shine.js reportBle 上报后触发 starlink 直连并按 15 秒节流', () => {
  const dialed = [];
  const shine = new ShineAdapter();
  shine.dir = path.join(__dirname, '..', 'shine');
  shine.hub = {
    adapter(name) {
      if (name === 'starlink') {
        return {
          onBleDiscovered(ip, port, id, rssi) {
            dialed.push({ ip, port, id, rssi });
            return true;
          },
        };
      }
      return null;
    },
  };

  const r1 = shine.actions().reportBle({ ip: '192.168.1.99', port: 1716, id: 'a1b2', rssi: -60 });
  assert.equal(r1.ok, true);
  assert.equal(r1.throttled, false);
  assert.equal(dialed.length, 1);
  assert.deepEqual(dialed[0], { ip: '192.168.1.99', port: 1716, id: 'a1b2', rssi: -60 });

  // 15 秒内重复上报同一 ip:port 应被节流，不重复拨号
  const r2 = shine.actions().reportBle({ ip: '192.168.1.99', port: 1716, id: 'a1b2', rssi: -58 });
  assert.equal(r2.ok, true);
  assert.equal(r2.throttled, true);
  assert.equal(dialed.length, 1);
});
