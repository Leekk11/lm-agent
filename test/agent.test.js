'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { LMStudio, parseInlineCalls, listModels } = require('../src/lmstudio');
const { fit, est, metrics } = require('../src/context');
const web = require('../src/web');
const tools = require('../src/tools');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmagent-test-'));
process.env.LMAGENT_DATA_DIR = dir;
const { Agent } = require('../src/agent');
after(() => { tools.stopShell(); fs.rmSync(dir, { recursive: true, force: true }); });

function agent(config = {}, on = () => {}) {
  const a = new Agent({
    cwd: dir, model: 'test', mode: 'ask', thinking: 'auto', turboTools: 'auto', temperature: .2,
    tools: { shell: true, files: true, web: true, computer: true, artifact: true, subagent: true },
    maxSteps: 5, maxTokens: 4096, ...config
  }, on);
  a.ctxCache.test = 4096;
  return a;
}
function script(a, ...answers) {
  const inputs = [];
  a.lm.chat = async (body, on, signal, opts) => {
    inputs.push(structuredClone(body));
    const reply = answers.shift();
    if (reply instanceof Error) throw reply;
    if (typeof reply === 'function') return reply(body, on, signal);
    assert.ok(reply != null, 'unexpected extra generation');
    const message = typeof reply === 'string' ? { content: reply } : reply;
    return a.lm.read(Response.json({choices:[{ message, finish_reason: 'stop' }]}), on, opts);
  };
  return inputs;
}
const tc = (n,a) => '<tc>' + JSON.stringify({ n, a }) + '</tc>';
const native = (name, args, id = 'tool-id') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('LM Studio v1 selects actual instance and binary effort options', () => {
  const list = listModels([{ type:'embedding' }, { type:'decision' }, {
    type:'llm', key:'Q-a3b', quantization:{name:'Q4'}, max_context_length:131072,
    capabilities:{vision:true,trained_for_tool_use:false,reasoning:{allowed_options:['off','on']}},
    loaded_instances:[{ id:'alias', config:{ context_length:8192, parallel:1 } }]
  }]);
  assert.equal(list.length,1);
  assert.equal(list[0].id,'alias');
  assert.equal(list[0].ctx,8192);
  assert.equal(list[0].tools,false);
  const a=agent({model:'alias'});
  a.models=list;
  a.lm.effortCap.alias=list[0].efforts;
  assert.equal(a.lm.clampEffort('alias','max'),'on');
  assert.equal(a.lm.clampEffort('alias','none'),'off');
  assert.ok(a.turbo());
  a.models[0].tools=true;
  assert.equal(a.turbo(),false);
});

test('auto routes web, code, art and plain chat independently', () => {
  const a=agent();
  assert.deepEqual(a.detectTurnGroups('напиши мне стих'),[]);
  assert.deepEqual(a.detectTurnGroups('открой сайт https://example.org'),['web']);
  assert.deepEqual(a.detectTurnGroups('найди в файле код'),['shell','files']);
  assert.deepEqual(a.detectTurnGroups('сделай игру'),['artifact']);
  assert.deepEqual(a.detectTurnGroups('новости сегодня'),['web']);
  a.session.messages.push({role:'user',content:'x'});
  a.session.lastGroups=['computer','shell'];
  assert.deepEqual(a.detectTurnGroups('новости сегодня'),['web']);
  assert.deepEqual(a.detectTurnGroups('продолжай'),['shell','computer']);
});

test('disabled and out-of-scope tools cannot run, including for a subagent', async () => {
  const a=agent({ mode:'auto' });
  let calls=0;
  a.prepare=()=>{ calls++; throw Error('unexpected'); };
  script(a,tc('sh',{cmd:'bad'}),'done');
  await a.send('Найди в интернете');
  assert.equal(calls,0);
  assert.ok(a.session.ui.some(i=>i.ok===false));
  const inputs=script(a,tc('write',{path:'p',content:'x'}),'done');
  await a.runSubagent({task:'test',tools:['web']},new AbortController().signal,'parent');
  assert.match(inputs[1].messages.at(-1).content,/not enabled/);
  assert.equal(calls,0);
});

test('turbo results stay associated with request; long reasoning and logs leave active history', async () => {
  const a=agent({prefillProfile:'balanced'});
  const inputs=script(a,{content:tc('read',{path:'sample.txt'}),reasoning_content:'a'.repeat(6000)},'answer');
  fs.writeFileSync(path.join(dir,'sample.txt'),('x'.repeat(90)+'\n').repeat(80));
  await a.send('прочитай файл sample.txt');
  assert.equal(inputs.length,2);
  assert.equal(inputs[0].messages[0].content,inputs[1].messages[0].content);
  assert.equal(inputs[1].messages[2].reasoning_content,undefined);
  assert.ok(inputs[1].messages.at(-1).content.startsWith('[read]'));
  assert.equal(a.session.messages.length,2);
  assert.ok(a.session.messages[1].content.includes('answer'));
  assert.ok(a.session.ui.some(it=>it.t==='tool'&&it.ok));
  assert.ok(inputs[1].max_tokens < inputs[0].max_tokens);
});

