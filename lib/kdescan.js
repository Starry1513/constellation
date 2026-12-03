// 用 KDE Connect 协议在局域网里"点名"：广播一个身份包到 UDP 1716，
// 局域网里开着 KDE Connect 的手机/平板会主动 TCP 连回来，先发一行明文身份（设备名、设备 ID）——
// 连回来的那个地址就是它的内网 IP。不用配置、不用知道 IP，也不依赖 Tailscale。
// 只读身份就断开，不配对、不传任何东西。
const dgram = require('dgram');
const net = require('net');
const crypto = require('crypto');
const os = require('os');

const PORT = 1716;
const MY_ID = 'starryhub' + crypto.createHash('md5').update(os.hostname()).digest('hex').slice(0, 23); // 32 位，KDE 要求的格式

function broadcasts(nets) {
  const toInt = ip => ip.split('.').reduce((n, x) => (n << 8) + (+x & 255), 0) >>> 0;
  const toIp = n => [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.');
  return [...new Set(['255.255.255.255', ...nets.map(n => toIp((toInt(n.address) | (~toInt(n.mask) >>> 0)) >>> 0))])];
}

// 返回 [{ ip, name, id, type }]
function scan(nets, { waitMs = 2500, tcpPort = 1760 } = {}) {
  return new Promise(resolve => {
    const found = new Map();
    const srv = net.createServer(sock => {
      let buf = '';
      sock.setTimeout(3000, () => sock.destroy());
      sock.on('data', c => {
        buf += c.toString('utf8');
        const i = buf.indexOf('\n');
        if (i < 0 && buf.length < 65536) return;
        try {
          const p = JSON.parse(buf.slice(0, i < 0 ? undefined : i));
          if (p.type === 'kdeconnect.identity' && p.body && p.body.deviceId !== MY_ID) {
            const ip = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
            found.set(p.body.deviceId, { ip, name: p.body.deviceName, id: p.body.deviceId, type: p.body.deviceType });
          }
        } catch (e) {}
        sock.destroy();
      });
      sock.on('error', () => {});
    });
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = () => { if (done) return; done = true; try { udp.close(); } catch (e) {} srv.close(); resolve([...found.values()]); };
    srv.on('error', finish);
    udp.on('error', () => {});
    srv.listen(tcpPort, '0.0.0.0', () => {
      udp.bind(0, () => {
        try { udp.setBroadcast(true); } catch (e) {}
        const pkt = Buffer.from(JSON.stringify({
          id: Date.now(), type: 'kdeconnect.identity',
          body: { deviceId: MY_ID, deviceName: 'Starry Hub', deviceType: 'desktop', protocolVersion: 8,
            incomingCapabilities: [], outgoingCapabilities: [], tcpPort }
        }) + '\n');
        for (const b of broadcasts(nets)) udp.send(pkt, PORT, b, () => {});
        setTimeout(finish, waitMs);
      });
    });
  });
}

module.exports = { scan, MY_ID };
