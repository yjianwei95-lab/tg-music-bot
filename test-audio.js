// 测试：Telegram 能否把咪咕直链作为原生音频消息(sendAudio)抓取并在App内播放
const https = require('https')
const http = require('http')
const TOKEN = process.env.BOT_TOKEN
const API = `https://api.telegram.org/bot${TOKEN}`
const CHAT = 8456262466

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http
    const req = mod.request(url, { method: options.method || 'GET', headers: options.headers || {}, timeout: options.timeout || 30000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        const text = buf.toString('utf8')
        try { resolve({ json: JSON.parse(text), buf }) } catch (e) { resolve({ json: null, buf, text }) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (options.body) req.write(options.body)
    req.end()
  })
}
function postJson(method, payload) {
  const body = JSON.stringify(payload)
  return request(`${API}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    body,
  })
}
function writeDiag(obj) {
  const fs = require('fs')
  fs.writeFileSync('/tmp/audio-diag.json', JSON.stringify(obj, null, 2))
  console.log(JSON.stringify(obj, null, 2))
  // 写回仓库，便于本地读取
  const GH = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  const REPO = process.env.GITHUB_REPOSITORY
  if (GH && REPO) {
    const body = JSON.stringify({
      message: 'audio test result',
      content: Buffer.from(JSON.stringify(obj, null, 2)).toString('base64'),
      branch: 'main',
    })
    const req = https.request('https://api.github.com/repos/' + REPO + '/contents/audio-diag.json', {
      method: 'PUT',
      headers: { Authorization: 'token ' + GH, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'audio-test' },
    }, () => {})
    req.on('error', () => {})
    req.end(body)
  }
}

;(async () => {
  const out = { time: new Date().toISOString(), chat: CHAT }
  try {
    // 拿真实直链
    const r = await request('https://a6f1e0516773f4d59.app.workbuddy.host/api/url?name=' + encodeURIComponent('爱') + '&singer=' + encodeURIComponent('小虎队') + '&sharecode=FXDKTTSSVH')
    const d = r.json
    out.resolve = d && d.url ? { source: d.source, url: d.url.slice(0, 120) } : d
    if (!d || !d.url) { out.result = 'no url'; writeDiag(out); return }

    // 方案A：直接把URL交给Telegram抓取
    const a = await postJson('sendAudio', {
      chat_id: CHAT,
      audio: d.url,
      title: '爱',
      performer: '小虎队',
    })
    out.sendAudioByUrl = { ok: a.json && a.json.ok, desc: a.json && a.json.description, hasAudio: !!(a.json && a.json.result && a.json.result.audio) }
    writeDiag(out)
  } catch (e) {
    out.error = e.message
    writeDiag(out)
  }
})()
