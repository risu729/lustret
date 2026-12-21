export const direct = String.raw`const net = require('node:net')
const tls = require('node:tls')
const {createHash} = require('node:crypto')
const port = Number(process.env.LOOPBACK_PORT || (process.argv[1]==='tls'?443:80))
const host = process.env.LOOPBACK_PORT ? '127.0.0.1' : 'files.test'
const body = Buffer.alloc(4*1024*1024,0x5a)
const expected = createHash('sha256').update(body).digest('hex')
const now = ()=>Math.round(performance.now()*10)/10
function run(secure,mode,limit) {
  return new Promise((resolve)=>{
    let t, sent, closed=false, response='', timer
    const rec={scheme:secure?'https':'http',mode,limit,heads:[]}
    const sock=secure?tls.connect({host,port,servername:host,rejectUnauthorized:process.env.SYNTHETIC_TLS!=="fixture-only"}):net.connect(port,host)
    function finish(error) {
      if(closed)return
      closed=true
      clearTimeout(timer)
      clearTimeout(deadline)
      sock.destroy()
      if(error)rec.error=error
      resolve(rec)
    }
    const deadline=setTimeout(()=>finish('deadline'),limit+8000)
    function send(reason) {
      if(sent||closed)return
      sent=true
      rec.send=reason
      rec.sendMs=+(now()-t).toFixed(1)
      sock.write(body)
    }
    sock.once(secure?'secureConnect':'connect',()=>{
      t=now()
      sock.setNoDelay(true)
      sock.write('PUT /'+mode+' HTTP/1.1\r\nHost: '+host+'\r\nContent-Length: '+body.length+'\r\nContent-Type: application/octet-stream\r\n'+(mode==='plain'?'':'Expect: 100-continue\r\n')+'Connection: close\r\n\r\n')
      if(mode==='plain')send('immediate')
      else timer=setTimeout(()=>send('timeout'),limit)
    })
    let final
    sock.on('data',x=>{
      response+=x.toString('latin1')
      while(!final && response.includes('\r\n\r\n')){
        const n=response.indexOf('\r\n\r\n')
        const head=response.slice(0,n)
        response=response.slice(n+4)
        const status=Number(head.split(' ')[1])
        rec.heads.push([status,+(now()-t).toFixed(1)])
        if(status===100)send('continue')
        if(status>=200){
          final=status
          if(status!==200)return finish()
        }
      }
      if(final===200&&response.includes(expected)){rec.hashOK=true;finish()}
    })
    sock.on('error',e=>finish(e.code||e.message))
    sock.on('end',()=>finish(final?null:'early EOF'))
  })
}
;(async()=>{
 const out={node:process.version,bytes:body.length,tests:[]}
 const secure=process.argv[1]==='tls'
 const long=process.argv[2]==='long'
 for(const [mode,limit] of long?[['read',10000]]:[['plain',0],['read',1500],['read',1500],['read',1500],['reject',1500]])out.tests.push(await run(secure,mode,limit))
 console.log(JSON.stringify(out))
})()`;

export const fingerprint = String.raw`const net = require('node:net')
const tls = require('node:tls')
const {createHash} = require('node:crypto')
const port = Number(process.env.LOOPBACK_PORT || (process.argv[1]==='tls'?443:80))
const host = process.env.LOOPBACK_PORT ? '127.0.0.1' : 'files.test'
const body = Buffer.alloc(4*1024*1024,0x5a)
const expected = createHash('sha256').update(body).digest('hex')
const now = ()=>Math.round(performance.now()*10)/10
function run(secure,mode,limit) {
  return new Promise((resolve)=>{
    let t, sent, closed=false, response='', timer
    const rec={scheme:secure?'https':'http',mode,limit,heads:[]}
    const sock=secure?tls.connect({host,port,servername:host,rejectUnauthorized:process.env.SYNTHETIC_TLS!=="fixture-only"}):net.connect(port,host)
    function finish(error) {
      if(closed)return
      closed=true
      clearTimeout(timer)
      clearTimeout(deadline)
      sock.destroy()
      if(error)rec.error=error
      resolve(rec)
    }
    const deadline=setTimeout(()=>finish('deadline'),limit+8000)
    function send(reason) {
      if(sent||closed)return
      sent=true
      rec.send=reason
      rec.sendMs=+(now()-t).toFixed(1)
      sock.write(body)
    }
    sock.once(secure?'secureConnect':'connect',()=>{
      t=now()
      sock.setNoDelay(true)
      sock.write('PUT /'+mode+' HTTP/1.1\r\nHost: '+host+'\r\nContent-Length: '+body.length+'\r\nContent-Type: application/octet-stream\r\n'+(mode==='plain'?'':'Expect: 100-continue\r\n')+'Connection: close\r\n\r\n')
      if(mode==='plain')send('immediate')
      else timer=setTimeout(()=>send('timeout'),limit)
    })
    let final
    sock.on('data',x=>{
      response+=x.toString('latin1')
      while(!final && response.includes('\r\n\r\n')){
        const n=response.indexOf('\r\n\r\n')
        const head=response.slice(0,n)
        response=response.slice(n+4)
        const status=Number(head.split(' ')[1])
        rec.heads.push([status,+(now()-t).toFixed(1)])
        if(status===100)send('continue')
        if(status>=200){
          final=status
          if(status!==200)return finish()
        }
      }
      if(final===200&&response.includes(expected)&&response.split('|').length>=3){rec.hashOK=true;rec.receiver=JSON.parse(response.split('|')[1]);finish()}
    })
    sock.on('error',e=>finish(e.code||e.message))
    sock.on('end',()=>finish(final?null:'early EOF'))
  })
}
;(async()=>{
 const out={node:process.version,bytes:body.length,tests:[]}
 const secure=process.argv[1]==='tls'
 const long=process.argv[2]==='long'
 for(const [mode,limit] of long?[['read',10000]]:[['plain',0],['read',1500],['read',1500],['read',1500],['reject',1500]])out.tests.push(await run(secure,mode,limit))
 console.log(JSON.stringify(out))
})()`;

