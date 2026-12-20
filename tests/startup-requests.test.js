import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const load=async file=>import('data:text/javascript;base64,'+Buffer.from(ts.transpileModule(readFileSync(new URL(file,import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText).toString('base64'));
const {createStartupRequests,homeReads,REPLAYABLE,STARTUP_STORAGE_KEY,MAX_REPLAYED,SESSION_READS}=await load('../src/startup-requests.ts');
const {api,connectStartupRequests}=await load('../src/api.ts');
const page=readFileSync(new URL('../index.html',import.meta.url),'utf8');

function memory(initial={}){
  const values=new Map(Object.entries(initial));
  return {values,getItem:key=>values.get(key)??null,setItem:(key,value)=>{values.set(key,String(value));},removeItem:key=>{values.delete(key);},key:index=>[...values.keys()][index]??null,get length(){return values.size;}};
}

test('an answer asked for ahead of time is handed over once, only while fresh, and never after a change',()=>{
  let clock=1_000;
  const status=Promise.resolve(new Response('{}')),settings=Promise.resolve(new Response('{}'));
  const early={at:clock,requests:{'/auth/status':status,'/settings':settings}};
  let startup=createStartupRequests({early,storage:()=>memory(),now:()=>clock});
  assert.equal(startup.take('/library/state'),undefined,'nothing was asked for this path');
  assert.equal(startup.take('/auth/status'),status);
  assert.equal(startup.take('/auth/status'),undefined,'the second reader asks the server itself');
  startup.note('/remote/state','POST');
  assert.equal(startup.take('/settings'),settings,'the remote heartbeat changes nothing these reads return');

  startup=createStartupRequests({early,storage:()=>memory(),now:()=>clock});
  startup.note('/settings','GET');
  startup.note('/auth/login','POST');
  assert.equal(startup.take('/auth/status'),undefined,'signing in retires what was read before it');
  assert.equal(startup.take('/settings'),undefined);

  startup=createStartupRequests({early,storage:()=>memory(),now:()=>clock});
  clock+=30_001;
  assert.equal(startup.take('/auth/status'),undefined,'an old answer is not used long after the page opened');
  clock-=30_001;
  assert.equal(startup.take('/settings'),undefined,'and stays retired');

  assert.equal(createStartupRequests({storage:()=>memory()}).take('/auth/status'),undefined,'a page without the start-up script simply asks as before');
});

test('a signed-in visit remembers its start-up reads for the next one, and signing out forgets them',()=>{
  const storage=memory();let writes=0;
  const counted={...storage,setItem:(key,value)=>{writes++;storage.setItem(key,value);},removeItem:key=>{writes++;storage.removeItem(key);}};
  const startup=createStartupRequests({storage:()=>counted});
  const rows=['/catalog?connectionId=live%3A1&kind=live&categoryId=12&limit=18','/youtube/yt-1/feed','/catalog?connectionId=live%3A1&kind=live&categoryId=12&limit=18',
    '/catalog?connectionId=a&kind=live&refresh=1','/catalog?connectionId=a&q=<script>','/media/art/1','//evil.test/catalog?x=1','/auth/status','/connections/abc'];
  startup.remember(rows);
  assert.deepEqual(JSON.parse(storage.getItem(STARTUP_STORAGE_KEY)),{paths:[...SESSION_READS,rows[0],rows[1]]},'only plain reads, once each: no forced refresh, nothing outside the known list');
  startup.remember(rows);assert.equal(writes,1,'unchanged reads are not written again');
  startup.remember(Array.from({length:40},(_,index)=>`/catalog?connectionId=c${index}&kind=live`));
  assert.equal(JSON.parse(storage.getItem(STARTUP_STORAGE_KEY)).paths.length,MAX_REPLAYED);
  startup.forget();assert.equal(storage.getItem(STARTUP_STORAGE_KEY),null);
  const forgets=writes;startup.forget();assert.equal(writes,forgets,'already forgotten');
  startup.remember([]);assert.deepEqual(JSON.parse(storage.getItem(STARTUP_STORAGE_KEY)).paths,SESSION_READS);

  const refused=createStartupRequests({storage:()=>{throw new Error('storage is disabled');}});
  refused.remember(rows);refused.forget();
  const early={at:Date.now(),requests:{'/settings':Promise.resolve(new Response('{}'))}};
  const signedOut=createStartupRequests({early,storage:()=>memory()});signedOut.forget();
  assert.equal(signedOut.take('/settings'),undefined);
});

test('the reads Home will make are found by running its own loader',async()=>{
  const loader=async(connection,request,signal,stars)=>{
    assert.ok(signal instanceof AbortSignal);
    if(connection.id==='broken')throw new Error('no rows');
    const answer=await request(`/catalog?connectionId=${connection.id}&kind=live&limit=18`,signal);
    assert.deepEqual(answer,{items:[]});
    for(const star of stars.filter(star=>star.connectionId===connection.id))await request(`/catalog?connectionId=${connection.id}&categoryId=${star.id}`,signal);
    return [];
  };
  const paths=await homeReads([{id:'a'},{id:'broken'},{id:'b'}],[{connectionId:'b',id:'7'}],loader);
  assert.deepEqual(paths.sort(),['/catalog?connectionId=a&kind=live&limit=18','/catalog?connectionId=b&categoryId=7','/catalog?connectionId=b&kind=live&limit=18']);
  assert.ok(paths.every(path=>REPLAYABLE.test(path)));
});

test('the app uses a successful early answer in place of its own request, and asks again after a failed one',async t=>{
  const originalFetch=globalThis.fetch,originalLocation=globalThis.location;
  globalThis.location={origin:'https://tesplay.test',href:'https://tesplay.test/'};
  t.after(()=>{globalThis.fetch=originalFetch;connectStartupRequests(undefined);if(originalLocation===undefined)delete globalThis.location;else globalThis.location=originalLocation;});
  let asked=[];globalThis.fetch=async(input,init)=>{asked.push(`${init.method} ${input}`);return Response.json({from:'server'});};
  const connect=requests=>{const startup=createStartupRequests({early:{at:Date.now(),requests},storage:()=>memory()});connectStartupRequests(startup);return startup;};

  connect({'/auth/status':Promise.resolve(Response.json({from:'early'}))});
  assert.deepEqual(await api('/auth/status'),{from:'early'});assert.deepEqual(asked,[]);
  assert.deepEqual(await api('/auth/status'),{from:'server'},'the next read is a real request');assert.deepEqual(asked,['GET /api/auth/status']);

  asked=[];connect({'/settings':Promise.resolve(Response.json({error:'Sign in to continue.'},{status:401})),'/connections':Promise.reject(new TypeError('offline')),'/library/state':Promise.resolve({ok:false,type:'opaqueredirect',status:0,headers:new Headers()})});
  for(const path of ['/settings','/connections','/library/state'])assert.deepEqual(await api(path),{from:'server'},`${path} is asked again`);
  assert.deepEqual(asked,['GET /api/settings','GET /api/connections','GET /api/library/state']);

  asked=[];connect({'/settings':Promise.resolve(Response.json({from:'early'})),'/library/state':Promise.resolve(Response.json({from:'early'}))});
  assert.deepEqual(await api('/settings',{theme:'dark'}),{from:'server'},'a change is always sent');
  assert.deepEqual(asked,['POST /api/settings']);
  assert.deepEqual(await api('/library/state'),{from:'server'},'and what was read before the change is not trusted after it');

  asked=[];connect({'/settings':Promise.resolve(Response.json({from:'early'}))});
  const controller=new AbortController();controller.abort();
  await assert.rejects(api('/settings',undefined,undefined,controller.signal),{name:'AbortError'},'a cancelled read stays cancelled');
  assert.deepEqual(asked,[]);
});

// The script in index.html that starts the requests, run here against a stand-in for the browser.
function openPage({search='',saved,session={},fail}={}){
  const script=page.match(/<script>([\s\S]*?)<\/script>/)[1],asked=[];
  const localStorage=memory(saved===undefined?{}:{[STARTUP_STORAGE_KEY]:typeof saved==='string'?saved:JSON.stringify(saved)}),sessionStorage=memory(session);
  const window={};
  const context={window,location:{search},localStorage:fail==='storage'?{getItem(){throw new Error('storage is disabled');}}:localStorage,sessionStorage,Date,JSON,Array,Promise,setTimeout,
    fetch:(url,init)=>{asked.push(url);assert.equal(init.credentials,'same-origin');assert.equal(init.redirect,'manual');assert.equal(init.headers['X-Requested-With'],'XMLHttpRequest');return fail==='network'?Promise.reject(new TypeError('offline')):Promise.resolve(new Response('{}'));}};
  vm.runInNewContext(script,context);
  return {early:window.__tesplayEarly,asked,settle:()=>new Promise(resolve=>setTimeout(resolve,5))};
}
const rows=['/catalog?connectionId=live%3A1&kind=live&categoryId=12&limit=18','/youtube/yt-1/feed'];

test('the page asks who is signed in before the app has loaded, and a returning viewer\'s reads with it',async()=>{
  assert.ok(page.includes(`var allowed = ${REPLAYABLE};`),'index.html and startup-requests.ts accept the same paths');
  assert.ok(page.includes(`localStorage.getItem("${STARTUP_STORAGE_KEY}")`));
  assert.ok(page.indexOf('<script>')<page.indexOf('<script type="module"'),'the start-up script runs before the app is requested');

  const first=openPage();
  assert.deepEqual(Object.keys(first.early.requests),['/auth/status']);
  assert.deepEqual(first.asked,[],'the requests go out one tick later, after the page has asked for its script and styles');
  await first.settle();assert.deepEqual(first.asked,['/api/auth/status']);
  assert.ok(first.early.requests['/auth/status'] instanceof Promise);assert.equal(typeof first.early.at,'number');

  const returning=openPage({saved:{paths:[...SESSION_READS,...rows]}});await returning.settle();
  assert.deepEqual(returning.asked,['/api/auth/status','/api/settings','/api/connections','/api/library/state',...rows.map(path=>'/api'+path)]);
  const startup=createStartupRequests({early:returning.early,storage:()=>memory()});
  for(const path of ['/auth/status',...SESSION_READS,...rows])assert.ok(startup.take(path) instanceof Promise,`${path} is handed to the app`);

  for(const search of ['?view=live','?view=settings&section=playback','?approve=abc','?phone=abc']){
    const elsewhere=openPage({search,saved:{paths:[...SESSION_READS,...rows]}});await elsewhere.settle();
    assert.deepEqual(elsewhere.asked,['/api/auth/status','/api/settings','/api/connections','/api/library/state'],`${search} does not open Home, so its rows are not asked for`);
  }
  const homeLink=openPage({search:'?view=home',saved:{paths:rows}});await homeLink.settle();assert.equal(homeLink.asked.length,3);
  const reload=openPage({saved:{paths:[...SESSION_READS,...rows]},session:{'tesplay:home:v1:profile-1':'{}'}});await reload.settle();
  assert.deepEqual(reload.asked,['/api/auth/status','/api/settings','/api/connections','/api/library/state'],'a reload in the same tab already has Home\'s rows');
});

test('the start-up script asks for nothing it should not, and never breaks the page',async()=>{
  for(const search of ['?remote=room-1','?screen-check=1','?view=home&remote=room-1']){
    const skipped=openPage({search,saved:{paths:SESSION_READS}});await skipped.settle();
    assert.equal(skipped.early,undefined,search);assert.deepEqual(skipped.asked,[]);
  }
  const tampered=openPage({saved:{paths:['/auth/logout','//evil.test/settings','https://evil.test/','/settings/../auth/logout','/catalog?x=<script>',42,null,'/settings','/settings',...Array.from({length:30},(_,index)=>`/catalog?connectionId=c${index}`)]}});
  await tampered.settle();
  assert.deepEqual(tampered.asked.slice(0,2),['/api/auth/status','/api/settings']);
  assert.ok(tampered.asked.length<=13);assert.ok(tampered.asked.slice(2).every(url=>/^\/api\/catalog\?connectionId=c\d+$/.test(url)));
  for(const saved of ['not json','{"paths":"/settings"}','[]','null','{"paths":[{"toString":1}]}']){
    const broken=openPage({saved});await broken.settle();
    assert.ok(broken.asked.length<=1,saved);
  }
  const noStorage=openPage({fail:'storage'});await noStorage.settle();assert.deepEqual(noStorage.asked,[],'the app then asks for everything itself');
  let unhandled=0;const count=()=>{unhandled++;};process.on('unhandledRejection',count);
  const offline=openPage({fail:'network'});await offline.settle();await new Promise(resolve=>setTimeout(resolve,10));
  process.off('unhandledRejection',count);
  assert.equal(unhandled,0,'a failed early request is left for the app to report');
  await assert.rejects(offline.early.requests['/auth/status'],TypeError);
});