test('a malformed batch executes nothing and gets one corrective attempt', async () => {
  assert.equal(parseInlineCalls(tc('read',{path:'</tc>'})).calls.length,1);
  const a=agent({mode:'auto'});
  const invalid=tc('write',{path:'bad',content:'bad'})+'<tc>{"n":"read"';
  const inputs=script(a,invalid,invalid);
  await a.send('файл');
  assert.equal(inputs.length,2);
  assert.equal(fs.existsSync(path.join(dir,'bad')),false);
  assert.equal(a.session.ui.at(-1).t,'error');
  assert.equal(a.busy,false);
});

test('a declined batch stops subsequent calls and pairs all native results', async () => {
  const a=agent({turboTools:false},(event,data)=>{
    if (event==='approve') a.approve(data.id,'no');
  });
  const inputs=script(a,{content:'',tool_calls:[native('write',{path:'new',content:'hi'}),native('read',{path:'sample.txt'},'second')]});
  await a.send('создай файл');
  assert.equal(inputs.length,1);
  assert.equal(a.approval,null);
  assert.equal(a.session.ui.filter(x=>x.t==='tool').length,1);
  assert.equal(a.session.messages.filter(x=>x.role==='tool').length,2);
  assert.equal(fs.existsSync(path.join(dir,'new')),false);
});

test('repeating calls, including errors, terminate before step limit', async () => {
  const a=agent();
  const inputs=script(a,...Array(5).fill(tc('read',{path:'absent'})));
  await a.send('проверь файл');
  assert.equal(inputs.length,3);
  assert.equal(a.busy,false);
  assert.match(a.session.ui.at(-1).text,/ошибку/);
});

test('stop while awaiting approval releases the agent and keeps native history valid', async () => {
  const a=agent({turboTools:false},event=>{ if(event==='approve') a.stop(); });
  script(a,{content:'',tool_calls:[native('sh',{cmd:'noop'})]});
  await a.send('команда');
  assert.equal(a.busy,false);
  assert.equal(a.pending.size,0);
  assert.equal(a.session.messages.filter(x=>x.role==='tool').length,1);
});

test('pressure trimming protects the request, recent results and valid call groups', () => {
  const request = {role:'user', content:'DO THIS',_request:true};
  const ms = [
    {role:'user',content:'x'.repeat(5000)},{role:'assistant',content:'y'.repeat(3000)}, request,
    {role:'assistant',content:tc('read',{path:'1'})},{role:'user',content:'[read]: '+'L'.repeat(6000),_result:true},
    {role:'assistant',content:'',tool_calls:[native('read',{path:'2'})]},
    {role:'tool',tool_call_id:'tool-id',content:'K'.repeat(3500)}
  ];
  assert.ok(fit(ms,500));
  assert.equal(ms[0],request);
  assert.equal(ms.at(-2).tool_calls[0].id, ms.at(-1).tool_call_id);
  assert.ok(est(ms)<500);
  assert.ok(est([{role:'user',content:[{type:'image_url',image_url:{url:'x'.repeat(600000)}}]}])<1000);
  const old=structuredClone(ms);
  assert.equal(fit(ms,4000),false);
  assert.deepEqual(old,ms);
});

test('overflow retry still collapses the correct turn', async () => {
  const a=agent();
  a.session.messages.push({role:'user',content:'z'.repeat(2000)},{role:'assistant',content:'old'});
  const inputs=script(a,Object.assign(Error('context'),{context:true}),'ok');
  await a.send('current request',[],[{name:'test',text:'foo'}]);
  assert.equal(inputs.length,2);
  assert.equal(a.session.messages.at(-2).content,'current request\n[Attached files: test]');
  assert.equal(a.session.messages.at(-1).content,'ok');
});

