'use strict'

const { QzoneClient, QzoneAuthError, QzoneNotFoundError, QzoneRateLimitError } = require('qzone-sdk')
const {
  sessionFileFor,
  loadQzoneSession,
  saveQzoneSession,
} = require('./qzone-qr')

const COOKIE_DOMAINS = ['user.qzone.qq.com', 'qzone.qq.com', 'h5.qzone.qq.com', 'mobile.qzone.qq.com']
const UIN_KEYS = ['uin', 'p_uin', 'p_uins', 'ptui_loginuin', 'luin']

function parseCookieHeader(header) {
  const jar = {}
  for (const segment of String(header || '').split(';')) {
    const index = segment.indexOf('=')
    if (index <= 0) continue
    const key = segment.slice(0, index).trim()
    const value = segment.slice(index + 1).trim()
    if (key) jar[key] = value
  }
  return jar
}

function extractUin(jar) {
  for (const key of UIN_KEYS) {
    const raw = jar[key]
    if (!raw) continue
    const value = String(raw).replace(/^o/, '').replace(/[^\d]/g, '')
    if (/^\d{5,12}$/.test(value)) return value
  }
  return null
}

function hasQzoneTicket(jar) {
  return Boolean(jar.p_skey || jar.skey || jar.skey2)
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (Buffer.isBuffer(value)) return new Uint8Array(value)
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Uint8Array.from(value.data)
  return null
}

