'use strict'

const fs = require('node:fs')
const path = require('node:path')

const QR_APPID = '549000912'
const QR_DAID = '5'
const LOGIN_SUCC_URL = 'https://qzs.qq.com/qzone/v5/loginsucc.html?para=izone'
const QR_SHOW_URL = 'https://ssl.ptlogin2.qq.com/ptqrshow?appid=549000912&e=2&l=M&s=3&d=72&v=4&t={t}&daid=5&pt_3rd_aid=0'
const POLL_URL = 'https://ssl.ptlogin2.qq.com/ptqrlogin'
const CHECK_SIG_URL =
  'https://ptlogin2.qzone.qq.com/check_sig?pttype=1&uin={uin}&service=ptqrlogin&nodirect=0&ptsigx={ptsigx}' +
  '&s_url={s_url}&f_url=&ptlang=2052&ptredirect=100&aid=549000912&daid=5' +
  '&j_later=0&low_login_hour=0&regmaster=0&pt_login_type=3&pt_aid=0&pt_aaid=16&pt_light=0&pt_3rd_aid=0'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const STATUS_CODES = { '0': 'success', '65': 'expired', '66': 'waiting', '67': 'scanned' }

function hash33(value) {
  let e = 0
  for (let i = 0; i < value.length; i++) {
    e = (e + ((e << 5) + value.charCodeAt(i))) & 0x7fffffff
  }
  return e
}

function readSetCookies(headers) {
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie()
    if (list && list.length) return list
  }
  const raw = headers.get('set-cookie')
  if (!raw) return []
  // Expires 里有逗号，只在逗号后紧跟 name= 的位置切分
  return raw.split(/,(?=\s*[^;,=]+=)/).map((item) => item.trim()).filter(Boolean)
}

class CookieJar {
  constructor() {
    this.cookies = new Map()
  }

  absorb(headers) {
    for (const line of readSetCookies(headers)) {
      const pair = line.split(';', 1)[0]
      const index = pair.indexOf('=')
      if (index <= 0) continue
      const name = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      if (name) this.cookies.set(name, value)
    }
  }

  get(name) {
    return this.cookies.get(name) || ''
  }

  set(name, value) {
    this.cookies.set(name, value)
  }