test('SSE handles Unicode and tags split across chunks and the final line without LF', async () => {
  const stream=['<thi','nk>abcd</think>','вот','<t','c>{"n":"read","a":{"path":"файл"}}</tc>'];
  const raw=stream.map(content=>'data: '+JSON.stringify({choices:[{delta:{content}}]})+'\r\n\r\n').join('')+'data: [DONE]';
  const bytes=Buffer.from(raw);
  const body=new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}});
  const res=new Response(body,{headers:{'content-type':'text/event-stream'}});
  let text='';
  const r=await new LMStudio().read(res,{text:d=>text+=d},{turboFilter:true});
  assert.equal(text,'вот');
  assert.equal(r.reasoning,'abcd');
  assert.equal(JSON.parse(r.calls[0].args).path,'файл');
});
test('a broken stream cannot trigger a tool', async () => {
  const value=JSON.stringify({choices:[{delta:{content:tc('write',{path:'a',content:'x'})}}]});
  await assert.rejects(new LMStudio().read(new Response('data: '+value,{headers:{'content-type':'text/event-stream'}}),{},{turboFilter:true}),/оборвался/);
});
test('TTFT includes headers, retry is bounded, idle timeout releases slot', async () => {
  let n=0, stalled=false;
  const server=http.createServer((req,res)=>{
    req.resume();
    if(stalled) return;
    if(n++===0) {res.writeHead(400);res.end('reasoning unsupported. Supported settings: "off", "on".');return;}
    setTimeout(()=>res.end(JSON.stringify({choices:[{message:{content:'ok'}}]})),60);
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const lm=new LMStudio(()=>'http://127.0.0.1:'+server.address().port);
    const input={model:'x',messages:[],reasoning_effort:'none'};
    const r=await lm.chat(input);
    assert.equal(n,2);
    assert.ok(r.tFirst-r.t0>=50);
    assert.equal(metrics(r,123).ppTps,null);
    assert.equal(lm.clampEffort('x','high'),'on');
    stalled=true;
    await assert.rejects(lm.chat(input,{},null,{timeoutMs:70}),/долго/);
    assert.equal(lm.inFlight,false);
  } finally {server.close();server.closeAllConnections();}
});
test('web ranking deduplicates results, filters unrelated and private URLs', () => {
  const rss='<rss><item><title><![CDATA[LM Studio Docs]]></title><link>https://lmstudio.ai/docs?utm_source=a</link><description>API &amp; examples</description></item></rss>';
  const items=web.parseRSS(rss);
  const rows=web.rank([...items,...items,{title:'Gemini',url:'https://example.com'},{title:'LM Studio',url:'http://127.0.0.1'}],'LM Studio docs');
  assert.equal(rows.length,1);
  assert.equal(rows[0].snippet,'API & examples');
  assert.equal(rows[0].url,'https://lmstudio.ai/docs');
  assert.equal(web.rank(items,'site:example.org docs').length,0);
  assert.throws(()=>web.publicUrl('http://[::1]/'));
  assert.throws(()=>web.publicUrl('http://[::ffff:7f00:1]/'));
  assert.throws(()=>web.publicUrl('http://user:password@example.org'));
  assert.throws(()=>web.publicUrl('file:///test'));
  assert.equal(web.isPublic('192.168.10.1'),false);
  assert.equal(web.isPublic('8.8.8.8'),true);
  assert.deepEqual(web.parseMwmbl('[{"title":[{"value":"sample"}],"extract":[],"url":"https://sample.org"}]')[0].title,'sample');
});
test('web text keeps relevant relative links and strips navigation and scripts', () => {
  const html='<head><title>Doc</title></head><nav>Menu</nav><main><h1>Page</h1><a href="/abc">Link</a><script>hidden</script></main>';
  const t=web.htmlToText(html,'https://sample.org/x');
  assert.match(t,/Doc\n# Page/);
  assert.match(t,/https:\/\/sample.org\/abc/);
  assert.doesNotMatch(t,/Menu|hidden/);
});
test('direct /search works without a model, caches and stores clickable sources', async t => {
  const f=t.mock.method(global,'fetch',async url=>{
    if(url.includes('bing.com')) return new Response('unavailable',{status:503});
    return Response.json([1,2,3].map(n=>({url:'https://example.org/'+n,title:[{value:'Fixture '+n}]})));
  });
  const a=agent({model:''});
  await a.send('/search fixture');
  await a.send('/search fixture');
  assert.equal(f.mock.callCount(),2);
  assert.equal(a.session.ui.at(-1).sources.length,2);
  assert.match(a.session.ui.at(-1).out,/кэша/);
  assert.equal(a.busy,false);
  a.load(a.session.id);
  assert.ok(a.session.sources[0].url);
});
test('Windows shell handles Cyrillic and failed commands', {skip: process.platform!=='win32'}, async () => {
  assert.equal(await tools.sh(dir,{cmd:'Write-Output "Привет"',timeout:6}),'Привет');
  assert.match(await tools.sh(dir,{cmd:'throw "ошибка"',timeout:6}),/exit 1[\s\S]*ошибка/);
});

test('explicit search preloads evidence and never invents an answer after an outage', async t => {
  const mock=t.mock.method(global,'fetch',async url=>{
    if(url.includes('bing.com')) return new Response('unavailable',{status:503});
    return Response.json([1,2,3].map(n=>({url:'https://test'+n+'.org/'+n,title:[{value:'Search topic'}]})));
  });
  const a=agent();
  const inputs=script(a,'answer');
  await a.send('Найди в интернете Search topic. Ответь кратко.');
  assert.equal(inputs.length,1);
  assert.match(inputs[0].messages.at(-1).content,/https:\/\/test1.org/);
  mock.mock.mockImplementation(async ()=>new Response('',{status:503}));
  await a.send('Найди в интернете NoSuchTopic');
  assert.equal(inputs.length,1);
  assert.equal(a.session.ui.at(-1).ok,false);
});

test('read uses actual pagination, small windows and literal case-insensitive search', async () => {
  const a=agent();
  fs.writeFileSync(path.join(dir,'large.txt'),Array.from({length:60},(_,i)=>'Заголовок '+i+' '+ 'd'.repeat(450)).join('\r\n'));
  const r=await a.prepare('read',{path:'large.txt'}).run();
  assert.match(r.text,/more: from=4 of 60/);
  const match=await a.prepare('read',{path:'large.txt',find:'заголовок 39'}).run();
  assert.match(match.text,/^40\tЗаголовок 39/);
  const c=agent({prefillProfile:'balanced'});
  assert.ok(c.profile().readChars > a.profile().readChars);
});

test('vision is checked before sending user attachments', async () => {
  const a=agent();
  a.models=[{id:'test',vision:false}];
  const inputs=script(a);
  await a.send('что здесь?', ['data:image/png;base64,abc']);
  assert.equal(inputs.length,0);
  assert.match(a.session.ui.at(-1).text,/зрения/);
  assert.deepEqual(a.detectTurnGroups('скриншот'),[]);
});

test('retry without thinking once and do not send hidden reasoning on the next turn', async () => {
  const a=agent();
  const inputs=script(a,{content:'',reasoning_content:'waiting'},{content:'ok',reasoning_content:'secret'},'ok');
  await a.send('обоснуй ответ');
  assert.equal(inputs[0].reasoning_effort,'low');
  assert.equal(inputs[1].reasoning_effort,'none');
  await a.send('Привет');
  assert.equal(inputs[2].messages.some(x=>x.reasoning_content),false);
  assert.equal(inputs[2].reasoning_effort,'none');
});

test('a native batch always puts tool results before images', async () => {
  const a=agent({turboTools:false});
  a.prepare=()=>({run:async()=>({text:'ok',image:'data:image/jpeg;base64,abc'})});
  const inputs=script(a,{content:'',tool_calls:[native('computer',{action:'screenshot'},'a'),native('computer',{action:'screenshot'},'b')]},'ok');
  await a.send('скриншот');
  assert.deepEqual(inputs[1].messages.map(m=>m.role),['system','user','assistant','tool','tool','user']);
  assert.equal(inputs[1].messages.at(-1).content.length,2);
});
test('warmup does not start an unloaded model or retain the slot after cancellation', async t => {
  const a=agent({warmup:true});
  a.models=[{id:'test',loaded:false}];
  const f=t.mock.method(global,'fetch',async (_, {signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  assert.equal(await a.warmup(),false);
  assert.equal(f.mock.callCount(),0);
  a.models[0].loaded=true;
  const warming=a.warmup();
  await a.lm.cancelWarmup();
  assert.equal(await warming,false);
  assert.equal(f.mock.callCount(),1);
  assert.equal(a.lm.inFlight,false);
});

test('user commands cannot delete the artifact root with an empty session id', () => {
  const a=agent();
  assert.throws(()=>a.remove(''),/ID/);
  assert.throws(()=>a.remove('../'),/ID/);
  assert.ok(fs.existsSync(path.join(dir,'artifacts')));
});

test('code samples are not executable turbo calls', () => {
  const block = '```json\n' + tc('write',{path:'bad',content:'x'}) + '\n```';
  assert.equal(parseInlineCalls(block).calls.length,0);
  assert.equal(parseInlineCalls('`'+tc('sh',{cmd:'bad'})+'`').calls.length,0);
});

test('fetch batches run concurrently and preserve output order', async () => {
  const a=agent();
  let active=0, peak=0;
  a.prepare=(_,args)=>({run:async()=>{
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,args.url==='page1'?30:5));
    active--;
    return {text:args.url};
  }});
  const inputs=script(a,tc('fetch',{url:'page1'})+tc('fetch',{url:'page2'}),'ok');
  await a.send('Найди ссылку');
  assert.equal(peak,2);
  assert.equal(inputs[1].messages.at(-1).content,'[fetch]: page1\n[fetch]: page2');
});

test('interrupted checkpoints are restored before accepting the next request', () => {
  const a=agent();
  a.session.messages=[{role:'user',content:'test'},{role:'assistant',content:'',tool_calls:[native('read',{path:'demo'})]}];
  a.save();
  a.load(a.session.id);
  assert.equal(a.session.messages.at(-2).tool_call_id,'tool-id');
  assert.equal(a.session.messages.at(-1).role,'assistant');
  assert.equal(a.session.ui.at(-1).t,'note');
});

test('v0 fallback keeps instance context separate from catalog maximum', async t => {
  t.mock.method(global,'fetch',async url=>{
    if(url.endsWith('/api/v1/models')) return new Response('',{status:404});
    return Response.json({data:[{type:'embeddings',id:'skip'},{type:'vlm',id:'vision',max_context_length:99999,state:'not-loaded'}]});
  });
  const lm=new LMStudio();
  const models=await lm.models();
  assert.equal(models.length,1);
  assert.equal(models[0].ctx,null);
  assert.equal(models[0].vision,true);
});

test('small model budget leaves room for generation and declines excessive prompts', async () => {
  const a=agent();
  a.ctxCache.test=1024;
  const inputs=script(a,'ok');
  await a.send('привет');
  assert.ok(inputs[0].max_tokens < 1024);
  await a.send('X'.repeat(8000));
  assert.equal(inputs.length,1);
  assert.match(a.session.ui.at(-1).text,/окно/);
  assert.equal(a.busy,false);
});

test('prefill gets its own deadline, generation still detects stalls', async () => {
  const { prefillTimeout } = require('../src/lmstudio');
  assert.equal(prefillTimeout(50), 180000);
  assert.ok(prefillTimeout(4000) > 10 * 60000);
  assert.ok(prefillTimeout(100000) <= 30 * 60000);
  let stop = false;
  const server = http.createServer((req, res) => {
    req.resume();
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
      if (!stop) res.end('data: [DONE]\n\n');
    }, 140);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const lm = new LMStudio(() => 'http://127.0.0.1:' + server.address().port);
    const input = { model:'test', messages:[] };
    const limits = { timeoutMs:60, firstTokenTimeoutMs:1600 };
    assert.equal((await lm.chat(input, {}, null, limits)).content, 'OK');
    stop = true;
    await assert.rejects(lm.chat(input, {}, null, limits), /Поток ответа/);
    const ac = new AbortController();
    const waiting = lm.chat(input, {}, ac.signal, limits);
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(waiting, { name:'AbortError' });
    assert.equal(lm.inFlight, false);
  } finally { server.close(); server.closeAllConnections(); }
});

test('fast preview retains hidden lines for read and releases uploads after turn', async () => {
  const a = agent({ prefillProfile:'fast' });
  a.models = [{ id:'test', bytes:os.totalmem() * 2 }];
  a.ctxCache.test = 32000;
  const lines = Array.from({length:500}, (_, i) => 'Entry ' + i + ': sample sample sample');
  lines[240] = 'hidden marker 728';
  const file = { name:'sample.md', text:lines.join('\n') };
  const prompts = script(a, tc('read', { path:'@file:1', from:241, to:241 }), '728');
  await a.send('Проверь номер в отчёте.', [], [file]);
  const first = prompts[0].messages.at(-1).content;
  assert.ok(first.length < 1500);
  assert.match(first, /@file:1/);
  assert.match(first, /lines="500"/);
  assert.match(first, /file ending[\s\S]*Entry 499/);
  assert.doesNotMatch(first, /hidden marker/);
  assert.match(prompts[1].messages.at(-1).content, /hidden marker 728/);
  assert.equal(a.uploads.size, 0);
  await assert.rejects(a.prepare('read',{path:'@file:1'}).run(), /unavailable/);
  assert.throws(() => a.prepare('edit',{path:'@file:1'}), /read-only/);
});

test('normal profile and tool-free chat keep the complete attachment when it fits', async () => {
  for (const c of [{ prefillProfile:'balanced' }, { prefillProfile:'fast', toolPreset:'chat' }]) {
    const a=agent(c);
    a.ctxCache.test=32000;
    const full='record '.repeat(2050);
    const inputs=script(a,'ok');
    await a.send('Check',[],[{name:'notes.md',text:full}]);
    assert.ok(inputs[0].messages.at(-1).content.includes(full));
    assert.equal(a.uploads.size,0);
  }
});

function largeModel(config) {
  const a = agent({ prefillProfile:'fast', ...config });
  a.models = [{ id:'test', bytes:os.totalmem() * 2, loaded:true }];
  a.ctxCache.test = 32768;
  return a;
}

function report() {
  return { name:'report.md', text:Array.from({ length:133 }, (_, i) =>
    `record-${i + 1} ${'a'.repeat(96)}`).join('\n') };
}

test('whole attachment fits one turn without a background generation in fast mode', async () => {
  const a = largeModel({warmup:true});
  const file = report();
  let scheduled = 0;
  a.schedulePostTurnWarmup = () => scheduled++;
  const prompts = script(a, 'ok');
  await a.send('Прочитай весь файл целиком.', [], [file]);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].messages.at(-1).content.includes(file.text));
  assert.equal(scheduled, 0);
  assert.equal(a.session.messages.length, 2);
  assert.equal(a.session.ui.at(-1).text, 'ok');
});

