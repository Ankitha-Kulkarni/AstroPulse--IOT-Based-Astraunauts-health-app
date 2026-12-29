'use strict';
/* Sends Wi-Fi, server and IP settings to the ESP32 over USB. Uses $, api and loadDevices from app.js. */
(() => {
const log = (msg) => { $('hwStatus').textContent += msg + '\n'; };
let lastSuit = '';

$('hwHost').value = location.host;

async function fillSuits() {
  const { devices } = await api('GET', '/devices');
  $('hwSuit').replaceChildren(new Option('Create a new suit', ''),
    ...devices.filter((d) => !d.demo).map((d) => new Option(d.name + ' (replaces its key)', d.id)));
  $('hwSuit').value = devices.some((d) => String(d.id) === lastSuit) ? lastSuit : '';
}

// Reads the board's lines. Only lines starting with "@" are meant for this page.
function listen(port) {
  const reader = port.readable.getReader();
  const lines = [];
  const decoder = new TextDecoder();
  let buf = '';
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        const parts = (buf + decoder.decode(value, { stream: true })).split('\n');
        buf = parts.pop();
        lines.push(...parts.map((l) => l.trim()).filter((l) => l.startsWith('@')));
      }
    } catch { /* unplugged or cancelled */ } finally { reader.releaseLock(); }
  })();
  return { lines, stop: async () => { await reader.cancel().catch(() => {}); await done; } };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(rx, pattern, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const i = rx.lines.findIndex((l) => pattern.test(l));
    if (i >= 0) return rx.lines.splice(0, i + 1).pop();
    await sleep(100);
  }
  return null;
}

async function send(port, text) {
  const writer = port.writable.getWriter();
  await writer.write(new TextEncoder().encode(text));
  writer.releaseLock();
}

