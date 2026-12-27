// Black-box test of the published site, with a separate browser process per runner.
// No game internals, account data, screenshots or candidate addresses in logs.
import {chromium} from 'playwright-core';
import {readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
const site='https://kinray7.github.io/total-advanced-warfare/';
const owner=process.argv[2]==='host';
const migrate=process.env.MIGRATE==='true';
const relay=process.env.RELAY==='true';
let bytes=0;
const endpoint=relay&&owner?readFileSync('endpoint.txt','utf8').trim():'';
const browser=await chromium.launch({headless:true,channel:'chrome',args:[
  '--mute-audio','--enable-unsafe-swiftshader','--disable-dev-shm-usage','--disable-background-timer-throttling'
]});
// Network-only runner. Software rasterization can block the event loop for
// tens of seconds. Keep the DOM/HUD, inputs, WebGL setup and clocks intact.
// Full 3D rendering is tested separately on the graphics-equipped machine.
console.log('Network test: two hosts, touch HUD, no GPU draw calls');
const page=await browser.newPage({viewport:{width:800,height:560},hasTouch:true,deviceScaleFactor:.35});
page.setDefaultTimeout(70000);
const errors=[];
page.on('websocket',ws=>{
  if(ws.url().includes('.trycloudflare.com/'))ws.on('framereceived',e=>{bytes+=e.payload.length;});
});
page.on('pageerror',e=>{errors.push(e.name);console.log('Browser error:',e.name)});
page.on('response',r=>{ if (r.url().startsWith(site)&&r.status()>=400)console.log('HTTP',r.status(),new URL(r.url()).pathname); });
await page.addInitScript(withoutRTC=>{
  for(const key of ['drawElements','drawArrays','drawElementsInstanced','drawArraysInstanced','drawRangeElements']){
    Object.defineProperty(WebGL2RenderingContext.prototype,key,{value:()=>{}});
  }
  Object.defineProperty(Element.prototype,'requestPointerLock',{value:undefined});
  Object.defineProperty(Element.prototype,'webkitRequestPointerLock',{value:undefined});
  const RTC=window.RTCPeerConnection;
  window.connections=[];
  window.candidates=new Set();
  if(withoutRTC){
    for(const key of ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection'])
      Object.defineProperty(window,key,{value:undefined,configurable:true});
    return;
  }
  window.RTCPeerConnection=class extends RTC {
    constructor(...args){
      super(...args);
      window.connections.push(this);
      this.addEventListener('icecandidate',e=>{if(e.candidate)window.candidates.add(e.candidate.type)});
    }
  };
},relay);
const stats=()=>page.evaluate(async({relay,bytes})=>{
  if(relay)return {links:[{protocol:'wss',rtt:Number(document.querySelector('#hqConnection')?.dataset.rtt),in:bytes}]};
  const links=[];
  for(const pc of window.connections) {
    if(pc.connectionState==='closed') continue;
    const data=await pc.getStats();
    for(const pair of data.values()){
      if(pair.type!=='candidate-pair'||!pair.nominated||pair.state!=='succeeded') continue;
      const local=data.get(pair.localCandidateId),remote=data.get(pair.remoteCandidateId);
      links.push({path:[local?.candidateType,remote?.candidateType],protocol:local?.protocol,
        rtt:Math.round((pair.currentRoundTripTime??0)*1000),in:pair.bytesReceived,out:pair.bytesSent});
    }
  }
  return {links,ice:[...window.candidates]};
},{relay,bytes});
const game=page.frameLocator('#webBattle');
const clock=async()=> (await game.locator('#clock').innerText()).split(':').reduce((m,s)=>m*60+Number(s),0);
const ready=()=>page.waitForSelector('#hqReady');
async function configure(map,tickets){
  await page.selectOption('#sb-map',map);
  await page.waitForFunction(m=>document.querySelector('#sb-map').value===m,map);
  await sleep(800);
  if(map==='20'){
    await page.selectOption('[data-alliance="1"]','0');
    await sleep(500);
    await page.selectOption('[data-alliance="3"]','2');
    await sleep(500);
  }
  await page.fill('#sb-tickets',String(tickets));
  await page.press('#sb-tickets','Tab');
  await sleep(800);
}
async function deploy(){
  const until=Date.now()+150000;
  while(Date.now()<until){
    if(await page.isVisible('#webBattle'))return;
    if(await page.isVisible('#hqReady')){
      if((await page.innerText('#hqReady')).includes('准备就绪'))await page.click('#hqReady',{timeout:4000});
      if(await page.isVisible('#hqStart')&&await page.isEnabled('#hqStart')&&
          (await page.innerText('#hqCount')).startsWith('2 /'))await page.click('#hqStart',{timeout:4000});
    }
    await sleep(800);
  }
  throw Error('Players did not reach battle');
}
async function fight(index){
  await deploy();
  const begin=Date.now(),initialBytes=bytes;
  let handoff=false, peak=0, engaged=false;
  const rtts=[];
  console.log('Field',index,JSON.stringify(await stats()));
  while(Date.now()-begin<195000){
    if(await game.locator('#modal h2').isVisible()){
      const result=await game.locator('#modal h2').first().innerText();
      if(result==='战斗结束')throw Error('Simulation stopped without a winner');
      if(/胜利/.test(result)) {
        rtts.sort((a,b)=>a-b);
        console.log('Result',index,result,'at',await game.locator('#clock').innerText(),
          'wall',Math.round((Date.now()-begin)/1000),'s, RTT median/p95 (ms)',rtts[Math.floor(rtts.length/2)],rtts[Math.floor(rtts.length*.95)],
          'received KiB',Math.round((peak-initialBytes)/1024),'errors',errors.length);
        assert.ok(engaged && peak-initialBytes>6000,'No active gameplay connection');
        if(index===3 && migrate)assert.ok(handoff,'Third match ended before transfer');
        if(await game.locator('#hqAgain').isVisible()){await sleep(4000);await game.locator('#hqAgain').click();}
        await ready();
        return;
      }
    }
    const network=await stats();
    for(const link of network.links){
      peak=Math.max(peak,link.in||0);
      if (link.rtt>=0)rtts.push(link.rtt);
    }
    if(!engaged && await game.locator('#enter').isVisible()){
      await game.locator('#enter').tap({timeout:15000});
      await game.locator('body.pilot').waitFor({state:'attached',timeout:12000});
      await page.keyboard.down('w');
      if(await game.locator('#touchFire').isVisible())await game.locator('#touchFire').tap({timeout:10000});
      await sleep(2200);await page.keyboard.up('w');
      if(await game.locator('body.pilot').count())await game.locator('#touchExit').tap({timeout:12000});
      engaged=true;
      console.log('Pilot controls sent',index,JSON.stringify(network));
    }
    if(migrate && index===3 && !handoff && Date.now()-begin>(owner?17500:7000)){
      handoff=true;
      const before=await clock();
      assert.ok(before>3,'Clock did not advance');
      if(owner){
        console.log('Host reload at',await game.locator('#clock').innerText());
        await page.reload();
        await page.waitForSelector('#webBattle');
        await page.waitForFunction(()=>document.getElementById('hqConnection')?.textContent.includes('兼容联机') ||
            document.getElementById('hqConnection')?.textContent.includes('已连接房主'));
        assert.ok(!(await page.textContent('#hqConnection')).includes('网页主机'));
        console.log('Former host rejoined',JSON.stringify(await stats()));
      }else{
        await page.waitForFunction(()=>document.querySelector('#hqConnection')?.textContent.includes('网页主机'));
        await page.waitForSelector('#webBattle');
        await sleep(3000);
        console.log('Promoted guest at',await game.locator('#clock').innerText());
      }
      await game.locator('#clock').filter({hasNotText:'00:00'}).waitFor({timeout:7000});
      const after=await clock();
      assert.ok(after>=before-4,'Restoration lost more than four seconds');
      console.log('Host reload continuity',before,after);
    }
    await sleep(950);
  }
  throw Error('Match did not finish within time budget');
}
try{
  const [code,address]=owner?['',endpoint]:readFileSync('room.txt','utf8').trim().split(' ');
  if(relay)assert.match(address,/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/[a-f0-9]{40}$/);
  if(!owner)assert.match(code,/^[A-Z0-9]{6}$/);
  const params=new URLSearchParams({lobby:1});
  if(!owner)params.set('room',code);
  if(relay)params.set('relay',address);
  await page.goto(site+'?'+params,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(kind=>document.querySelector('#hqConnection')?.textContent.includes(kind),relay?'WebSocket':'WebRTC');
  await page.fill('#hqName',owner?'Dune':'Reef');
  await page.click(owner?'#hqCreate':'#hqJoin');
  await ready();
  if(owner){
    await configure('8',45);
    const key=await page.innerText('#hqRoomCode');
    assert.match(key,/^[A-Z0-9]{6}$/);
    writeFileSync('room.txt',key+(relay?' '+address:''));
  }
  console.log('Lobby reached',process.argv[2]);
  await page.waitForFunction(()=>document.querySelector('#hqCount')?.textContent.startsWith('2 /'),null,{timeout:140000});
  await fight(1);
  if(owner)await configure('20',60);
  await page.waitForFunction(()=>document.querySelector('[data-alliance="1"]')?.value==='0'&&document.querySelector('[data-alliance="3"]')?.value==='2');
  await fight(2);
  if(owner)await configure('normandy',100);
  await page.waitForFunction(()=>document.querySelector('#sb-map')?.value==='normandy');
  await fight(3);
  assert.deepEqual(errors,[]);
  console.log('All three public matches completed');
}catch(e){
  console.log('Failed',e.name, e.message.split('\n')[0].replace(/[A-Z0-9]{6}/g,'******'));
  console.log('Network',JSON.stringify(await stats().catch(()=>null)));
  console.log('Lobby status',await page.evaluate(()=>['hqLoginTip','hqConnection','hqWaitLabel'].map(k=>document.getElementById(k)?.textContent?.slice(0,60))).catch(()=>null));
  process.exitCode=1;
}finally{await browser.close();}