test('a 133-line upload requested in one read returns all lines, without a pagination loop', async () => {
  const a = largeModel();
  const file = report();
  const prompts = script(a, tc('read', { path:'@file:1', from:1, to:133 }), 'ok');
  await a.send('Проверь отчёт.', [], [file]);
  assert.equal(prompts.length, 2);
  const result = prompts[1].messages.at(-1).content;
  assert.ok(result.includes(file.text));
  assert.doesNotMatch(result, /more:/);
  assert.deepEqual(prompts[1].messages.slice(0,2), prompts[0].messages);
  assert.equal(a.session.ui.filter(t => t.t === 'tool').length, 1);
});

test('a specific line range is included immediately in the first prompt', async () => {
  const a = largeModel();
  const prompts = script(a,'ok');
  await a.send('Проверь строки 70–72.', [], [report()]);
  const first = prompts[0].messages.at(-1).content;
  assert.match(first,/\[lines 70-72\][\s\S]*record-70 [\s\S]*record-72 /);
  assert.doesNotMatch(first,/record-69 |record-73 /);
  assert.ok(first.length < 800);
  assert.equal(prompts.length,1);
});

test('overlapping attachment reads share rows within and across batches, turbo and native', async () => {
  for (const turboTools of [true,false]) {
    const a = largeModel({turboTools});
    const batch = (...ranges) => {
      const args = ranges.map(([from,to]) => ({path:'@file:1',from,to}));
      return turboTools ? args.map(v=>tc('read',v)).join('') :
        { content:'', tool_calls:args.map((v,i)=>native('read',v,'call-'+i)) };
    };
    const prompts = script(a, batch([1,60],[48,80],[50,70]), batch([52,133]), 'ok');
    await a.send('Проверь отчёт.', [], [report()]);
    assert.equal(prompts.length, 3);
    const results = prompts[2].messages.slice(2).filter(m=>m.role!=='assistant');
    assert.equal(results.length, turboTools ? 2 : 4);
    const text = results.map(m=>m.content).join('\n');
    assert.deepEqual(text.match(/record-\d+/g),Array.from({length:133},(_,i)=>'record-'+(i+1)));
    assert.match(text,/already in context/);
    assert.equal(a.session.ui.at(-1).text,'ok');
  }
});

