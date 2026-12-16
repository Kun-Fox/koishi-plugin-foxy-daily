'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  hash33,
  CookieJar,
  parseCallback,
  runQrLogin,
  loadQzoneSession,
  saveQzoneSession,
} = require('../lib/qzone-qr')

async function test(name, fn) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    console.error(error)
    process.exitCode = 1
  }
}
;(async () => {


await test('hash33 matches the qq ptlogin algorithm', () => {
  assert.equal(hash33(''), 0)
  assert.equal(hash33('a'), 97)
  assert.equal(hash33('aa'), 3298)
})

await test('parseCallback parses waiting, scanned, expired and success', () => {
  const waiting = parseCallback("ptuiCB('66','0','','0','二维码未失效。','')")
  assert.equal(waiting.status, 'waiting')
  const scanned = parseCallback("ptuiCB('67','0','','0','已扫描，等待确认','')")
  assert.equal(scanned.status, 'scanned')
  const expired = parseCallback("ptuiCB('65','0','','0','二维码已失效。','')")
  assert.equal(expired.status, 'expired')
  const success = parseCallback(
    "ptuiCB('0','0','https://pt4.qzone.qq.com/cgi-bin/qtui?clientuin=123456789&ptsigx=ZYGU','0','登录成功！','123456789')",
  )
  assert.equal(success.status, 'success')
  assert.equal(success.ptsigx, 'ZYGU')
  assert.equal(success.redirectUrl.includes('clientuin=123456789'), true)
})

await test('CookieJar keeps multiple cookies including Expires commas', () => {
  const jar = new CookieJar()
  const headers = new Headers([
    ['set-cookie', 'qrsig=abc; Path=/; HttpOnly'],
    ['set-cookie', 'p_skey=xyz; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Path=/'],
  ])
  jar.absorb(headers)
  assert.equal(jar.get('qrsig'), 'abc')
  assert.equal(jar.get('p_skey'), 'xyz')
  assert.equal(jar.header().includes('qrsig=abc'), true)
  assert.equal(jar.header().includes('p_skey=xyz'), true)
})

await test('runQrLogin completes the full QR flow with a mocked fetch', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.includes('/ptqrshow')) {
      return new Response(Buffer.from('PNGDATA'), {
        status: 200,
        headers: { 'content-type': 'image/png', 'set-cookie': 'qrsig=sig123; Path=/' },
      })
    }
    if (url.includes('/ptqrlogin')) {
      if (calls.filter((item) => item.includes('/ptqrlogin')).length === 1) {
        return new Response("ptuiCB('66','0','','0','二维码未失效。','')", { status: 200 })
      }
      return new Response(
        "ptuiCB('0','0','https://pt4.qzone.qq.com/cgi-bin/qtui?clientuin=123456789&ptsigx=ZYGU','0','登录成功！','123456789')",
        { status: 200 },
      )
    }
    if (url.includes('/check_sig')) {
      return new Response('', {
        status: 302,
        headers: {
          'set-cookie': 'p_skey=psk; Path=/; Domain=.qq.com',
          location: 'https://qzs.qq.com/qzone/v5/loginsucc.html?para=izone',
        },
      })
    }
    return new Response('', { status: 200 })
  }

  const images = []
  const statuses = []
  const grant = await runQrLogin({
    fetchImpl,
    pollIntervalMs: 1,
    timeoutMs: 5000,
    onImage: async (image, mime) => { images.push([image.length, mime]) },
    onStatus: async (text) => { statuses.push(text) },
  })
  assert.equal(grant.accountId, '123456789')
  assert.equal(grant.cookies.includes('p_skey=psk'), true)
  assert.equal(images.length, 1)
  assert.equal(statuses.length >= 1, true)
  assert.equal(calls.filter((url) => url.includes('/ptqrlogin')).length, 2)
})

await test('runQrLogin completes when success URL is check_sig with uin=', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.includes('/ptqrshow')) {
      return new Response(Buffer.from('PNGDATA'), {
        status: 200,
        headers: { 'content-type': 'image/png', 'set-cookie': 'qrsig=sig456; Path=/' },
      })
    }
    if (url.includes('/ptqrlogin')) {
      return new Response(
        "ptuiCB('0','0','https://ptlogin2.qzone.qq.com/check_sig?pttype=1&uin=987654321&service=ptqrlogin&nodirect=0&ptsigx=ABC&s_url=https%3A%2F%2Fqzs.qq.com%2Fqzone%2Fv5%2Floginsucc.html%3Fpara%3Dizone','0','登录成功！','昵称')",
        { status: 200 },
      )
    }
    if (url.includes('ptlogin2.qzone.qq.com/check_sig')) {
      return new Response('', {
        status: 302,
        headers: { location: 'https://qzs.qq.com/qzone/v5/loginsucc.html?para=izone' },
      })
    }
    if (url.includes('/qzone/v5/loginsucc.html')) {
      return new Response('', {
        status: 302,
        headers: {
          'set-cookie': 'p_skey=psk2; Path=/; Domain=.qq.com',
          location: 'https://user.qzone.qq.com/987654321',
        },
      })
    }
    if (url.includes('user.qzone.qq.com/987654321')) {
      return new Response('', {
        status: 200,
        headers: { 'set-cookie': 'p_uin=o987654321; Path=/; Domain=.qq.com' },
      })
    }
    return new Response('', { status: 200 })
  }
  const grant = await runQrLogin({ fetchImpl, pollIntervalMs: 1, timeoutMs: 5000 })
  assert.equal(grant.accountId, '987654321')
  assert.equal(grant.cookies.includes('p_skey=psk2'), true)
  assert.equal(calls.some((url) => url.includes('check_sig')), true)
})

await test('session file round-trips', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxy-qr-'))
  const file = path.join(dir, 'qzone-session.json')
  saveQzoneSession(file, { cookies: 'p_skey=x; uin=o123456789', accountId: '123456789' })
  const loaded = loadQzoneSession(file)
  assert.equal(loaded.accountId, '123456789')
  assert.equal(loaded.cookies.includes('p_skey=x'), true)
  fs.rmSync(dir, { recursive: true, force: true })
})

})();
