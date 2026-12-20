import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {brotliDecompressSync,gunzipSync} from 'node:zlib';
import {createApp} from '../server/index.js';

test('in production every content-hashed file may be kept for a year, while the page and unhashed files are checked again',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tesplay-static-')),distDir=join(root,'dist'),dataDir=join(root,'data');
  await mkdir(join(distDir,'assets'),{recursive:true});await mkdir(join(dataDir,'ui-assets'),{recursive:true});
  const script='export const app="'+'tesplay '.repeat(2000)+'";\n';
  await writeFile(join(distDir,'index.html'),'<html><script>window.early=1</script><script type="module" src="/assets/index-abc123.js"></script></html>');
  await writeFile(join(distDir,'favicon.svg'),'<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(join(distDir,'assets','index-abc123.js'),script);
  await writeFile(join(distDir,'assets','star-abc123.js'),'export const star=1;');
  await writeFile(join(distDir,'assets','manrope-800-abc123.woff2'),Buffer.alloc(3000,7));
  await writeFile(join(dataDir,'ui-assets','index-old999.js'),script);
  await writeFile(join(dataDir,'ui-assets','star-old999.js'),'export const star=0;');
  const instance=await createApp({dataDir,distDir,production:true,publicUrl:'https://tesplay.test',registerProviders:false,quiet:true});
  const server=instance.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));instance.close();await rm(root,{recursive:true,force:true});});
  const get=path=>new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:server.address().port,path,headers:{'Accept-Encoding':'gzip, br'}},res=>{
    const parts=[];res.on('data',part=>parts.push(part));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));
  }).on('error',reject));
  const year='public, max-age=31536000, immutable';

  const main=await get('/assets/index-abc123.js');
  assert.equal(main.headers['cache-control'],year);assert.equal(main.headers['content-encoding'],'br');
  assert.equal(brotliDecompressSync(main.body).toString(),script);
  const tiny=await get('/assets/star-abc123.js');
  assert.equal(tiny.status,200);assert.equal(tiny.headers['cache-control'],year,'a chunk too small to compress');
  assert.equal(tiny.headers['content-encoding'],undefined);assert.equal(tiny.body.toString(),'export const star=1;');
  const font=await get('/assets/manrope-800-abc123.woff2');
  assert.equal(font.status,200);assert.equal(font.headers['cache-control'],year,'a font');
  assert.equal(font.headers['content-type'],'font/woff2');assert.equal(font.headers['content-encoding'],undefined);assert.equal(font.body.length,3000);
  for(const path of ['/assets/index-old999.js','/assets/star-old999.js']){
    const kept=await get(path);assert.equal(kept.status,200,path);assert.equal(kept.headers['cache-control'],year,'a chunk kept for tabs opened before this deployment');
  }
  assert.equal((await get('/assets/missing-abc123.js')).status,404);
  assert.equal((await get('/favicon.svg')).headers['cache-control'],'public, max-age=3600','a file without a hash in its name');
  for(const path of ['/','/movies']){
    const page=await get(path),nonce=page.headers['content-security-policy'].match(/'nonce-([^']+)'/)[1];
    assert.equal(page.headers['cache-control'],'no-store');
    assert.equal(page.body.toString(),`<html><script nonce="${nonce}">window.early=1</script><script nonce="${nonce}" type="module" src="/assets/index-abc123.js"></script></html>`,'the start-up script and the app are both allowed to run');
  }
});

test('outside production nothing is kept by the browser, so a rebuilt file is always picked up',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tesplay-static-')),distDir=join(root,'dist');
  await mkdir(join(distDir,'assets'),{recursive:true});
  await writeFile(join(distDir,'index.html'),'<html></html>');
  await writeFile(join(distDir,'assets','star-abc123.js'),'export const star=1;');
  const instance=await createApp({dataDir:join(root,'data'),distDir,production:false,registerProviders:false,quiet:true});
  const server=instance.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));instance.close();await rm(root,{recursive:true,force:true});});
  const response=await fetch(`http://127.0.0.1:${server.address().port}/assets/star-abc123.js`);
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'public, max-age=0');
});

test('the page itself travels compressed, with its per-visit script permission intact',async t=>{
  const root=await mkdtemp(join(tmpdir(),'tesplay-static-')),distDir=join(root,'dist');
  await mkdir(distDir);
  const shell='<html><script>window.early=1</script><div id="root">'+'<p>Opening your cinema</p>'.repeat(120)+'</div><script type="module" src="/assets/index-abc123.js"></script></html>';
  await writeFile(join(distDir,'index.html'),shell);
  const instance=await createApp({dataDir:join(root,'data'),distDir,production:true,publicUrl:'https://tesplay.test',registerProviders:false,quiet:true});
  const server=instance.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));instance.close();await rm(root,{recursive:true,force:true});});
  const get=(path,encoding)=>new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:server.address().port,path,headers:encoding?{'Accept-Encoding':encoding}:{}},res=>{
    const parts=[];res.on('data',part=>parts.push(part));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));
  }).on('error',reject));
  const expected=nonce=>shell.replaceAll('<script',`<script nonce="${nonce}"`);
  const seen=new Set();
  for(const [path,encoding,decode] of [['/','gzip, deflate, br',brotliDecompressSync],['/live','gzip',gunzipSync],['/index.html',undefined,body=>body],['/','identity',body=>body]]){
    const page=await get(path,encoding),nonce=page.headers['content-security-policy'].match(/'nonce-([^']+)'/)[1];seen.add(nonce);
    assert.equal(page.status,200);assert.equal(page.headers['cache-control'],'no-store');assert.match(page.headers['content-type'],/^text\/html/);
    assert.equal(page.headers['content-encoding'],decode===brotliDecompressSync?'br':decode===gunzipSync?'gzip':undefined);
    assert.match(page.headers.vary,/Accept-Encoding/);
    assert.equal(page.headers['content-length'],String(page.body.length));
    assert.equal(decode(page.body).toString(),expected(nonce));
    if(page.headers['content-encoding'])assert.ok(page.body.length<shell.length/4,'much smaller on the wire');
  }
  assert.equal(seen.size,4,'every visit still gets its own permission value');
});