test('small windows still page oversized uploads and preserve every character of long lines', async () => {
  const a = agent();
  const file = report();
  const prompts = script(a,tc('read',{path:'@file:1'}),'ok');
  await a.send('Прочитай весь файл.', [], [file]);
  assert.match(prompts[0].messages.at(-1).content, /<preview/);
  const result = prompts[1].messages.at(-1).content;
  const last = Number(result.match(/lines 1-(\d+)\/133/)[1]);
  assert.ok(last > 1 && last < 133);
  assert.ok(result.includes('more: from='+(last+1)));
  const source = '🟩Я'.repeat(4000);
  a.uploads.set('@file:1',source);
  let args = {path:'@file:1',from:1,to:1}, got = '';
  for (let i=0; i<30; i++) {
    const {text} = await a.prepare('read',args).run();
    const more = /\n\[more: start=(\d+) of \d+\]$/.exec(text);
    const chunk = more ? text.slice(0,more.index) : text;
    assert.ok(chunk.length && chunk.isWellFormed());
    got += chunk;
    if (!more) break;
    args = {path:'@file:1',start:Number(more[1])};
  }
  assert.equal(got,source);
});

test('an explicit disk range can exceed 1800 chars, without caching a changed file', async () => {
  const a = largeModel();
  const file = report();
  const p = path.join(dir,'live.txt');
  fs.writeFileSync(p,file.text);
  const args = {path:p,from:1,to:133};
  assert.match((await a.prepare('read',args).run()).text,/133\trecord-133/);
  fs.writeFileSync(p,'changed');
  assert.equal((await a.prepare('read',args).run()).text,'1\tchanged');
});