async function normalizeImage(image, index) {
  if (!image) return null
  if (typeof image === 'string' || image instanceof URL) {
    const url = String(image)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`下载配图失败 ${response.status}: ${url}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    return {
      data: new Uint8Array(buffer),
      name: `foxy-daily-${Date.now()}-${index}.${(response.headers.get('content-type') || '').includes('png') ? 'png' : 'jpg'}`,
      mimeType: response.headers.get('content-type') || 'image/jpeg',
    }
  }
  if (typeof image === 'object') {
    const data = toUint8Array(image.data ?? image.buffer ?? image)
    if (data) {
      return {
        data,
        name: image.name || `foxy-daily-${Date.now()}-${index}.jpg`,
        mimeType: image.mimeType || image.mime || 'image/jpeg',
      }
    }
    if (image.url) return normalizeImage(image.url, index)
  }
  throw new Error(`不支持的配图格式（第 ${index + 1} 张）`)
}

async function normalizeImages(images) {
  const output = []
  for (let i = 0; i < (images || []).length; i++) {
    const image = await normalizeImage(images[i], i)
    if (image) output.push(image)
  }
  return output
}

function cookiePlatformLabel(platform) {
  return platform === 'milky' ? 'Milky' : 'OneBot'
}

function selectBot(ctx, platform, selfId) {
  const order = platform === 'auto' ? ['onebot', 'milky'] : [platform]
  for (const name of order) {
    const bot = ctx.bots.find((candidate) => {
      if (candidate.platform !== name) return false
      if (selfId && candidate.selfId !== selfId) return false
      return candidate.status === 1
    })
    if (bot) return bot
  }
  return undefined
}

async function getCookieHeader(bot, domain) {
  if (bot.platform === 'milky') {
    const result = await bot.internal.getCookies(domain)
    return result && typeof result === 'object' ? result.cookies : result
  }
  return bot.internal.getCookies(domain)
}

async function getLoginUin(bot) {
  try {
    const info = await bot.internal.getLoginInfo()
    const raw = info && (info.user_id || info.uin)
    const value = String(raw || '').replace(/[^\d]/g, '')
    return /^\d{5,12}$/.test(value) ? value : null
  } catch {
    return null
  }
}

async function acquireCookies(bot) {
  const failures = []
  let loginUin = null
  let loginUinResolved = false
  for (const domain of COOKIE_DOMAINS) {
    let header
    try {
      header = await getCookieHeader(bot, domain)
    } catch (error) {
      failures.push(`${domain}: ${error.message}`)
      continue
    }
    const jar = parseCookieHeader(header)
    if (!hasQzoneTicket(jar)) {
      failures.push(`${domain}: Cookie 缺少 p_skey/skey/skey2`)
      continue
    }
    let accountId = extractUin(jar)
    if (!accountId && !loginUinResolved) {
      loginUin = await getLoginUin(bot)
      loginUinResolved = true
    }
    if (!accountId) accountId = loginUin
    if (accountId) return { cookies: String(header), accountId, domain }
    failures.push(`${domain}: 无法识别 QQ 号`)
  }
  throw new Error(`无法从 ${cookiePlatformLabel(bot.platform)} 获取 QQ 空间 Cookie：${failures.join('；')}`)
}

function napcatTime(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return new Date(n > 1e12 ? n : n * 1000).toISOString()
}

// 把 NapCat get_qzone_msg_detail 的评论树转成 qzone-sdk 的扁平 QzoneComment 列表
function mapNapcatComments(comments) {
  const list = []
  for (const raw of comments || []) {
    if (!raw || raw.comment_id == null) continue
    const rootAuthor = { id: String(raw.uin ?? ''), nickname: String(raw.name || '') }
    list.push({
      id: String(raw.comment_id),
      author: rootAuthor,
      content: String(raw.content ?? ''),
      createdAt: napcatTime(raw.time),
      parentId: null,
      threadRoot: null,
      replyTo: null,
      replyToUser: null,
      kind: 'comment',
    })
    for (const reply of raw.replies || []) {
      if (!reply || reply.comment_id == null) continue
      list.push({
        id: String(reply.comment_id),
        author: { id: String(reply.uin ?? ''), nickname: String(reply.name || '') },
        content: String(reply.content ?? ''),
        createdAt: napcatTime(reply.time),
        parentId: String(reply.parent_comment_id ?? raw.comment_id),
        threadRoot: { id: String(raw.comment_id), authorId: rootAuthor.id },
        replyTo: null,
        replyToUser: rootAuthor,
        kind: 'reply',
      })
    }
  }
  return list
}

class QzoneManager {
  constructor(ctx, config, logger) {
    this.ctx = ctx
    this.config = config
    this.logger = logger
    this.actionCooldowns = new Map()
    this.client = null
    this.accountId = null
    this._acquiring = null
    this.sessionFile = sessionFileFor(ctx, config)
    this._usingQr = false
    this._qrRejected = false
  }

  async getClient() {
    if (this.client) return this.client
    if (this._acquiring) return this._acquiring
    this._acquiring = this._createClient().finally(() => {
      this._acquiring = null
    })
    return this._acquiring
  }

  _buildClient(cookies, accountId) {
    this.editCookies = cookies
    return new QzoneClient({
      session: { cookies, accountId },
      logger: (event) => {
        if (this.config.debug && event.level !== 'debug') {
          this.logger.debug(`qzone-sdk ${event.phase}${event.errorCode ? ` ${event.errorCode}` : ''}`)
        }
      },
    })
  }

  async _createClient() {
    const mode = this.config.qzoneLogin || 'auto'
    if (mode !== 'qrcode') {
      try {
        const bot = selectBot(this.ctx, this.config.platform, this.config.selfId)
        if (!bot) {
          throw new Error('没有在线的 OneBot/Milky 机器人；检查 platform/selfId 配置和协议端状态')
        }
        const grant = await acquireCookies(bot)
        this.accountId = grant.accountId
        this._usingQr = false
        this.logger.info(`QQ 空间登录态来自 ${cookiePlatformLabel(bot.platform)} ${bot.selfId}，账号 ${grant.accountId}`)
        this.client = this._buildClient(grant.cookies, grant.accountId)
        return this.client
      } catch (error) {
        if (mode === 'napcat') throw error
        const saved = loadQzoneSession(this.sessionFile)
        if (!saved || this._qrRejected) throw error
        this.logger.info(`协议端获取 QQ 空间 Cookie 失败（${error.message}），改用已保存的扫码会话`)
      }
    }
    const saved = loadQzoneSession(this.sessionFile)
    if (!saved) {
      throw new Error(mode === 'qrcode'
        ? '未找到扫码登录会话，请先在私聊执行 daily.qzone.login'
        : '没有在线的 OneBot/Milky 机器人，也没有已保存的扫码会话')
    }
    if (this._qrRejected) {
      throw new Error('扫码登录会话已失效，请重新在私聊执行 daily.qzone.login')
    }
    this.accountId = saved.accountId
    this._usingQr = true
    this.logger.info(`QQ 空间登录态来自扫码会话，账号 ${saved.accountId}`)
    this.client = this._buildClient(saved.cookies, saved.accountId)
    return this.client
  }

  async reset(reason) {
    this.editCookies = null
    if (reason === 'auth' && this._usingQr) this._qrRejected = true
    if (this.client) {
      try {
        await this.client.close?.()
      } catch {}
    }
    this.client = null
    this.accountId = null
    this._usingQr = false
  }

  async setQrSession(grant) {
    saveQzoneSession(this.sessionFile, grant)
    this._qrRejected = false
    await this.reset('login')
  }

  async withClient(fn) {
    const client = await this.getClient()
    try {
      return await fn(client)
    } catch (error) {
      if (!(error instanceof QzoneAuthError)) throw error
      await this.reset('auth')
      const next = await this.getClient()
      return await fn(next)
    }
  }

  async listSelfFeeds(limit = 10) {
    return this.withClient((client) => client.listFeeds({ scope: 'self', limit }))
  }

  async listUserFeeds(userId, limit = 10) {
    return this.withClient((client) => client.listFeeds({ scope: 'profile', userId: String(userId), limit }))
  }

  async listFriendsFeeds(limit = 10) {
    return this.withClient((client) => client.listFeeds({ scope: 'friends', limit }))
  }

  async _tryAction(action, params) {
    const bot = this.getSelectedBot()
    const key = [bot?.platform, bot?.selfId, action].join(':')
    const cooldown = this.actionCooldowns.get(key)
    if (cooldown && cooldown.until > Date.now()) return { ok: false }
    try {
      const data = await this.requestAction(action, params)
      if (this.actionCooldowns.delete(key)) this.logger.info('空间扩展 ' + action + ' 已恢复')
      return { ok: true, data }
    } catch (error) {
      if (/(?:status(?: code)?|HTTP|状态码)[:： ]*403\b/i.test(String(error?.message)) || error?.status === 403 || error?.retcode === 403) {
        const minutes = Math.min(120, (cooldown?.minutes || 15) * 2)
        const until = Date.now() + minutes * 60000
        this.actionCooldowns.set(key, { until, minutes })
        this.logger.warn('空间扩展 ' + action + ' 返回 403，暂停至 ' + new Date(until).toLocaleString('zh-CN') + '，期间使用原有 SDK 通道')
      } else if (this.config.debug) this.logger.debug('空间扩展 ' + action + ' 暂时不可用')
      return { ok: false }
    }
  }

  async like(post) {
    const time = post.createdAt ? Math.floor(new Date(post.createdAt).getTime() / 1000) : 0
    const action = await this._tryAction('set_qzone_like', {
      target_uin: String(post.authorId),
      tid: String(post.id),
      like: true,
      abstime: Number.isFinite(time) && time > 0 ? time : 0,
    })
    if (action.ok) return { outcome: 'accepted' }
    return this.withClient((client) => client.like({ post }))
  }

  async unlike(post) {
    const action = await this._tryAction('set_qzone_like', {
      target_uin: String(post.authorId),
      tid: String(post.id),
      like: false,
      abstime: 0,
    })
    if (action.ok) return { outcome: 'accepted' }
    return this.withClient((client) => client.unlike({ post }))
  }

  getSelectedBot() {
    return selectBot(this.ctx, this.config.platform, this.config.selfId)
  }

  /**
   * 调用协议端扩展 action（例如 NapCat 的空友爱看）。
   * 不同协议端的返回包装略有差异，这里只负责把 data 取出来。
   */
  async requestAction(action, params = {}) {
    const bot = this.getSelectedBot()
    if (!bot?.internal?._request) {
      throw new Error(`当前协议端不支持 ${action}；需要支持该扩展 action 的 OneBot 实现`)
    }
    const response = await bot.internal._request(action, params)
    if (!response || response.status === 'failed' || (response.retcode != null && response.retcode !== 0)) {
      const message = response?.message || response?.wording || response?.data?.message || '协议端返回失败'
      throw Object.assign(new Error(action + " 失败：" + message), { retcode: Number(response?.retcode) })
    }
    return response.data ?? response
  }

  async getPost(post) {
    const action = await this._tryAction('get_qzone_msg_detail', {
      target_uin: String(post.authorId),
      tid: String(post.id),
      num: 50,
    })
    if (action.ok) {
      const detail = action.data || {}
      const count = Number(detail.comment_num)
      const pictures = [detail.media, detail.pic, detail.pics, detail.images].find(list => Array.isArray(list) && list.length) || []
      const media = pictures.filter(item => item && (!item.kind || item.kind === 'image'))
        .map(item => typeof item === 'string' ? item : item.url || item.url1 || item.url2 || item.url3 || item.url_big)
        .filter(url => typeof url === 'string' && url)
        .map(url => ({ kind: 'image', url }))
      return {
        ...post,
        media: media.length ? media : post.media || [],
        content: String(detail.content ?? post.content ?? ''),
        commentCount: Number.isFinite(count) ? count : (post.commentCount ?? 0),
        comments: mapNapcatComments(detail.comments),
        commentsComplete: true,
      }
    }
    const result = await this.withClient((client) => client.getPost({ post }))
    return { ...result, media: result.media?.length ? result.media : post.media || [] }
  }

  async publish(content, images) {
    const normalized = await normalizeImages(images)
    return this.withClient((client) => client.publishPost({ content, images: normalized }))
  }

  async comment(post, content) {
    const action = await this._tryAction('comment_qzone', {
      host_uin: String(post.authorId),
      tid: String(post.id),
      content,
    })
    if (action.ok) return { outcome: 'accepted' }
    return this.withClient((client) => client.comment({ post, content }))
  }

  async reply(post, comment, content) {
    const root = comment?.kind === 'reply' ? comment.threadRoot : null
    const parentId = root ? root.id : comment?.id
    const parentUin = root ? root.authorId : comment?.author?.id
    if (parentId != null && parentUin != null) {
      const params = {
        host_uin: String(post.authorId),
        tid: String(post.id),
        content,
        comment_id: String(parentId),
        comment_uin: String(parentUin),
      }
      if (root) {
        params.reply_to_uin = String(comment.author?.id ?? '')
        params.reply_to_name = String(comment.author?.nickname || '')
      }
      const action = await this._tryAction('reply_qzone_comment', params)
      if (action.ok) return { outcome: 'accepted' }
    }
    return this.withClient((client) => client.reply({ post, comment, content }))
  }

  async findOwnPost(postId) {
    const page = await this.listSelfFeeds(20)
    const found = page.items.find((item) => String(item.id) === String(postId))
    if (!found) throw new QzoneNotFoundError(`未在机器人自己的动态中找到 ${postId}`)
    return found
  }

  status() {
    return {
      platform: this.config.platform,
      selfId: this.config.selfId || null,
      accountId: this.accountId,
      initialized: Boolean(this.client),
      loginMode: this.config.qzoneLogin || 'auto',
      usingQr: this._usingQr,
      savedQrSession: Boolean(loadQzoneSession(this.sessionFile)),
    }
  }
}

module.exports = {
  QzoneManager,
  acquireCookies,
  parseCookieHeader,
  extractUin,
  hasQzoneTicket,
  normalizeImages,
  selectBot,
  QzoneAuthError,
  QzoneNotFoundError,
  QzoneRateLimitError,
}
