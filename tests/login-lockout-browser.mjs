import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {handleLogin,handleSession} from '../apps/worker/src/http/auth.ts'
import {createAdmin} from '../apps/worker/src/domain/admin-store.ts'
import {hashPassword} from '../apps/worker/src/domain/auth.ts'
const sql=new DatabaseSync(':memory:')
for(const file of ['0001_init.sql','0002_workers_ai_budget.sql','0003_account_security.sql','0009_login_ip_lockout.sql']) sql.exec(readFileSync(new URL('../db/migrations/'+file,import.meta.url),'utf8'))
const db={prepare(query){let values=[];return {bind(...args){values=args;return this},async first(){return sql.prepare(query).get(...values)??null},async all(){return {results:sql.prepare(query).all(...values)}},async run(){const r=sql.prepare(query).run(...values);return {meta:{changes:Number(r.changes)}}}}},async batch(statements){sql.exec('BEGIN');try{const results=[];for(const s of statements)results.push(await s.run());sql.exec('COMMIT');return results}catch(e){sql.exec('ROLLBACK');throw e}}}
import {createServer} from 'node:http'
import {chromium} from 'playwright'
const env={DB:db,CREDENTIAL_KEY:Buffer.alloc(32,7).toString('base64')},password='browser-test-password'
await createAdmin(db,{...await hashPassword(password),username:'admin'})
let clientIp='203.0.113.20'
const responses=[]
const server=createServer(async(req,res)=>{
 try{
  const origin='http://localhost:'+server.address().port,path=new URL(req.url,origin).pathname
  if(path==='/'||path.startsWith('/assets/')){
   res.setHeader('Content-Type',path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html')
   res.end(readFileSync(new URL('../apps/web/dist'+(path==='/'?'/index.html':path),import.meta.url)));return
  }
  let body='';for await(const chunk of req)body+=chunk
  const request=new Request(origin+req.url,{method:req.method,headers:{...req.headers,'CF-Connecting-IP':clientIp},...(req.method==='POST'?{body}:{})})
  let result
  if(path==='/api/auth/bootstrap')result=Response.json({required:false})
  else if(path==='/api/auth/session')result=await handleSession(request,env)
  else if(path==='/api/auth/turnstile')result=Response.json({enabled:false,siteKey:''})
  else if(path==='/api/auth/login')result=await handleLogin(request,env)
  else if(path==='/api/servers')result=Response.json({servers:[]})
  else if(path==='/api/server-groups')result=Response.json({groups:[]})
  else if(path==='/api/settings')result=Response.json({aiPermission:'confirm',aiConfigured:false,aiProvider:{configured:false,params:{inputs:{image:false}}},ui:{language:'en-US',theme:'light',terminalFont:14},turnstile:{enabled:false}})
  else result=Response.json({error:{message:'Not found'}},{status:404})
  if(path==='/api/auth/login')responses.push({status:result.status,retry:result.headers.get('Retry-After')})
  res.writeHead(result.status,Object.fromEntries(result.headers));res.end(await result.text())
 }catch(e){console.error(e);res.writeHead(500);res.end()}
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
let browser
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH})
 for(const lang of ['en-US','zh-CN']){
  sql.exec('DELETE FROM login_ip_lockouts; DELETE FROM auth_limits');responses.length=0;clientIp='203.0.113.20'
  const page=await browser.newPage({viewport:{width:390,height:844}})
  await page.addInitScript(lang=>localStorage.setItem('besh:lang',lang),lang)
  await page.goto('http://localhost:'+server.address().port)
  await page.locator('#username').fill('admin');await page.locator('#password').fill('wrong')
  for(let i=0;i<5;i++){
   const response=page.waitForResponse(r=>r.url().endsWith('/api/auth/login'))
   await page.locator('button[type=submit]').click();await response
   await page.locator('button[type=submit]:enabled').waitFor()
  }
  assert.deepEqual(responses.map(r=>r.status),[401,401,401,401,429]);assert.equal(responses.at(-1).retry,'600')
  const alert=page.getByRole('alert');await alert.waitFor();assert.match(await alert.textContent(),lang==='en-US'?/10 minutes/:/10 分钟/)
  assert.equal(await page.locator('iframe[src*="challenges.cloudflare.com"]').count(),0)
  await page.locator('#password').fill(password)
  let response=page.waitForResponse(r=>r.url().endsWith('/api/auth/login'));await page.locator('button[type=submit]').click();assert.equal((await response).status(),429)
  await page.locator('button[type=submit]:enabled').waitFor()
  // Advance only persisted block expiry, without waiting ten wall-clock minutes.
  sql.prepare('UPDATE login_ip_lockouts SET blocked_until=?, updated_at=?').run(Date.now()-1,Date.now()-600001)
  response=page.waitForResponse(r=>r.url().endsWith('/api/auth/login'));await page.locator('button[type=submit]').click();assert.equal((await response).status(),200)
  await page.locator('.besh-shell').waitFor()
  console.log('PASS '+lang+' narrow login page: four failures, fifth block with Retry-After/message, correct password denied while blocked, expiry signs in, no Turnstile')
  await page.close()
 }
}finally{await browser?.close();await new Promise(r=>server.close(r));sql.close()}