test('fast mode sends an identical long disk result once per turn, turbo and native', async () => {
  const file = path.join(dir,'repeated.txt');
  fs.writeFileSync(file,report().text);
  for (const turboTools of [true,false]) {
    const a = largeModel({ turboTools });
    const args = { path:file, from:1, to:60 };
    const read = id => turboTools ? tc('read',args) : {content:'',tool_calls:[native('read',args,id)]};
    const prompts = script(a,read('a'),read('b'),'done',read('c'),'done');
    await a.send('Проверь файл.');
    assert.match(prompts[1].messages.at(-1).content,/60\trecord-60/);
    assert.deepEqual(prompts[2].messages.slice(0,-2),prompts[1].messages);
    assert.match(prompts[2].messages.at(-1).content,/already in context/);
    if (!turboTools) assert.equal(prompts[2].messages.at(-1).tool_call_id,'b');
    await a.send('Проверь файл снова.');
    assert.match(prompts[4].messages.at(-1).content,/60\trecord-60/);
  }
});

test('disk reads detect external edits inside and outside the requested range', async () => {
  const file = path.join(dir,'external.txt');
  const original = report().text;
  fs.writeFileSync(file,original);
  const a = largeModel();
  const read = tc('read',{path:file,from:1,to:10});
  const editThenRead = n => async (body,on) => {
    fs.writeFileSync(file,original.replace('record-'+n+' ','edited-'+n+' '));
    return a.lm.read(Response.json({choices:[{message:{content:read},finish_reason:'stop'}]}),on,{turboFilter:true});
  };
  const prompts = script(a,read,editThenRead(130),editThenRead(3),'done');
  await a.send('Проверь файл.');
  assert.match(prompts[2].messages.at(-1).content,/3\trecord-3/);
  assert.match(prompts[3].messages.at(-1).content,/3\tedited-3/);
});

