'use strict'

/**
 * 验证 FoxyQQ/NapCat 空间扩展 action 的接入：
 * 读评论走 get_qzone_msg_detail（映射为 qzone-sdk 评论结构），
 * 点赞/评论/回复走 set_qzone_like / comment_qzone / reply_qzone_comment，
 * 协议端不可用时回退 qzone-sdk。
 */

const assert = require('node:assert')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const { QzoneManager } = require('../lib/qzone')

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxy-qzone-actions-'))
const calls = []
let handler = async () => ({ status: 'ok', retcode: 0, data: null })

const bot = {
  platform: 'onebot',
  selfId: '2877932816',
  status: 1,
  internal: {
    async _request(action, params) {
      calls.push({ action, params })
      return handler(action, params)
    },
  },
}

const ctx = { baseDir, bots: [bot] }
const config = { platform: 'onebot', selfId: '2877932816', qzoneLogin: 'auto' }
const logger = { info() {}, debug() {}, warn() {} }
const qzone = new QzoneManager(ctx, config, logger)

const post = {
  id: 't1',
  authorId: '2242711967',
  createdAt: '2026-12-16T10:00:00.000Z',
  content: '正文',
  commentCount: 2,
}

async function main() {
  // 1. getPost 走 get_qzone_msg_detail，并把评论树映射为扁平结构
  handler = async (action) => {
    if (action !== 'get_qzone_msg_detail') throw new Error('unexpected ' + action)
    return {
      status: 'ok', retcode: 0,
      data: {
        tid: 't1',
        content: '说说正文',
        comment_num: 2,
        comments: [{
          comment_id: 'c1', uin: 222, name: '小明', time: 1700000000, content: '好',
          replies: [{ comment_id: 'c2', uin: 333, name: '小红', time: 1700000100, content: '也是', parent_comment_id: 'c1', parent_comment_uin: 222 }],
        }],
      },
    }
  }
  const detail = await qzone.getPost(post)
  assert.equal(calls[0].action, 'get_qzone_msg_detail')
  assert.equal(calls[0].params.target_uin, '2242711967')
  assert.equal(calls[0].params.tid, 't1')
  assert.equal(detail.content, '说说正文')
  assert.equal(detail.commentCount, 2)
  assert.equal(detail.commentsComplete, true)
  assert.equal(detail.comments.length, 2)
  const [c1, c2] = detail.comments
  assert.equal(c1.id, 'c1'); assert.equal(c1.kind, 'comment'); assert.equal(c1.author.nickname, '小明')
  assert.equal(c1.replyTo, null); assert.equal(c1.replyToUser, null)
  assert.equal(c2.id, 'c2'); assert.equal(c2.kind, 'reply'); assert.equal(c2.parentId, 'c1')
  assert.deepEqual(c2.threadRoot, { id: 'c1', authorId: '222' })
  assert.deepEqual(c2.replyToUser, { id: '222', nickname: '小明' })
  assert.equal(c2.createdAt, new Date(1700000100 * 1000).toISOString())

  // 2. like 走 set_qzone_like
  calls.length = 0
  handler = async () => ({ status: 'ok', retcode: 0, data: null })
  const liked = await qzone.like(post)
  assert.equal(liked.outcome, 'accepted')
  assert.equal(calls[0].action, 'set_qzone_like')
  assert.equal(calls[0].params.target_uin, '2242711967')
  assert.equal(calls[0].params.tid, 't1')
  assert.equal(calls[0].params.like, true)
  assert.equal(calls[0].params.abstime, Math.floor(new Date(post.createdAt).getTime() / 1000))

  // 3. 顶层评论回复：comment_id/comment_uin 是该评论本身
  calls.length = 0
  const r1 = await qzone.reply(post, c1, '谢谢')
  assert.equal(r1.outcome, 'accepted')
  assert.equal(calls[0].action, 'reply_qzone_comment')
  assert.equal(calls[0].params.comment_id, 'c1')
  assert.equal(calls[0].params.comment_uin, '222')
  assert.equal(calls[0].params.reply_to_uin, undefined)

  // 4. 楼中楼回复：父评论传顶层，点名作者传 reply_to_*
  calls.length = 0
  await qzone.reply(post, c2, '嗯')
  assert.equal(calls[0].params.comment_id, 'c1')
  assert.equal(calls[0].params.comment_uin, '222')
  assert.equal(calls[0].params.reply_to_uin, '333')
  assert.equal(calls[0].params.reply_to_name, '小红')

  // 5. comment_qzone
  calls.length = 0
  await qzone.comment(post, '新评论')
  assert.equal(calls[0].action, 'comment_qzone')
  assert.equal(calls[0].params.host_uin, '2242711967')
  assert.equal(calls[0].params.content, '新评论')

  // 6. 协议端不支持时回退 qzone-sdk
  calls.length = 0
  handler = async () => ({ status: 'failed', retcode: 1400, message: 'unsupported action' })
  const fallback = { like: async (o) => ({ outcome: 'verified', via: 'sdk', post: o.post.id }) }
  qzone.withClient = async (fn) => fn(fallback)
  const fb = await qzone.like(post)
  assert.equal(fb.outcome, 'verified')
  assert.equal(fb.via, 'sdk')

  calls.length = 0
  handler = async () => ({ status: 'failed', retcode: 1200, message: 'Unexpected status code: 403' })
  await qzone.like(post)
  assert.equal((await qzone.like(post)).via, 'sdk')
  assert.equal(calls.length, 1)
  const blocked = [...qzone.actionCooldowns.values()][0]
  assert.equal(blocked.minutes, 30)
  await qzone._tryAction('get_qzone_msg_detail', {})
  assert.equal(calls.length, 2)
  blocked.until = 0
  await qzone.like(post)
  const retry = [...qzone.actionCooldowns.values()][0]
  assert.equal(retry.minutes, 60)
  retry.until = 0
  handler = async () => ({ status: 'ok', data: {} })
  assert.equal((await qzone.like(post)).outcome, 'accepted')
  assert.equal(qzone.actionCooldowns.size, 1)
  console.log('qzone actions: 7/7 PASS')
  fs.rmSync(baseDir, { recursive: true, force: true })
}

main().catch((error) => { console.error(error); process.exit(1) })
