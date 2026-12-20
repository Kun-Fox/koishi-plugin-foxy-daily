'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { generateDigest, DIGEST_TOOL, buildReplyPrompt } = require('../lib/digest')
const { FoxyDailyService } = require('../lib')
const { rememberImages, describePost } = require('../lib/images')
const { QzoneManager } = require('../lib/qzone')

function draft(second, target = 220) {
  let calls = 0
  return generateDigest({
    window: { date: '2026-12-19', label: '一天' },
    memories: Array(4).fill({ createdAt: new Date(), content: '素材' }),
    collections: [{ name: 'wanan', description: '晚安' }],
    target,
    agentFactory: () => ({ invoke({ systemPrompt, inputPrompt }) {
      assert.match(systemPrompt, /wanan/)
      if (calls++) {
        assert.match(inputPrompt, /初稿只有/)
        if (second instanceof Error) throw second
      }
      return { tool: DIGEST_TOOL, toolInput: { action: 'publish', content: calls === 1 ? '原来的稿子' : second, memeCollection: 'wanan' } }
    } }),
  })
}

test('short digest gets one expansion; keeps collection', async () => {
  const result = await draft('新'.repeat(250))
  assert.equal(result.attempts, 2)
  assert.equal(result.value.content.length, 250)
  assert.equal(result.value.memeCollection, 'wanan')
})
test('keep original if rewrite fails or shrinks; target zero disables rewrite', async () => {
  for (const second of [new Error('timeout'), '短']) assert.equal((await draft(second)).value.content, '原来的稿子')
  assert.equal((await draft('短', 0)).attempts, 1)
})
test('select a collection beyond first eight by name or mood, never random unrelated images', async () => {
  const service = new FoxyDailyService({
    logger: () => console, baseDir: os.tmpdir(),
    chatluna_memes: {
      getCollectionInfos: () => [...Array.from({ length: 10 }, (_, i) => ({ name: String(i) })), { name: 'wanan', description: '晚安' }],
      getRandomResource: name => ({ type: 'local', filename: name + '.gif' }),
      getLocalImageBuffer: () => ({ buffer: Buffer.from('gif') }),
    },
  }, { stateFile: 'state.json', enableMemeImage: true })
  for (const input of [{ choice: 'wanan' }, { mood: '夜晚、晚安' }]) {
    assert.equal((await service.getMemeImages(input))[0].name, 'wanan.gif')
  }
  assert.deepEqual(await service.getMemeImages({ choice: 'none', mood: '晚安' }), [])
  assert.deepEqual(await service.getMemeImages({ mood: '未知' }), [])
})
test('cached picture goes to vision and its caption reaches the reply; missing image degrades safely', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-img-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'state.json')
  const data = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
  const attachments = await rememberImages(file, [{ data, note: '晚安' }], console)
  let calls = 0
  const service = {
    state: { file, data: { published: { day: { postId: 'a', attachments } } } },
    config: { commentImageModel: 'vision' }, logger: console,
    getModel(name) {
      assert.equal(name, 'vision')
      return { invoke(messages) {
        calls++
        assert.equal(messages[1].content[1].image_url.url, 'data:image/gif;base64,' + data.toString('base64'))
        return { content: '一张白图' }
      } }
    },
  }
  const post = { id: 'a' }
  const imageContext = await describePost(service, post)
  assert.match(buildReplyPrompt({ ...post, imageContext }, { content: '为什么选这张图' }, ''), /一张白图/)
  await describePost(service, post)
  assert.equal(calls, 1)
  delete attachments[0].file
  assert.match(await describePost(service, post), /晚安.*\n无法确认/)
})
test('NapCat detail and SDK summary both preserve media', async () => {
  const manager = Object.create(QzoneManager.prototype)
  const url = 'https://a.qpic.cn/test'
  manager._tryAction = async () => ({ ok: true, data: { pic: [{ url1: url }] } })
  const post = await manager.getPost({ id: 1 })
  assert.equal(post.media[0].url, url)
  manager._tryAction = async () => ({ ok: false })
  manager.withClient = fn => fn({ getPost: () => ({ media: [] }) })
  assert.deepEqual((await manager.getPost(post)).media, post.media)
})

test('digest omits private entries even when a backend returns a mixed list', () => {
  const { filterMemories } = require('../lib')
  const createdAt = new Date()
  const rows = [{ createdAt }, { createdAt, sensitive: true }, { createdAt, private: true }, { createdAt, ownerKey: 'a' }]
  assert.deepEqual(filterMemories(rows, createdAt, createdAt), [rows[0]])
})