test('disk results survive a repeated read after a write, failed shell or context trim', async t => {
  const file = path.join(dir,'refresh.txt');
  const text = report().text;
  fs.writeFileSync(file,text);
  const read = tc('read',{path:file,from:1,to:60});
  t.mock.method(tools,'sh',async ()=>'exit 1');
  for (const action of [tc('write',{path:file,content:text}),tc('sh',{cmd:'mock'})]) {
    const a = largeModel({mode:'auto'});
    const prompts = script(a,read+action+read,'done');
    await a.send('Проверь файл.');
    assert.equal(prompts[1].messages.at(-1).content.match(/60\trecord-60/g)?.length,2);
  }
  const a = largeModel();
  const prompts = script(a,read,tc('read',{path:file,from:1,to:5}),Object.assign(Error('context'),{context:true}),read,'done');
  await a.send('Проверь файл.');
  assert.doesNotMatch(prompts[3].messages.find(m=>m.role==='user' && m.content.startsWith('[read]')).content,/30\trecord-30/);
  assert.match(prompts[4].messages.at(-1).content,/30\trecord-30/);
});

test('short results and balanced disk reads are always included', async () => {
  const file = path.join(dir,'short.txt');
  fs.writeFileSync(file,report().text);
  for (const [prefillProfile,to] of [['fast',1],['balanced',12]]) {
    const a = largeModel({prefillProfile});
    const read = tc('read',{path:file,to});
    const prompts = script(a,read,read,'done');
    await a.send('Проверь файл.');
    assert.equal(prompts[1].messages.at(-1).content,prompts[2].messages.at(-1).content);
  }
});

test('Qwen4 fast keeps literal turbo examples, history and effort stable across tool steps', async () => {
  const steps = [];
  const a = agent({thinking:'high',moeFastSteps:true,forgetSteps:false}, (e,v) => { if (e==='step') steps.push(v); });
  a.models = [{id:'test', arch:'qwen4exp', tools:false}];
  a.ctxCache.test = 32768;
  fs.writeFileSync(path.join(dir,'chain.txt'),'first\nsecond');
  const long = 'a'.repeat(5300);
  const call = ' ' + tc('read',{path:'chain.txt',to:1}) + '\n';
  const inputs = script(a,{content:call,reasoning_content:long},tc('read',{path:'chain.txt',from:2}),'ok');
  await a.send('Проверь файл chain.txt');
  assert.equal(inputs.length,3);
  assert.ok(inputs[0].messages[0].content.includes('<tc>{"n":"read"'));
  assert.equal(inputs[1].messages[2].content,call);
  assert.equal(inputs[1].messages[2].reasoning_content,long);
  for (let i=1;i<inputs.length;i++) {
    assert.deepEqual(inputs[i].messages.slice(0,-2),inputs[i-1].messages);
    assert.equal(inputs[i].reasoning_effort,'high');
    assert.equal(steps[i].addedEst,est(inputs[i].messages.at(-1)));
  }
  assert.equal(steps[0].addedEst,null);
  assert.ok(!a.session.messages.some(m=>m.reasoning_content));
});

test('after a Qwen4 fallback, tool results do not switch effort back mid-turn', async () => {
  const a = agent({thinking:'high'});
  a.models = [{id:'test',key:'qwen4-35b-a3b'}];
  const inputs = script(a,{content:'',reasoning_content:'waiting'},tc('read',{path:'not-there.txt'}),'ok');
  await a.send('Проверь файл.');
  assert.deepEqual(inputs.map(i=>i.reasoning_effort),['high','none','none']);
  assert.equal(a.effortForBody(1),'high');
});

test('model refresh keeps effort values learned from chat until a server reset', async t => {
  const lm = new LMStudio();
  t.mock.method(global,'fetch',async()=>Response.json({models:[{type:'llm',key:'x',
    capabilities:{reasoning:{allowed_options:['off','on']}}}]}));
  await lm.models();
  assert.equal(lm.clampEffort('x','off'),'off');
  assert.equal(lm._nextEffortOnError('x','off','reasoning_effort: supported values: none, low, high.').effort,'none');
  await lm.models();
  assert.equal(lm.clampEffort('x','off'),'none');
  lm.reset();
  await lm.models();
  assert.equal(lm.clampEffort('x','off'),'off');
});

