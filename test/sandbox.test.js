'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'lm-team-'));
const data = process.env.LMAGENT_DATA_DIR = path.join(dir,'data');
const { Agent } = require('../src/agent');
const { settings, workspace, check } = require('../src/sandbox');
const { LMStudio } = require('../src/lmstudio');
after(()=>fs.rmSync(dir,{recursive:true,force:true}));

function setup(sandbox={}, emit=()=>{}) {
  const cwd = fs.mkdtempSync(path.join(dir,'project-'));
  const a = new Agent({model:'test',cwd,tools:{files:true,web:true,shell:true,computer:true},
    mode:'sandbox',maxSteps:1,thinking:'max',sandbox},emit);
  a.ctxCache.test = 4096;
  return a;
}
const call = (n,a) => '<tc>'+JSON.stringify({n,a})+'</tc>';
const done = 'Ready [DONE]';
function mock(agent,answers) {
  const inputs = [];
  agent.lm.chat = async (body,on,signal,opts) => {
    inputs.push(structuredClone(body));
    const content = answers.shift();
    if (content == null) throw Error('unexpected extra request');
    return agent.lm.read(Response.json({choices:[{message:{content},finish_reason:'stop'}]}),on,opts);
  };
  return inputs;
}
test('team config and isolated sequential histories up to eight slots',async()=>{
  for (const count of [1,9,2.1]) assert.throws(()=>settings({count}));
  assert.equal(settings({effort:'persistent'}).rounds,10000);
  assert.throws(()=>settings({scope:'network'}));
  const a = setup({count:8,slots:true,agents:[{name:'Ada',role:'QA'}],prompt:'Test carefully'});
  const inputs = mock(a,['my proposal',...Array(15).fill(done)]);
  await a.send('task');
  assert.equal(inputs.length,16);
  assert.deepEqual(inputs.map(x=>x.id_slot),[0,1,2,3,4,5,6,7,0,1,2,3,4,5,6,7]);
  assert.match(inputs[0].messages[0].content,/Test carefully.*Ada.*QA/s);
  assert.match(inputs[1].messages.at(-1).content,/my proposal/);
  assert.equal(inputs[1].messages.filter(m=>m.role==='assistant').length,0);
  assert.equal(inputs[8].messages.find(m=>m.role==='assistant').content,'my proposal');
  assert.equal(a.busy,false);
});
test('persistent shares files, verifies twice and resets after a correction',async()=>{
  const a = setup({effort:'persistent'});
  const inputs = mock(a,[
    call('write',{path:'one.json',content:'{"n":1}'}),call('read',{path:'one.json'}),
    done,'OK [PASS]',call('edit',{path:'one.json',old:'1',new:'2'}),done,
    done,done,done,done,done,done
  ]);
  await a.send('produce valid json');
  assert.equal(inputs.length,12);
  assert.ok(inputs.every(x=>x.reasoning_effort==='low' && !('id_slot' in x)));
  assert.match(inputs[1].messages.at(-1).content,/Created one.json/);
  assert.match(inputs[3].messages.at(-1).content,/"n":1/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.cwd(),'one.json'))).n,2);
  assert.match(a.session.ui.at(-1).text,/две проверки/);
  const logs = path.join(data,'sandbox-logs');
  const log = fs.readFileSync(path.join(logs,fs.readdirSync(logs).find(f=>f.startsWith(a.session.id))),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log.filter(r=>r.phase==='Проверка 2/2').length,2);
  assert.equal(log.filter(r=>r.text?.includes('one.json — OK JSON')).length,3);
  assert.equal(log.at(-1).event,'end');
});
test('offline allowlist rejects escaped files, indirect commands and direct search',async()=>{
  const a = setup({rounds:4});
  const bad = path.join(dir,'outside.txt');
  const inputs = mock(a,[call('write',{path:'../outside.txt',content:'evil'}),call('sh',{cmd:'echo test'}),
    call('web_search',{q:'guard'}),call('fetch',{url:'https://example.org'}),
    call('computer',{action:'screenshot'}),call('subagent',{task:'hi'}),done,done]);
  await a.send('/search offline');
  assert.equal(inputs.length,8);
  assert.equal(a.session.ui.filter(t=>t.t==='tool'&&!t.ok).length,6);
  assert.equal(fs.existsSync(bad),false);
  assert.doesNotMatch(inputs[0].messages[0].content,/web_search/);
  a.config.baseUrl='https://example.org';
  await a.send('task');
  assert.equal(inputs.length,8);
  assert.match(a.session.ui.at(-1).text,/локальный/);
});
test('file policy checks real ancestors, hard links and Windows names',()=>{
  const a = setup();
  const root = a.cwd();
  const guard = workspace(root,{scope:'folder'},data);
  const file = path.join(dir,'secret');
  fs.writeFileSync(file,'no');
  fs.linkSync(file,path.join(root,'hard'));
  fs.symlinkSync(dir,path.join(root,'redirect'),process.platform==='win32'?'junction':'dir');
  for(const p of [file,'../secret','redirect/secret','redirect/new/foo','hard','//host/share/file','\\\\?\\C:\\path'])
    assert.throws(()=>guard.resolve(p));
  if(process.platform==='win32') for(const p of ['file:secret','CON.txt','.. /x','C:foo','NUL']) assert.throws(()=>guard.resolve(p));
  assert.equal(guard.resolve('new/test'),path.join(root,'new','test'));
  const comp = workspace(root,{scope:'computer'},data);
  assert.equal(comp.resolve(path.join(dir,'x')),path.join(dir,'x'));
  assert.throws(()=>comp.resolve(path.join(data,'run.json')));
});
test('stop aborts pending local inference without a second request',async()=>{
  const a=setup({effort:'persistent'});
  let n=0;
  a.lm.chat=async (b,on,signal)=>{
    n++;
    await once(signal,'abort');
    signal.throwIfAborted();
  };
  const task=a.send('wait');
  a.stop();
  await task;
  assert.equal(a.busy,false);
  assert.equal(n,1);
  assert.match(a.session.ui.at(-1).text,/Прервано/);
});
test('stop during whole-computer permission leaves destination untouched',async()=>{
  const a=setup({scope:'computer'},type=>{if(type==='approve')setImmediate(()=>a.stop());});
  const dest=path.join(dir,'deny');
  a.session.allow.push('write');
  mock(a,[call('write',{path:dest,content:'test'})]);
  await a.send('test');
  assert.equal(a.busy,false);
  assert.equal(a.approval,null);
  assert.equal(fs.existsSync(dest),false);
});
test('checks run no user code and catch malformed data',()=>{
  const file = path.join(dir,'demo.js');
  fs.writeFileSync(file,'throw Error("do not execute")');
  assert.match(check(file,'throw'),/syntax/);
  assert.throws(()=>check(file,'missing'));
  fs.writeFileSync(file,'const =');
  assert.throws(()=>check(file));
});
test('id_slot is forwarded and rejected slots retry without changing history',async t=>{
  const seen=[];
  const server=http.createServer(async(req,res)=>{
    let buf='';for await(const chunk of req)buf+=chunk;
    const b=JSON.parse(buf);seen.push(b);
    res.setHeader('content-type','application/json');
    if ('id_slot' in b){res.statusCode=400;res.end('Unsupported id_slot');}
    else res.end(JSON.stringify({choices:[{message:{content:done},finish_reason:'stop'}]}));
  }).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const lm=new LMStudio(()=>'http://127.0.0.1:'+server.address().port);
  let rejected=false;
  await lm.chat({id_slot:0,model:'x',messages:[{role:'user',content:'test'}]}, {},undefined,{onSlotRejected:()=>rejected=true});
  assert.equal(rejected,true);
  assert.equal(seen[0].id_slot,0);
  assert.ok(!('id_slot' in seen[1]));
  assert.deepEqual(seen[0].messages,seen[1].messages);
});
test('persistent exceeds the normal 200-step cap, limits history and keeps complete dialogue on disk',async()=>{
  const a=setup({effort:'persistent',rounds:315});
  let steps=0, concurrent=0, peak=0, maxHistory=0;
  a.lm.chat=async body=>{
    peak=Math.max(peak,++concurrent);
    await new Promise(resolve=>setImmediate(resolve));
    concurrent--;
    steps++;
    maxHistory=Math.max(maxHistory,body.messages.length);
    return {content:steps>620?done:'continue '.repeat(60),t0:0,tFirst:1,tEnd:2,chars:60};
  };
  await a.send('long task');
  assert.equal(steps,626);
  assert.equal(peak,1);
  assert.ok(maxHistory<60);
  assert.match(a.session.ui.at(-1).text,/две проверки/);
  const logs=path.join(data,'sandbox-logs');
  const file=fs.readdirSync(logs).find(f=>f.startsWith(a.session.id));
  const rows=fs.readFileSync(path.join(logs,file),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row=>row.t==='sandbox').length,626);
  assert.ok(a.session.ui.length<610);
});
test('web available only on explicit opt-in, failed check restarts review',async()=>{
  const a=setup({internet:true,effort:'persistent',rounds:3});
  const inputs=mock(a,[call('write',{path:'invalid.json',content:'{' }), done, done, done, done, done]);
  await a.send('validate');
  assert.match(inputs[0].messages[0].content,/web_search/);
  assert.match(a.session.ui.at(-1).text,/не подтверждено/);
  assert.ok(a.session.ui.some(row=>row.text?.includes('invalid.json — Error')));
});
test('full access requires network and bypasses write approval only after opt-in', async()=>{
  assert.throws(()=>settings({scope:'full', internet:false}));
  let approvals=0;
  const a=setup({scope:'full',internet:true,rounds:2},t=>{
    if(t==='approve'){ approvals++; setImmediate(()=>a.stop()); }
  });
  const out=path.join(dir,'full-test.txt');
  const inputs=mock(a,[call('write',{path:out,content:'test'}),call('sh',{cmd:'echo test',bg:true}),done,done]);
  await a.send('test');
  assert.match(inputs[0].messages[0].content,/PowerShell/);
  assert.match(inputs[0].messages[0].content,/computer\(action/);
  assert.equal(approvals,0);
  assert.equal(fs.readFileSync(out,'utf8'),'test');
  assert.ok(a.session.ui.some(i=>i.name==='sh' && i.ok===false));
});