function readSettings() {
  const ssid = $('hwSsid').value, pass = $('hwPass').value;
  if (/[\t\r\n]/.test(ssid + pass)) throw new Error('Wi-Fi details cannot contain tabs or line breaks.');
  const host = $('hwHost').value.trim().replace(/^https:\/\//i, '').replace(/\/+$/, '');
  if (!/^(http:\/\/)?[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) throw new Error('Enter a server address like mysite.onrender.com or http://192.168.1.10:3000');
  if (/^(http:\/\/)?(localhost|127\.)/i.test(host)) throw new Error('The board cannot reach "localhost". Use your computer\'s IP address, like http://192.168.1.10:3000');

  const isIp = (v) => /^(\d{1,3}\.){3}\d{1,3}$/.test(v) && v.split('.').every((n) => Number(n) <= 255);
  let [ip, gw, mask, dns] = ['hwIp', 'hwGw', 'hwMask', 'hwDns'].map((id) => $(id).value.trim());
  if (ip || gw || mask || dns) {
    mask ||= '255.255.255.0';
    dns ||= gw;
    if (![ip, gw, mask, dns].every(isIp)) throw new Error('For a fixed IP, enter a valid ESP32 IP address and gateway.');
  }
  return { ssid, pass, host, ip, gw, mask, dns };
}

async function ping(port, rx) {
  for (let i = 0; i < 6; i++) {
    await send(port, 'PING\n');
    if (await waitFor(rx, /^@ASTROPULSE/, 2000)) return true;
  }
  return false;
}

async function openBoard(port) {
  await port.open({ baudRate: 115200 });
  await port.setSignals({ dataTerminalReady: false, requestToSend: false });
  return listen(port);
}

// Installs the firmware that GitHub built (public/firmware). The port must be closed.
async function flash(port) {
  const res = await fetch('/firmware/astropulse.bin', { cache: 'no-store' });
  if (!res.ok) throw new Error('The firmware has not been built yet. Check the Actions tab of your GitHub repository.');
  const bytes = new Uint8Array(await res.arrayBuffer());
  let data = '';
  for (let i = 0; i < bytes.length; i += 0x8000) data += String.fromCharCode(...bytes.subarray(i, i + 0x8000));

  const { ESPLoader, Transport } = await import('/firmware/esptool.js');
  const transport = new Transport(port, false);
  const loader = new ESPLoader({ transport, baudrate: 460800, romBaudrate: 115200,
    terminal: { clean() {}, writeLine() {}, write() {} } });
  try {
    log('Installing firmware. Keep the cable plugged in. If this stalls, hold the BOOT button.');
    await loader.main();
    if (loader.chip.CHIP_NAME !== 'ESP32') throw new Error('This firmware is for a standard ESP32, but the board is a ' + loader.chip.CHIP_NAME + '.');
    let next = 25;
    await loader.writeFlash({
      fileArray: [{ data, address: 0 }], flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep',
      eraseAll: false, compress: true,
      reportProgress: (_, done, total) => { if (done / total * 100 >= next) { log(next + '%'); next += 25; } },
    });
    await loader.after();
    log('Firmware installed.');
  } finally {
    await transport.disconnect();
  }
}

async function connect() {
  if (!('serial' in navigator)) throw new Error('This browser cannot talk to USB devices. Use desktop Chrome or Edge.');
  const c = readSettings();

  const port = await navigator.serial.requestPort();   // must come straight after the click
  let rx;
  try {
    let install = $('hwFlash').checked;
    if (!install) {
      rx = await openBoard(port);
      log('Looking for the board…');
      if (!(await ping(port, rx))) {
        if (!confirm('No AstroPulse firmware replied. Install it now? This replaces the program on the board.')) {
          throw new Error('Nothing was changed. Close the Serial Monitor if it is open, then try again.');
        }
        install = true;
        await rx.stop(); rx = null;
        await port.close();
      }
    }
    if (install) {
      await flash(port);
      rx = await openBoard(port);
      if (!(await ping(port, rx))) throw new Error('The board did not reply after installing. Press its EN button and try again.');
      $('hwFlash').checked = false;
    }

    // The key is created only after the board has answered.
    const id = $('hwSuit').value;
    const { apiKey, device } = id
      ? await api('POST', '/devices/' + id + '/rotate-key')
      : await api('POST', '/devices', { name: 'ESP32 suit', demo: false });
    lastSuit = String(device.id);   // a retry reuses this suit

    log('Sending settings…');
    await send(port, ['CFG', c.ssid, c.pass, c.host, apiKey, c.ip, c.gw, c.mask, c.dns].join('\t') + '\n');
    if (!(await waitFor(rx, /^@SAVED/, 5000))) throw new Error('The board did not save the settings. Try again.');

    log('Saved. Board is restarting and joining Wi-Fi…');
    const wifi = await waitFor(rx, /^@WIFI_(OK|FAIL)/, 30000);
    if (!wifi?.startsWith('@WIFI_OK')) throw new Error('Could not join Wi-Fi. Check the name, password and IP settings.');
    log('Wi-Fi connected. Board IP: ' + wifi.split(' ')[1]);

    log('Now rest your finger on the sensor…');
    const up = await waitFor(rx, /^@UPLOAD/, 90000);
    if (!up) log('No reading yet. Settings are saved; watch the dashboard after placing your finger.');
    else if (up.endsWith(' 201')) log('Done. Readings are arriving on the dashboard.');
    else throw new Error('The server did not accept the reading (code ' + up.split(' ')[1] + ').');
  } finally {
    await rx?.stop();
    await port.close().catch(() => {});
    $('hwPass').value = '';
  }
}

$('hwCard').addEventListener('toggle', () => {
  if ($('hwCard').open) fillSuits().catch((err) => log(err.message));
});

$('hwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('hwGo').disabled = true;
  $('hwStatus').textContent = '';
  try { await connect(); } catch (err) { log(err.message); }
  try {
    await loadDevices();
    if (lastSuit) showEmptyOrSelect(Number(lastSuit));
    await fillSuits();
  } catch { /* logged out meanwhile */ }
  $('hwGo').disabled = false;
});
})();