test('LMStudio forwards Bearer apiKey on models and chat and reads llama.cpp v1 metadata', async t => {
  const seen = [];
  const lm = new LMStudio(() => 'https://remote.example/v1', () => 'sk-test-key');
  t.mock.method(global, 'fetch', async (url, init = {}) => {
    seen.push({ url: String(url), auth: init.headers?.authorization || init.headers?.Authorization });
    if (String(url).endsWith('/v1/models')) {
      return Response.json({
        data: [{ id: 'qwen4-35b-a3b-iq3_xxs', meta: { n_ctx: 8192, n_ctx_train: 1048576, ftype: 'IQ3_XXS' } }]
      });
    }
    if (String(url).endsWith('/v1/chat/completions')) {
      return Response.json({ choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }] });
    }
    return new Response('not found', { status: 404 });
  });
  const list = await lm.models();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'qwen4-35b-a3b-iq3_xxs');
  assert.equal(list[0].loaded, true);
  assert.equal(list[0].ctx, 8192);
  assert.equal(list[0].quant, 'IQ3_XXS');
  const res = await lm.chat({ model: 'qwen4-35b-a3b-iq3_xxs', messages: [{ role: 'user', content: 'ping' }], temperature: 0 });
  assert.equal(res.content, 'pong');
  assert.ok(seen.length >= 2);
  assert.ok(seen.every(s => s.auth === 'Bearer sk-test-key'));
});

test('model-only efforts infer Muse Glimmer levels, parse Expected one of, and snap config', async t => {
  const { inferModelEfforts } = require('../src/lmstudio');
  assert.deepEqual(inferModelEfforts('muse-glimmer-1.5-30b', ''), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(inferModelEfforts('qwen4-35b-a3b', ''), ['off', 'low', 'high', 'xhigh']);
  assert.deepEqual(inferModelEfforts('mistral-5-nano', ''), ['low', 'high', 'max']);

  const events = [];
  const a = agent({ model: 'muse-glimmer-1.5-30b', thinking: 'on' }, (type, data) => events.push({ type, data }));
  t.mock.method(global, 'fetch', async url => {
    if (String(url).endsWith('/v1/models')) {
      return Response.json({
        data: [{ id: 'muse-glimmer-1.5-30b', owned_by: 'llamacpp', architecture: { input_modalities: ['text', 'image'] }, meta: { n_ctx: 131072 } }]
      });
    }
    return new Response('not found', { status: 404 });
  });
  a.models = await a.lm.models();
  assert.equal(a.models[0].vision, true);
  assert.equal(a.models[0].tools, true);
  assert.deepEqual(a.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(a.snapThinkingToModel(), true);
  assert.equal(a.config.thinking, 'medium');
  assert.equal(a.offEffort(), 'low');
  assert.equal(a.lm.clampEffort('muse-glimmer-1.5-30b', 'off'), 'low');
  assert.equal(a.lm.clampEffort('muse-glimmer-1.5-30b', 'max'), 'xhigh');

  // Verify "Expected one of: ..." parser and live model cap update
  const a2 = agent({ model: 'custom-model', thinking: 'max' }, (type, data) => events.push({ type, data }));
  a2.models = [{ id: 'custom-model' }];
  const nxt = a2.lm._nextEffortOnError('custom-model', 'max', 'Unsupported reasoning_effort: max. Expected one of: low, medium, high, xhigh.');
  assert.equal(nxt.retry, true);
  assert.equal(nxt.effort, 'xhigh');
  assert.deepEqual(a2.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(a2.config.thinking, 'xhigh');
});

test('Blender tasks route to blender tool instead of File Explorer computer-use', () => {
  const a = agent({ tools: { shell: true, files: true, web: true, computer: true, blender: true, artifact: true, subagent: true } });
  const groups = a.detectTurnGroups('сделай 3d сцену яблока в блендере и отрендери');
  assert.ok(groups.includes('blender'));
  assert.ok(groups.includes('files'));
  assert.ok(groups.includes('shell'));
  assert.equal(groups.includes('computer'), false);
  const sys = JSON.parse(a.system(groups, true));
  assert.match(sys.routing, /NEVER use computer to open File Explorer/i);
  assert.match(sys.blender, /blender/i);
});

test('Blender tool runs info, headless bpy script, and visual render preview', { skip: !tools.BLENDER_EXE }, async () => {
  const a = agent({ tools: { shell: true, files: true, blender: true }, mode: 'auto' });
  const info = await a.prepare('blender', { action: 'info' }).run();
  assert.match(info.text, /Blender\s+\d+\.\d+/i);

  const blendOut = path.join(dir, 'test_cube.blend');
  const script = `import bpy\nbpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(blendOut)})\nprint("SAVED_OK")\n`;
  const runRes = await a.prepare('blender', { action: 'run', script }).run();
  assert.match(runRes.text, /SAVED_OK/);
  assert.ok(fs.existsSync(blendOut));

  const renderOut = path.join(dir, 'test_cube.jpg');
  const renRes = await a.prepare('blender', { action: 'render', blend: blendOut, out: renderOut, width: 320, height: 180, samples: 4 }).run();
  assert.ok(fs.existsSync(renderOut));
  assert.match(renRes.image || '', /^data:image\/jpeg;base64,/);
});
