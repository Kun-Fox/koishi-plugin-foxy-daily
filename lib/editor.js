'use strict'

const { parseCookieHeader } = require('./qzone')

function check(ok, reason) {
  if (!ok) throw Object.assign(new Error(reason), { blocked: true })
}

function inspect(d, row, id) {
  check(String(d.uin) === String(id) && d.tid === row.postId, '账号或动态不匹配')
  check(Number(d.ugc_right) === 1 && !d.ugc_whitelist?.length && !Number(d.secret) &&
    !Number(d.rt_uin) && !d.rt_tid && !d.video?.length, '可见范围或动态类型不支持')
  const normalize = s => String(s).replace(/\r\n?/g, '\n').replace(/\n+/g, '\n').trim()
  check(d.content && normalize(d.content) === normalize(row.content), '正文发生变化')
  const pics = d.pic || []
  check(Array.isArray(pics) && Number(d.pictotal ?? pics.length) === pics.length, '图片不完整')
  return pics.map(p => {
    const [,album,key] = String(p.pic_id).split(',')
    check(album && key && +p.height && +p.width && +p.pictype, '原图信息不完整')
    return { key, rich: ['',album,key,key,p.pictype,p.height,p.width,'',0,0].join(','),
      bo: [p.smallurl,p.url1,p.url2,p.url3].map(bo).find(Boolean) }
  })
}

function bo(url) {
  return decodeURIComponent(/[?&]bo=([^&#]+)/.exec(url || '')?.[1] || '')
}

function editor(cookies, id, request = fetch) {
  const jar = parseCookieHeader(cookies)
  const key = jar.p_skey || jar.skey
  if (!key) throw Error('会话失效')
  let hash = 5381
  for (const c of key) hash += (hash << 5) + c.charCodeAt(0)
  const gtk = hash & 0x7fffffff
  const referer = 'https://user.qzone.qq.com/' + id
  const base = 'https://h5.qzone.qq.com/proxy/domain/'
  async function send(url, form) {
    const res = await request(url, { method: form ? 'POST' : 'GET', redirect:'error',
      headers: { cookie:cookies, referer, origin:'https://user.qzone.qq.com' },
      body: form && new URLSearchParams(form), signal: AbortSignal.timeout(45000) })
    if (!res.ok) throw Error('空间请求失败')
    const text = await res.text()
    const data = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}')+1))
    if (+data.code || +data.subcode || +data.ret) throw Error('空间返回错误 ' + Number(data.code || data.subcode || data.ret))
    return data
  }
  return {
    async read(row) {
      const query = new URLSearchParams({ tid:row.postId, uin:id, t1_source:1, not_trunc_con:1,
        need_right:1, not_adapt_outpic:1, g_tk:gtk, _:Date.now() })
      const d = await send(base + 'taotao.qq.com/cgi-bin/emotion_cgi_msgdetail_v6?' + query)
      return { d, pics:inspect(d,row,id) }
    },
    async upload(image) {
      const url = 'https://up.qzone.qq.com/cgi-bin/upload/cgi_upload_image?g_tk=' + gtk
      const result = await send(url, { filename:image.name, uin:id, skey:jar.skey || key,
        zzpaneluin:id, p_uin:id, p_skey:key, qzonetoken:'', uploadtype:1, albumtype:7,
        exttype:0, refer:'shuoshuo', output_type:'json', charset:'utf-8', output_charset:'utf-8',
        upload_hd:1, hd_width:2048, hd_height:10000, hd_quality:96, url,
        base64:1, picfile:image.data.toString('base64'), qzreferrer:referer })
      const p = result.data || result
      const {albumid, lloc, sloc, height, width} = p
      if (!albumid || !lloc || !sloc || !+height || !+width) throw Error('上传信息不完整')
      return { key:lloc, rich:['',albumid,lloc,sloc,p.type || 22,height,width,'',height,width].join(','),
        bo:p.pic_bo || bo(p.url || p.pre) }
    },
    async append({d,pics}, photo) {
      const all = [...pics, photo]
      const codes = all.map(x=>x.bo).filter(Boolean).join(',')
      return send(base + 'taotao.qzone.qq.com/cgi-bin/emotion_cgi_update?g_tk=' + gtk, {
        syn_tweet_verson:1, tid:d.tid, paramstr:1, pic_template:d.pic_template ?? '',
        richtype:1, richval:all.map(x=>x.rich).join('\t'), special_url:'', subrichtype:1,
        pic_bo:codes ? codes+'\t'+codes : '', con:d.content, feedversion:d.feedversion ?? 1,
        ver:d.ver ?? 1, ugc_right:d.ugc_right, to_sign:d.to_sign ?? 0,
        ugcright_id:d.ugcright_id || d.tid, hostuin:id, code_version:1, format:'fs', qzreferrer:referer })
    },
  }
}

module.exports = { editor, check }