  header() {
    return [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ')
  }

  snapshot() {
    return Object.fromEntries(this.cookies)
  }
}

function guessUin(redirectUrl, nick) {
  const url = String(redirectUrl || '')
  const match = /[?&](?:clientuin|uin)=(\d{5,12})/.exec(url)
  if (match) return match[1]
  const pathMatch = /user\.qzone\.qq\.com\/(\d{5,12})/.exec(url)
  if (pathMatch) return pathMatch[1]
  return /^\d{5,12}$/.test(String(nick || '')) ? String(nick) : ''
}

function uinFromJar(jar) {
  const raw = jar.get('p_uin') || jar.get('uin') || jar.get('ptui_loginuin') || jar.get('luin')
  return String(raw || '').replace(/^o/i, '').replace(/[^\d]/g, '')
}

function parseCallback(body) {
  const values = []
  const re = /'([^']*)'|"([^"]*)"/g
  let match
  while ((match = re.exec(String(body || '')))) {
    values.push(match[1] !== undefined ? match[1] : match[2])
  }
  if (values.length < 5) {
    throw new Error(`登录状态响应解析失败：${String(body || '').slice(0, 200)}`)
  }
  const code = values[0]
  const status = STATUS_CODES[code]
  if (!status) throw new Error(`未知登录状态码：${code}`)
  const ptsigx = /ptsigx=([^&\s'"]+)/.exec(body)
  return {
    code,
    status,
    message: values[4],
    redirectUrl: values[2],
    ptsigx: ptsigx ? ptsigx[1] : '',
    nick: values[5] || '',
  }
}

async function httpGet(jar, url, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const timeoutMs = options.timeoutMs || 10000
  const headers = {
    'User-Agent': UA,
    Referer: 'https://qzone.qq.com/',
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    ...options.headers,
  }
  const cookie = jar.header()
  if (cookie) headers.Cookie = cookie
  const response = await fetchImpl(url, {
    method: 'GET',
    redirect: 'manual',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  })
  jar.absorb(response.headers)
  return response
}

async function qrShow(jar, options = {}) {
  const response = await httpGet(jar, QR_SHOW_URL.replace('{t}', String(Date.now())), options)
  const image = Buffer.from(await response.arrayBuffer())
  const qrsig = jar.get('qrsig')
  if (!qrsig) throw new Error('获取二维码失败：响应未返回 qrsig')
  return {
    image,
    mime: response.headers.get('content-type') || 'image/png',
    qrsig,
    ptqrtoken: String(hash33(qrsig)),
  }
}

async function qrPoll(jar, ptqrtoken, options = {}) {
  const params = new URLSearchParams({
    u1: LOGIN_SUCC_URL,
    ptqrtoken: String(ptqrtoken),
    ptredirect: '0',
    h: '1',
    t: '1',
    g: '1',
    from_ui: '1',
    ptlang: '2052',
    action: `0-0-${Date.now()}`,
    js_ver: '20032614',
    js_type: '1',
    login_sig: '',
    pt_uistyle: '40',
    aid: QR_APPID,
    daid: QR_DAID,
  })
  const response = await httpGet(jar, `${POLL_URL}?${params.toString()}`, options)
  return parseCallback(await response.text())
}

async function followLocation(jar, response, baseUrl, options = {}, maxHops = 6) {
  let current = response
  let url = baseUrl
  for (let hop = 0; hop < maxHops; hop++) {
    const location = current.headers.get('location')
    if (!location) break
    const next = new URL(location, url).toString()
    current = await httpGet(jar, next, options)
    url = next
  }
  return url
}

async function qrFinish(jar, state, options = {}) {
  if (!state || state.status !== 'success') {
    throw new Error(`尚未登录成功（当前状态：${state ? state.status : '无'}）`)
  }
  if (!state.ptsigx) throw new Error('登录成功但响应中缺少 ptsigx，请重试')

  let uin = guessUin(state.redirectUrl, state.nick)
  if (!uin && state.redirectUrl) {
    const response = await httpGet(jar, state.redirectUrl, options)
    const finalUrl = await followLocation(jar, response, state.redirectUrl, options)
    uin = guessUin(finalUrl, '') || uinFromJar(jar)
  }
  if (!uin) {
    throw new Error(`登录未完成：无法确定 QQ 号，请重试（cookie 项：${[...jar.cookies.keys()].join(',')}）`)
  }

  const checkUrl = CHECK_SIG_URL.replace('{uin}', encodeURIComponent(uin))
    .replace('{ptsigx}', encodeURIComponent(state.ptsigx))
    .replace('{s_url}', encodeURIComponent(LOGIN_SUCC_URL))
  const response = await httpGet(jar, checkUrl, options)
  await followLocation(jar, response, checkUrl, options)

  let cookies = jar.snapshot()
  const hasTicket = (jarCookies) => Boolean(jarCookies.p_skey || jarCookies.skey || jarCookies.skey2)
  if (!hasTicket(cookies)) {
    for (const url of [`https://user.qzone.qq.com/${uin}`, 'https://qzone.qq.com/']) {
      const probe = await httpGet(jar, url, options)
      await followLocation(jar, probe, url, options)
      cookies = jar.snapshot()
      if (hasTicket(cookies)) break
    }
  }
  if (!hasTicket(cookies)) {
    throw new Error(`登录未完成：未获取到 p_skey/skey（cookie 项：${[...jar.cookies.keys()].join(',')}）`)
  }

  const accountId = String(cookies.p_uin || cookies.uin || uin).replace(/^o/i, '').replace(/[^\d]/g, '')
  if (!accountId) throw new Error('登录未完成：未获取到 uin')

  return {
    cookies: Object.entries(cookies).map(([key, value]) => `${key}=${value}`).join('; '),
    accountId,
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function runQrLogin(options = {}) {
  const pollIntervalMs = options.pollIntervalMs || 3000
  const timeoutMs = options.timeoutMs || 180000
  const onImage = options.onImage
  const onStatus = options.onStatus
  const jar = options.jar || new CookieJar()
  const requestOptions = { fetchImpl: options.fetchImpl, timeoutMs: options.requestTimeoutMs || 10000 }

  let qr = await qrShow(jar, requestOptions)
  if (onImage) await onImage(qr.image, qr.mime)

  const deadline = Date.now() + timeoutMs
  let lastMessage = ''
  while (Date.now() < deadline) {
    const state = await qrPoll(jar, qr.ptqrtoken, requestOptions)
    if (state.status === 'success') {
      if (onStatus) await onStatus(state.message || '登录成功')
      return await qrFinish(jar, state, requestOptions)
    }
    if (state.status === 'expired') {
      qr = await qrShow(jar, requestOptions)
      if (onImage) await onImage(qr.image, qr.mime)
      if (onStatus) await onStatus('二维码已失效，已重新生成，请重新扫码。')
      lastMessage = ''
      continue
    }
    const message = state.status === 'scanned' ? '已扫码，请在手机上确认登录。' : state.message || '等待扫码…'
    if (message !== lastMessage) {
      lastMessage = message
      if (onStatus) await onStatus(message)
    }
    await sleep(pollIntervalMs)
  }
  throw new Error('等待扫码超时，请重新执行 daily.qzone.login')
}

function sessionFileFor(ctx, config) {
  const file = String(config.qzoneSessionFile || 'data/foxy-daily/qzone-session.json').trim()
  return path.isAbsolute(file) ? file : path.join(ctx.baseDir, file)
}

function loadQzoneSession(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (data && typeof data.cookies === 'string' && data.cookies.trim() && data.accountId) {
      return { cookies: data.cookies, accountId: String(data.accountId), savedAt: data.savedAt || null }
    }
  } catch {}
  return null
}

function saveQzoneSession(file, grant) {
  const data = {
    cookies: grant.cookies,
    accountId: String(grant.accountId),
    savedAt: new Date().toISOString(),
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 })
  fs.renameSync(temp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {}
  return data
}

function removeQzoneSession(file) {
  try {
    fs.unlinkSync(file)
    return true
  } catch {
    return false
  }
}

module.exports = {
  hash33,
  CookieJar,
  parseCallback,
  qrShow,
  qrPoll,
  qrFinish,
  runQrLogin,
  sessionFileFor,
  loadQzoneSession,
  saveQzoneSession,
  removeQzoneSession,
}
