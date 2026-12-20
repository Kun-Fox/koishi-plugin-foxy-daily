'use strict'

const { editor, check } = require('./editor')
const { rememberImages } = require('./images')
const path = require('node:path')
const fs = require('node:fs/promises')
const minute = 60000

function queueRepair(record, mood, config) {
  if (config.autoRepairImage === false || !config.enableDrawImage || !record.postId ||
      record.outcome !== 'verified' || record.images >= (config.maxImages ?? 9) ||
      !['网络或超时','服务不可用','需要登录','绘图任务失败'].includes(record.imageReport?.draw)) return
  record.repair = { mood, attempts:0, next:Date.now()+5*minute, status:'待补图' }
}

function unchanged(snapshot, row, prior) {
  check(Number(snapshot.d.isEditable) === 1, '不允许编辑')
  check(snapshot.pics.length === row.images &&
    (!prior || snapshot.pics.every((p,i)=>p.key === prior[i])), '原图发生变化')
}

async function repair(host, row, edit) {
  const job = row.repair
  if (!job.sent) {
    const original = await edit.read(row)
    unchanged(original,row,job.keys)
    job.keys = original.pics.map(p=>p.key)
    if (!job.photo) {
      const report = {}
      let image
      if (/^[0-9a-f]{64}\.img$/.test(job.attachment?.file || '')) {
        const file = path.join(path.dirname(host.state.file),'post-images',job.attachment.file)
        image = { name:job.filename, data:await fs.readFile(file) }
      } else {
        image = await host.getDrawnImage(row.content,job.mood,report)
      }
      if (!image) {
        job.status = report.draw || '绘图服务不可用'
        if (report.draw === '额度或限流') job.done = true
        return
      }
      if (!job.attachment?.file) {
        job.attachment = (await rememberImages(host.state.file,[image],host.logger))[0]
        job.filename = image.name
        await host.state.save()
      }
      job.photo = await edit.upload(image)
      await host.state.save()
    }
    const fresh = await edit.read(row)
    unchanged(fresh,row,job.keys)
    check(!host._stopped && host.config.enableDrawImage && host.config.autoRepairImage !== false, '已停用')
    job.sent = true
    job.status = '等待空间确认'
    await host.state.save()
    // QQ 的 fs 回执可能不是 JSON，断线也可能已经成功。此后只读，不重复提交。
    try { await edit.append(fresh,job.photo) } catch {}
  }
  const after = await edit.read(row)
  if (after.pics.length === job.keys.length) return
  check(after.pics.length === job.keys.length+1 &&
    job.keys.every((key,i)=>after.pics[i].key===key) &&
    after.pics.at(-1).key===job.photo.key, '空间图片与预期不符')
  row.images = after.pics.length
  row.attachments = [...(row.attachments || []),job.attachment]
  row.imageReport.received = row.images
  row.imageReport.draw = '已补图'
  row.repair = { done:true, status:'已核对原动态', at:new Date().toISOString() }
}

async function pollRepair(host) {
  const {config,state} = host
  if (host._stopped || host._digestRunning || !config.enableDrawImage || config.autoRepairImage === false) return
  const due = r => r.repair && !r.repair.done && r.repair.next <= Date.now()
  if (!Object.values(state.data.published).some(due)) return
  host._digestRunning = true
  let locked = false
  try {
    await state.save()
    locked = await state.acquireLock()
    if (!locked) return
    await state.load()
    const row = Object.values(state.data.published).find(due)
    if (!row) return
    const job = row.repair
    job.next = Date.now() + Math.min(120,5*2**(job.attempts+1))*minute
    job.attempts++
    await state.save()
    try {
      check(Date.now()-Date.parse(row.at) < 24*60*minute, '已超过一天')
      check(row.images < (config.maxImages ?? 9), '已达配图上限')
      await host.qzone.getClient()
      await repair(host,row,editor(host.qzone.editCookies,host.qzone.accountId))
    } catch (e) {
      if (e.blocked) job.done = true
      else await host.qzone.reset()
      job.status = e.blocked ? e.message : job.sent ? '等待空间确认' : '空间请求失败'
    }
    if ((!job.sent && job.attempts >= 6) || job.attempts >= 9) job.done = true
    await state.save()
    host.logger.info('原动态补图 ' + row.repair.status)
  } finally {
    host._digestRunning = false
    if (locked) await state.releaseLock()
  }
}

module.exports = { queueRepair, repair, pollRepair }
