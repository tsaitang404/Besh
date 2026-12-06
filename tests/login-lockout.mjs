import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync} from 'node:fs'
import {loginIpKey,checkLoginBlock,recordPasswordFailure,clearPasswordFailures} from '../apps/worker/src/domain/login-lockout.ts'
import {handleLogin,handleSession} from '../apps/worker/src/http/auth.ts'
import {handleAccountSecurity,issueSecuritySession} from '../apps/worker/src/http/account-security.ts'
import {createAdmin,getAdmin,insertSession} from '../apps/worker/src/domain/admin-store.ts'
import {hashPassword} from '../apps/worker/src/domain/auth.ts'
const sql=new DatabaseSync(':memory:')
for(const file of ['0001_init.sql','0002_workers_ai_budget.sql','0003_account_security.sql','0009_login_ip_lockout.sql']) sql.exec(readFileSync(new URL('../db/migrations/'+file,import.meta.url),'utf8'))
const db={prepare(query){let values=[];return {bind(...args){values=args;return this},async first(){return sql.prepare(query).get(...values)??null},async all(){return {results:sql.prepare(query).all(...values)}},async run(){const r=sql.prepare(query).run(...values);return {meta:{changes:Number(r.changes)}}}}},async batch(statements){sql.exec('BEGIN');try{const results=[];for(const s of statements)results.push(await s.run());sql.exec('COMMIT');return results}catch(e){sql.exec('ROLLBACK');throw e}}}
// Serialize batch transactions as D1 does. Statements themselves execute atomically.
const batch=db.batch.bind(db);let tail=Promise.resolve();db.batch=statements=>{const task=tail.then(()=>batch(statements));tail=task.catch(()=>{});return task}
const env={DB:db,CREDENTIAL_KEY:Buffer.alloc(32,7).toString('base64')}
const password='synthetic-password'
await createAdmin(db,{...await hashPassword(password),username:'admin'})
const realNow=Date.now;let now=1800000000000;Date.now=()=>now
const request=(ip='203.0.113.1',input={username:'admin',password:'wrong'})=>new Request('https://besh.test/api/auth/login',{method:'POST',headers:{'CF-Connecting-IP':ip},body:JSON.stringify(input)})
const reset=()=>{sql.exec('DELETE FROM login_ip_lockouts; DELETE FROM auth_limits')}
try{
 for(let i=0;i<4;i++)assert.equal((await handleLogin(request(),env)).status,401)
 let r=await handleLogin(request(),env);assert.equal(r.status,429);assert.equal((await r.json()).error.code,'LOGIN_LOCKED');assert.equal(r.headers.get('Retry-After'),'600')
 const until=sql.prepare('SELECT blocked_until FROM login_ip_lockouts').get().blocked_until
 now+=60000;r=await handleLogin(request('203.0.113.1',{username:'admin',password}),env);assert.equal(r.status,429);assert.equal(r.headers.get('Retry-After'),'540')
 assert.equal(sql.prepare('SELECT blocked_until FROM login_ip_lockouts').get().blocked_until,until)
 assert.equal((await handleLogin(request('203.0.113.2',{username:'admin',password}),env)).status,200)
 assert.equal((await handleAccountSecurity(new Request('https://besh.test/api/auth/security/passkey/options',{method:'POST',headers:{'CF-Connecting-IP':'203.0.113.1'},body:'{}'}),env,'passkey/options')).status,429)
 assert.equal(await insertSession(db,{hash:'raced-session',createdAt:now,expiresAt:now+60000},await getAdmin(db),await loginIpKey(request())),false,'atomic insertion rejects a block established after earlier password check')
 now=until;assert.equal((await handleLogin(request('203.0.113.1',{username:'admin',password}),env)).status,200)
 assert.equal(sql.prepare('SELECT count(*) AS n FROM login_ip_lockouts').get().n,0)
 reset()
 // Recent failures slide out individually rather than at wall-clock boundaries.
 for(let i=0;i<4;i++){await recordPasswordFailure(request(),db);now+=100000}
 now+=200001;assert.equal(await recordPasswordFailure(request(),db),null)
 assert.equal(JSON.parse(sql.prepare('SELECT failures FROM login_ip_lockouts').get().failures).length,4)
 await clearPasswordFailures(request(),db);assert.equal(sql.prepare('SELECT count(*) AS n FROM login_ip_lockouts').get().n,0)
 reset();const parallel=await Promise.all(Array.from({length:12},()=>recordPasswordFailure(request(),db)))
 assert.ok(parallel.some(Boolean));const row=sql.prepare('SELECT * FROM login_ip_lockouts').get();assert.equal(JSON.parse(row.failures).length,5);assert.equal(row.blocked_until,now+600000)
 await clearPasswordFailures(request(),db);assert.equal((await checkLoginBlock(request(),db)).status,429,'success cannot clear an active concurrent block')
 reset();for(let i=0;i<4;i++)await recordPasswordFailure(request(),db)
 assert.equal((await handleLogin(request('203.0.113.1',{username:'wrong-user',password}),env)).status,429,'wrong username counts identically')
 const v6a=request('2001:db8::1'),v6b=request('2001:0DB8:0:0:0:0:0:1')
 assert.equal(await loginIpKey(v6a),await loginIpKey(v6b));assert.equal(await loginIpKey(request('::ffff:203.0.113.1')),await loginIpKey(request()))
 assert.equal(await loginIpKey(new Request('https://besh.test',{headers:{'X-Forwarded-For':'203.0.113.1'}})),null)
 assert.equal((await handleLogin(new Request('https://besh.test/api/auth/login',{method:'POST',body:'{}'}),env)).status,503)
 assert.ok(await loginIpKey(new Request('http://localhost/api/auth/login')))
 assert.equal(await loginIpKey(request('bad-ip')),null)
 reset();assert.equal((await handleLogin(request('203.0.113.1',{}),env)).status,400);assert.equal(sql.prepare('SELECT count(*) AS n FROM login_ip_lockouts').get().n,0)
 // Keep an already logged-in session usable even after its IP is blocked.
 const login=await handleLogin(request('203.0.113.1',{username:'admin',password}),env),cookie=login.headers.get('Set-Cookie').split(';')[0]
 for(let i=0;i<5;i++)await recordPasswordFailure(request(),db)
 assert.equal((await handleSession(new Request('https://besh.test/api/auth/session',{headers:{Cookie:cookie,'CF-Connecting-IP':'203.0.113.1'}}),env)).status,200)
 assert.equal((await issueSecuritySession(request(),env,await getAdmin(db))).status,200,'authenticated security-session rotation is not login-blocked')
 // 2FA failures do not enter password history; a stage token remains subject to blocks.
 reset();sql.prepare('INSERT INTO passkeys VALUES (?,?,?,?,?,?)').run('synthetic','test','unused',0,'[]',now)
 const step=await(await handleLogin(request('203.0.113.1',{username:'admin',password}),env)).json()
 const second=()=>new Request('https://besh.test/api/auth/security/login/verify',{method:'POST',headers:{'CF-Connecting-IP':'203.0.113.1'},body:JSON.stringify({stageToken:step.stageToken,code:'wrong'})})
 assert.equal((await handleAccountSecurity(second(),env,'login/verify')).status,401)
 assert.equal(sql.prepare('SELECT count(*) AS n FROM login_ip_lockouts').get().n,0)
 for(let i=0;i<5;i++)await recordPasswordFailure(request(),db)
 assert.equal((await handleAccountSecurity(second(),env,'login/verify')).status,429)
 console.log('PASS login IP lockout: fifth failure, rolling window, expiry, success reset, no extension, isolation, IPv6, missing IP, concurrent failures/session guard, 2FA, existing sessions')
}finally{Date.now=realNow;sql.close()}
