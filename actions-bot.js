/**
 * GitHub Actions 版 TG 音乐机器人
 * 每次运行：拉取待处理消息 → 处理 → 更新 offset 存回仓库 → 退出
 */
const fs = require('fs')
const https = require('https')
const path = require('path')

const TOKEN = process.env.BOT_TOKEN
const API = `https://api.telegram.org/bot${TOKEN}`
const STATE_FILE = path.join(__dirname, '.bot-offset')
const QUALITY = '128k'

// ---------- 简单 HTTP 请求（不依赖第三方库，Actions 直接跑） ----------
function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const mod = u.protocol === 'https:' ? https : require('http')
    const method = options.method || 'GET'
    const headers = options.headers || {}
    let body = options.body
    if (options.json) {
      body = JSON.stringify(options.json)
      headers['Content-Type'] = 'application/json'
    }
    const req = mod.request(url, { method, headers, timeout: options.timeout || 15000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try { resolve(JSON.parse(text)) } catch (e) { resolve(text) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

const tg = (method, payload) =>
  request(`${API}/${method}`, { method: 'POST', json: payload, timeout: 20000 })

// ---------- 搜索 ----------
async function search(keyword) {
  const url =
    'https://music.163.com/api/search/get/web?s=' +
    encodeURIComponent(keyword) +
    '&type=1&offset=0&limit=8'
  const j = await request(url, {
    headers: { Referer: 'https://music.163.com', Cookie: 'appver=2.0.2' },
  })
  return (j.result?.songs || []).map((s) => ({
    name: s.name,
    singer: (s.artists || []).map((a) => a.name).join('/'),
    id: s.id,
  }))
}

// ---------- 解析播放链接 ----------
async function resolve(song) {
  const q = encodeURIComponent(song.name + ' ' + song.singer)
  const apis = [
    { url: `https://oiapi.net/api/MiGu_Music?msg=${q}&br=PQ&n=1`, src: '咪咕音乐' },
    { url: `https://oiapi.net/api/Music_163?msg=${q}&quality=128`, src: '网易云' },
    { url: `https://a.aa.cab/qq.music?msg=${q}&n=1&type=128`, src: 'QQ音乐' },
  ]
  for (const a of apis) {
    try {
      const j = await request(a.url)
      const u = j?.data?.url || j?.url || j?.data?.musicUrl
      if (u && /^https?:\/\//i.test(u)) return { url: u, source: a.src }
    } catch (e) {}
  }
  return null
}

// ---------- 会话：用仓库文件保存每个用户的搜索结果 ----------
const SESSION_FILE = path.join(__dirname, '.bot-sessions')
function loadSessions() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')) } catch (e) { return {} }
}
function saveSessions(s) { fs.writeFileSync(SESSION_FILE, JSON.stringify(s)) }

// ---------- 处理消息 ----------
async function handleMessage(msg) {
  const chatId = msg.chat.id
  const text = (msg.text || '').trim()
  if (!text) return
  if (text === '/start' || text === '/help') {
    return tg('sendMessage', {
      chat_id: chatId,
      text:
        '🎵 *音乐机器人已就绪*\n\n' +
        '发送 *歌名* 或 *歌手+歌名* 搜索，点结果获取播放链接。\n\n' +
        '音源：咪咕 / 网易云 / QQ音乐（五源合一通道）',
      parse_mode: 'Markdown',
    })
  }
  if (text.startsWith('/')) return

  const wait = await tg('sendMessage', { chat_id: chatId, text: '🔍 搜索中…' })
  try {
    const songs = await search(text)
    if (!songs.length) {
      return tg('editMessageText', {
        chat_id: chatId, message_id: wait.result?.message_id, text: '❌ 没找到相关歌曲，换个关键词',
      })
    }
    const sessions = loadSessions()
    sessions[String(chatId)] = songs
    saveSessions(sessions)
    const list = songs.map((s, i) => `${i + 1}. *${s.name}* — ${s.singer}`).join('\n')
    const row = songs.slice(0, 8).map((_, i) => ({ text: String(i + 1), callback_data: `song:${i}` }))
    return tg('editMessageText', {
      chat_id: chatId,
      message_id: wait.result?.message_id,
      text: `🎶 搜索「${text}」：\n\n${list}\n\n👇 点数字选歌`,
      parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [row] },
    })
  } catch (e) {
    return tg('sendMessage', { chat_id: chatId, text: '❌ 搜索出错，稍后重试' })
  }
}

async function handleCallback(cb) {
  const data = cb.data || ''
  await tg('answerCallbackQuery', { callback_query_id: cb.id, text: '⏳ 解析中…' })
  if (!data.startsWith('song:')) return
  const chatId = cb.message.chat.id
  const idx = parseInt(data.split(':')[1], 10)
  const sessions = loadSessions()
  const songs = sessions[String(chatId)] || []
  const song = songs[idx]
  if (!song) return tg('sendMessage', { chat_id: chatId, text: '❌ 结果已过期，请重新搜索' })
  try {
    const r = await resolve(song)
    if (!r) return tg('sendMessage', { chat_id: chatId, text: '❌ 暂时无法获取链接，换一首试试' })
    return tg('sendMessage', {
      chat_id: chatId,
      text: `🎵 *${song.name}* — ${song.singer}\n来源：${r.source}\n\n[▶️ 点击播放 / 下载](${r.url})`,
      parse_mode: 'Markdown',
    })
  } catch (e) {
    return tg('sendMessage', { chat_id: chatId, text: '❌ 解析失败，稍后重试' })
  }
}

// ---------- 主流程 ----------
;(async () => {
  let offset = 0
  try { offset = parseInt(fs.readFileSync(STATE_FILE, 'utf8').trim(), 10) || 0 } catch (e) {}

  const updates = await tg('getUpdates', {
    offset,
    timeout: 0,
    allowed_updates: ['message', 'callback_query'],
  })
  const list = updates.result || []
  console.log(`拉取到 ${list.length} 条更新，offset=${offset}`)

  for (const u of list) {
    try {
      if (u.message) await handleMessage(u.message)
      else if (u.callback_query) await handleCallback(u.callback_query)
    } catch (e) {
      console.error('处理更新失败:', e.message)
    }
    offset = Math.max(offset, u.update_id + 1)
  }

  if (list.length) fs.writeFileSync(STATE_FILE, String(offset))
  console.log(`处理完成，新 offset=${offset}`)
})().catch((e) => {
  console.error('运行失败:', e.message)
  process.exit(1)
})