export const forward = String.raw`const net = require('node:net')
const tls = require('node:tls')
const {createHash} = require('node:crypto')
const port = Number(process.env.LOOPBACK_PORT || (process.argv[1]==='tls'?443:80))
const host = process.env.LOOPBACK_PORT ? '127.0.0.1' : 'upload.test'
const body = process.argv[2]==='big'?Buffer.alloc(4*1024*1024,0x5a):Buffer.from('hello')
const expected = createHash('sha256').update(body).digest('hex')
const now = ()=>Math.round(performance.now()*10)/10
function run(secure,mode,limit) {
  return new Promise((resolve)=>{
    let t, sent, closed=false, response='', timer
    const rec={scheme:secure?'https':'http',mode,limit,heads:[]}
    const sock=secure?tls.connect({host,port,servername:host,rejectUnauthorized:process.env.SYNTHETIC_TLS!=="fixture-only"}):net.connect(port,host)
    function finish(error) {
      if(closed)return
      closed=true
      clearTimeout(timer)
      clearTimeout(deadline)
      sock.destroy()
      if(error)rec.error=error
      resolve(rec)
    }
    const deadline=setTimeout(()=>finish('deadline'),limit+8000)
    function send(reason) {
      if(sent||closed)return
      sent=true
      rec.send=reason
      rec.sendMs=+(now()-t).toFixed(1)
      sock.write(body)
    }
    sock.once(secure?'secureConnect':'connect',()=>{
      t=now()
      sock.setNoDelay(true)
      sock.write('PUT /upload HTTP/1.1\r\nHost: '+host+'\r\nContent-Length: '+body.length+'\r\nX-Probe: synthetic-only\r\nContent-Type: application/x-www-form-urlencoded\r\n'+(mode==='plain'?'':'Expect: 100-continue\r\n')+'Connection: close\r\n\r\n')
      if(mode==='plain')send('immediate')
      else timer=setTimeout(()=>send('timeout'),limit)
    })
    let final
    sock.on('data',x=>{
      response+=x.toString('latin1')
      while(!final && response.includes('\r\n\r\n')){
        const n=response.indexOf('\r\n\r\n')
        const head=response.slice(0,n)
        response=response.slice(n+4)
        const status=Number(head.split(' ')[1])
        if(status>=200)rec.origin=head.split('\r\n').filter(l=>/^x-lab-/i.test(l))
        rec.heads.push([status,+(now()-t).toFixed(1)])
        if(status===100)send('continue')
        if(status>=200){
          final=status
          if(status!==200)return finish()
        }
      }
      if(final===200&&response.includes(expected)){rec.hashOK=true;finish()}
    })
    sock.on('error',e=>finish(e.code||e.message))
    sock.on('end',()=>finish(final?null:'early EOF'))
  })
}
;(async()=>{
 const out={node:process.version,bytes:body.length,tests:[]}
 const secure=process.argv[1]==='tls'
 const kind=process.argv[2]
 if(kind==='curl'){
  const spawn=require("node:child_process").spawnSync
  const version=spawn('curl',['--version'],{encoding:'utf8'})
  out.curl=version.stdout?.split('\n')[0]||version.error?.code
  if(!version.error)for(const expect of [false,true,true,true]){
   const args=['--disable','--noproxy','*','--http1.1',process.env.SYNTHETIC_TLS==='fixture-only'?'-ksv':'-sv','--max-time','14','-X','PUT','--data-binary','hello','-H','x-probe: synthetic-only','-H',expect?'Expect: 100-continue':'Expect:',(secure?'https':'http')+'://'+host+':'+port+'/upload','-w','\\n%{time_total}']
   const x=spawn('curl',args,{encoding:'utf8',timeout:17000})
   const parts=(x.stdout||'').trim().split('\n')
   out.tests.push({expect,code:x.status,hashOK:parts[0]===expected,seconds:Number(parts[1]),lines:(x.stderr||'').split('\n').filter(l=>/^< (HTTP|x-lab-)|done waiting|100-continue timeout/i.test(l))})
  }
  console.log(JSON.stringify(out));return
 }
 for(const [mode,limit] of kind==='long'?[['read',10000]]:kind==='big'?[['plain',0],['read',1500]]:[['plain',0],['read',1000],['read',1000],['read',1000]])out.tests.push(await run(secure,mode,limit))
 console.log(JSON.stringify(out))
})()
`;
