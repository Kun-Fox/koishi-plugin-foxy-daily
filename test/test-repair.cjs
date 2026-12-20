'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { editor } = require('../lib/editor')
const { repair, queueRepair } = require('../lib/repair')
const config = {enableDrawImage:true,maxImages:2}
const record = () => ({postId:'tid',outcome:'verified',content:'A\n\nB',images:1,attachments:[{}],imageReport:{draw:'网络或超时'}})

test('only queue verified failed drawings with room for one image',()=>{
  for (const change of [{images:2},{outcome:'unknown'},{imageReport:{draw:'成功'}},{postId:null}]) {
    const row = {...record(),...change}
    queueRepair(row,'',config)
    assert.equal(row.repair,undefined)
  }
  const row=record()
  queueRepair(row,'开心',config)
  assert.equal(row.repair.mood,'开心')
})

test('existing picture stays first, preserves remote text, only read after ambiguous response', async()=>{
  const row=record()
  queueRepair(row,'',config)
  row.repair.photo={key:'new',rich:'newRich',bo:'newBo'}
  row.repair.attachment={note:'new'}
  const host={config,state:{async save(){}}}
  const pic=key=>({pic_id:',album,'+key,width:20,height:10,pictype:22,smallurl:'https://example.com/?bo=old'})
  const d={tid:'tid',uin:42,ugc_right:1,content:'A\nB',pic:[pic('old')],isEditable:1}
  const posts=[]
  const edit=editor('p_skey=abc',42,async (url,opt)=>{
    if(opt.body){ posts.push(opt.body);throw Error('timeout') }
    return new Response(JSON.stringify(d))
  })
  await repair(host,row,edit)
  assert.ok(row.repair.sent)
  assert.equal(posts[0].get('con'),d.content)
  assert.equal(posts[0].get('tid'),d.tid)
  assert.equal(posts[0].get('richval'),',album,old,old,22,10,20,,0,0\tnewRich')
  d.pic.push(pic('new'))
  await repair(host,row,edit)
  assert.equal(posts.length,1)
  assert.equal(row.images,2)
  assert.equal(row.attachments[1].note,'new')
  assert.ok(row.repair.done)
})
test('skip modified text, private posts, different author, original image change', async()=>{
  for(const change of [{content:'edited'},{ugc_right:4},{uin:43},{pic:[]},{isEditable:0}]){
    const row=record()
    queueRepair(row,'',config)
    const d={tid:'tid',uin:42,ugc_right:1,content:row.content,isEditable:1,...change}
    const edit=editor('skey=abc',42,async()=>new Response(JSON.stringify(d)))
    await assert.rejects(repair({config},row,edit),{blocked:true})
  }
})