test('a private conversation can request a public digest without publishing its own text', async () => {
  const service = new FoxyDailyService({
    logger: () => console, baseDir: os.tmpdir(),
    chatluna_foxy_memory: { hasPrivateContext: async () => true },
  }, { stateFile: 'state.json', allowUserIds: ['a'] })
  const session = { userId: 'a', isDirect: true }
  service.runDigest = async () => ({ result: 'published', record: { postId: 'public' } })
  service.publishContent = async () => ({ outcome: 'ok' })
  for (const action of ['publish', 'reply']) {
    await assert.rejects(service.handleTool(action, { content: '私聊正文' }, session), /隐私/)
  }
  assert.match(await service.handleTool('publish', {}, session), /public/)
  assert.match(await service.handleTool('publish', { content: '公开内容' }, { ...session, isDirect: false }), /ok/)
})

test('generation uses the public diary and accounts for both art sources', async () => {
  const when = new Date()
  const service = Object.create(FoxyDailyService.prototype)
  service.memoryService = () => ({ listDailyExperiences(preset, start, end) {
    assert.equal(preset, 'preset')
    assert.equal(start, when)
    assert.equal(end, when)
    return ['activity']
  } })
  service.getPresetId = () => 'preset'
  assert.deepEqual(await service.listMemories({ start: when, end: when }), ['activity'])
  service.config = { enableDrawImage: true, enableMemeImage: true, maxImages: 2 }
  service.getMemeImages = async () => [{ name: 'smile.gif' }]
  service.ctx = { foxyDraw: { available: true, draw: async () => ({base64: 'YWJj', mime: 'image/png'}) } }
  service.logger = { info() {}, warn() {} }
  const report = {}
  const assets = await service.getImages('content', [], {}, null, null, null, report)
  assert.deepEqual(report, { memes: 1, draw: '成功' })
  assert.equal(assets[1].mimeType, 'image/png')
  assert.match(assets[1].name, /[.]png$/)
  service.ctx.foxyDraw.draw = async () => { throw new Error('请检查 codexHome') }
  const partial = await service.getImages('other', [], {}, null, null, null, report)
  assert.equal(report.draw, '图片读取失败')
  assert.equal(partial.length, 1)
})

test('a verified zero-image receipt never exposes an unpublished attachment to comment replies', async () => {
  const state = { data: { published: { day: { postId:'a', imageReport: {received:0}, images:1, attachments:[{note:'unpublished'}] } } } }
  assert.equal(await describePost({state}, {id:'a', media:[]}), '')
})

test('ordinary reactions never load or receive post visuals, even if the nickname mentions them', async () => {
  const { mentionsPostImage } = require('../lib/digest')
  for (const text of ['🙄','😄','[翻白眼]','[图片]','[CQ:face,id=14]','翻白眼干嘛','今年只剩11天','为什么选它','这张卡','图一乐','地图上']) {
    assert.equal(mentionsPostImage(text), false, text)
    assert.doesNotMatch(buildReplyPrompt({ownPost:true,imageContext:'wuyu'}, {content:text,author:{nickname:'配图'}}, ''), /wuyu/)
  }
  for (const text of ['为什么会发这张图','第二张是谁','图一怎么回事','怎么没有配图','这表情包也太应景了','这是谁画的','图呢','第二张呢']) {
    assert.equal(mentionsPostImage(text), true, text)
  }
})

test('reply runner separates author and commenter and blocks unsolicited image commentary', async () => {
  const { CommentRunner } = require('../lib/comments')
  const { JsonState } = require('../lib/state')
  const state = new JsonState('')
  state.save = async () => {}
  let calls = 0, prompt, output = '乌鱼了喵，这表情包也太应景了'
  const sent = []
  const runner = new CommentRunner({
    state, logger:{info(){}}, getPersona:()=>'', describePost(){ calls++; return 'wuyu' },
    qzone:{accountId:'42',reply(post,comment,text){sent.push(text);return {outcome:'verified'}}},
    getModel:()=>({invoke(messages){ prompt=messages[1].content; return {content:output} }}),
  })
  const post = {id:'p', authorId:'42', content:'打游戏吓一跳'}
  const reply = content => runner._reply(post,{id:content,author:{id:'2'},content})
  assert.equal((await reply('🙄')).reason,'unsolicited-image')
  assert.doesNotMatch(prompt,/wuyu/)
  assert.equal(sent.length,0)
  output='吓了我一跳喵'
  await reply('😄')
  assert.equal(calls,0)
  assert.deepEqual(sent,[output])
  output='我当时就这个表情喵'
  await reply('为什么发这张图？')
  assert.match(prompt,/你自己随正文发的/)
  assert.match(prompt,/wuyu/)
  assert.equal(calls,1)
  post.authorId='7'
  await reply('这是什么图？')
  assert.equal(calls,2)
  assert.match(prompt,/其他人发表/)
  assert.doesNotMatch(prompt,/你自己随正文发的/)
})
