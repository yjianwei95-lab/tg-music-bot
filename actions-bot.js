/**
 * GitHub Actions 版 TG 音乐机器人
 * 每次运行：清 webhook 冲突 → getUpdates → 处理消息 → 存状态
 * 每步诊断写入仓库 diag.json，便于远程排查
 */
const https = require('https')
const http = require('http')

const TOKEN = process.env.BOT_TOKEN
const GH_TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
const PAT = process.env.PAT || GH_TOKEN // 自触发需要 workflow 权限，优先用 PAT
const REPO = process.env.GITHUB_REPOSITORY
const API = `https://api.telegram.org/bot${TOKEN}`
const GH_API = 'https://api.github.com'
const STATE_PATH = 'state.json'
const DIAG_PATH = 'diag.json'

const diag = { time: new Date().toISOString(), steps: [] }
function log(...a) {
  const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
  console.log(line)
  diag.steps.push(line)
}

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http
    const method = options.method || 'GET'
    const headers = options.headers || {}
    let body = options.body
    if (options.json !== undefined) {
      body = JSON.stringify(options.json)
      headers['Content-Type'] = 'application/json'
    }
    const req = mod.request(url, { method, headers, timeout: options.timeout || 20000 }, (res) => {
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

const tg = async (method, payload) => {
  const r = await request(`${API}/${method}`, { method: 'POST', json: payload || {}, timeout: 25000 })
  if (method === 'sendMessage' || method === 'editMessageText') {
    log(`${method} -> ok=${r && r.ok}${r && r.description ? ' desc=' + r.description : ''} chat=${payload && payload.chat_id || ''}`)
  }
  return r
}

const ghHeaders = () => ({
  Authorization: `token ${GH_TOKEN}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'tg-music-bot',
})

async function ghGet(path) {
  try {
    const r = await request(`${GH_API}/repos/${REPO}/contents/${path}`, { headers: ghHeaders() })
    if (r && r.content) return { data: JSON.parse(Buffer.from(r.content, 'base64').toString('utf8')), sha: r.sha }
  } catch (e) { log('ghGet 失败', path, e.message) }
  return { data: null, sha: null }
}

async function ghPut(path, data, sha) {
  const payload = {
    message: `update ${path}`,
    content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'),
    branch: 'main',
  }
  if (sha) payload.sha = sha
  const r = await request(`${GH_API}/repos/${REPO}/contents/${path}`, {
    method: 'PUT', headers: ghHeaders(), json: payload, timeout: 25000,
  })
  return r && r.content ? r : null
}

async function loadState() {
  const r = await ghGet(STATE_PATH)
  return { data: r.data || { offset: 0, sessions: {} }, sha: r.sha }
}
async function saveState(data, sha) { return ghPut(STATE_PATH, data, sha) }
async function saveDiag() {
  const r = await ghGet(DIAG_PATH)
  await ghPut(DIAG_PATH, diag, r.sha)
}

// GitHub Actions 在海外，直连网易云会返回空；改走已部署在国内云端的网页版搜索接口
const SEARCH_API = 'https://a6f1e0516773f4d59.app.workbuddy.host/api/search'
async function search(keyword) {
  // 主：国内云端网页版接口（已验证稳定）
  try {
    const j = await request(SEARCH_API + '?kw=' + encodeURIComponent(keyword) + '&sharecode=FXDKTTSSVH', { timeout: 25000 })
    const songs = j.songs || []
    log('search(云端) 命中', songs.length)
    if (songs.length) return songs
  } catch (e) { log('search(云端)失败', e.message) }
  // 兜底：海外直连网易云（有时可用）
  try {
    const url = 'https://music.163.com/api/search/get/web?s=' + encodeURIComponent(keyword) + '&type=1&offset=0&limit=8'
    const j = await request(url, { headers: { Referer: 'https://music.163.com', Cookie: 'appver=2.0.2' } })
    const songs = (j.result?.songs || []).map((s) => ({
      name: s.name, singer: (s.artists || []).map((a) => a.name).join('/'), id: s.id,
    }))
    log('search(网易云直连) 命中', songs.length)
    return songs
  } catch (e) { log('search(网易云)失败', e.message) }
  return []
}

// 解析：优先走国内云端网页版接口（海外直连这些音乐API常失败）
const RESOLVE_API = 'https://a6f1e0516773f4d59.app.workbuddy.host/api/url'
async function resolve(song) {
  try {
    const r = await request(RESOLVE_API + '?name=' + encodeURIComponent(song.name) + '&singer=' + encodeURIComponent(song.singer) + '&sharecode=FXDKTTSSVH', { timeout: 25000 })
    log('resolve(云端)', r && r.url ? '成功' : '无链接')
    if (r && r.url && /^https?:\/\//i.test(r.url)) return { url: r.url, source: r.source || '五源合一' }
  } catch (e) { log('resolve(云端)失败', e.message) }
  // 兜底：海外直连
  const q = encodeURIComponent(song.name + ' ' + song.singer)
  const apis = [
    { url: `https://oiapi.net/api/MiGu_Music?msg=${q}&br=PQ&n=1`, src: '咪咕音乐' },
    { url: `https://oiapi.net/api/Music_163?msg=${q}&quality=128`, src: '网易云' },
  ]
  for (const a of apis) {
    try {
      const j = await request(a.url, { timeout: 20000 })
      const u = j?.data?.url || j?.url || j?.data?.musicUrl
      if (u && /^https?:\/\//i.test(u)) return { url: u, source: a.src }
    } catch (e) {}
  }
  return null
}

async function doSearch(chatId, text, state) {
  const wait = await tg('sendMessage', { chat_id: chatId, text: '🔍 搜索中…' })
  const songs = await search(text)
  if (!songs.length) {
    await tg('editMessageText', { chat_id: chatId, message_id: wait.result?.message_id, text: '❌ 没找到相关歌曲，换个关键词' })
    return
  }
  state.data.sessions[String(chatId)] = songs
  const list = songs.map((s, i) => `${i + 1}. *${s.name}* — ${s.singer}`).join('\n')
  const row = songs.slice(0, 8).map((_, i) => ({ text: String(i + 1), callback_data: `song:${i}` }))
  await tg('editMessageText', {
    chat_id: chatId,
    message_id: wait.result?.message_id,
    text: `🎶 搜索「${text}」：\n\n${list}\n\n👇 点数字选歌`,
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: [row] },
  })
}

async function handleMessage(msg, state) {
  const chatId = msg.chat.id
  let text = (msg.text || '').trim()
  if (!text) return
  if (text === '/start' || text === '/help') {
    return tg('sendMessage', {
      chat_id: chatId,
      text: '🎵 *音乐机器人已就绪*\n\n直接发送 *歌名* 或 *歌手+歌名* 搜索，点结果获取播放链接。\n\n/support /search 关键词 也可以。\n音源：咪咕 / 网易云 / QQ音乐（五源合一通道）',
      parse_mode: 'Markdown',
    })
  }
  // 兼容 /search 关键词
  if (text.startsWith('/search')) {
    text = text.replace(/^\/search(@\w+)?\s*/, '').trim()
    if (!text) return tg('sendMessage', { chat_id: chatId, text: '用法：/search 歌名或歌手' })
  }
  if (text.startsWith('/')) return
  await doSearch(chatId, text, state)
}

async function handleCallback(cb, state) {
  const data = cb.data || ''
  await tg('answerCallbackQuery', { callback_query_id: cb.id, text: '⏳ 解析中…' })
  if (!data.startsWith('song:')) return
  const chatId = cb.message.chat.id
  const idx = parseInt(data.split(':')[1], 10)
  const songs = state.data.sessions[String(chatId)] || []
  const song = songs[idx]
  if (!song) return tg('sendMessage', { chat_id: chatId, text: '❌ 结果已过期，请重新搜索' })
  const r = await resolve(song)
  if (!r) return tg('sendMessage', { chat_id: chatId, text: '❌ 暂时无法获取链接，换一首试试' })
  return tg('sendMessage', {
    chat_id: chatId,
    text: `🎵 *${song.name}* — ${song.singer}\n来源：${r.source}\n\n[▶️ 点击播放 / 下载](${r.url})`,
    parse_mode: 'Markdown',
  })
}

;(async () => {
  const state = await loadState()
  log('offset 初始 =', state.data.offset)

  // 1) webhook 状态 + 清除冲突
  const wh = await tg('getWebhookInfo')
  log('webhookInfo =', JSON.stringify(wh.result || wh))
  const del = await tg('deleteWebhook', { drop_pending_updates: false })
  log('deleteWebhook =', JSON.stringify(del))

  // 2) getMe 确认 token
  const me = await tg('getMe')
  log('getMe =', JSON.stringify(me.result || me))

  // 3) 拉取消息
  const updates = await tg('getUpdates', {
    offset: state.data.offset || 0,
    timeout: 0,
    allowed_updates: ['message', 'callback_query'],
  })
  log('getUpdates ok =', updates.ok, '| desc =', updates.description || '', '| 条数 =', (updates.result || []).length)
  const list = updates.result || []

  for (const u of list) {
    try {
      if (u.message) {
        log(`收到消息 chat=${u.message.chat.id} text=${JSON.stringify(u.message.text || '')}`)
        await handleMessage(u.message, state)
      } else if (u.callback_query) {
        log(`收到回调 data=${u.callback_query.data}`)
        await handleCallback(u.callback_query, state)
      }
    } catch (e) { log('处理更新失败', e.message) }
    state.data.offset = Math.max(state.data.offset || 0, u.update_id + 1)
  }

  if (list.length) { await saveState(state.data, state.sha); log('已保存状态 offset =', state.data.offset) }
  diag.processed = list.length
  diag.finalOffset = state.data.offset
  diag.ok = true
  await saveDiag()
  log('本次运行完成')

  // 自触发下一轮：规避 GitHub 对 schedule 的延迟/暂停。带最小间隔控制，防止额度爆炸。
  try {
    const last = state.data.lastRun || 0
    const now = Date.now()
    if (now - last > 40000) {
      state.data.lastRun = now
      await saveState(state.data, state.sha)
      await request(`${GH_API}/repos/${REPO}/actions/workflows/bot.yml/dispatches`, {
        method: 'POST',
        headers: { Authorization: `token ${PAT}`, Accept: 'application/vnd.github+json', 'User-Agent': 'tg-music-bot' },
        json: { ref: 'main' },
        timeout: 20000,
      })
      log('已自触发下一轮')
    } else {
      log('距上次<40s，跳过自触发')
    }
  } catch (e) { log('自触发失败', e.message) }
})().catch(async (e) => {
  log('运行失败:', e.message)
  diag.ok = false
  try { await saveDiag() } catch (_) {}
  console.error(e)
  process.exit(1)
})
