// Browser-only test of the published game, running on two separate machines.
// Use only visible controls and browser network events. Never log invitations,
// signalling data, credentials, candidate addresses or WebSocket payloads.
import {chromium} from 'playwright-core';
import {readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';

const site='https://kinray7.github.io/total-advanced-warfare/';
const role=process.argv[2];
const owner=role==='host';
const battles=[['custom',45],['20',60],['quarry',75]];
const chartName='Ridge 15';

if(role==='compare'){
  const [a,b]=['host','guest'].map(seat=>JSON.parse(readFileSync(seat+'.json','utf8')));
  for(const [i,[map]] of battles.entries()){
    assert.ok(a[i]?.map===map && b[i]?.map===map,'Missing battlefield result');
    assert.ok(a[i].winner===b[i].winner && /胜利$/.test(a[i].winner),'Winners differ');
    // The HUD shows whole seconds. The last render may straddle a boundary.
    assert.ok(a[i].seconds>0 && b[i].seconds>0 && Math.abs(a[i].seconds-b[i].seconds)<=1,
      'Battle clocks disagree');
    console.log('Result confirmed',i+1,map,a[i].winner,a[i].seconds,b[i].seconds,'s');
  }
  process.exit(0);
}
assert.ok(owner||role==='guest','Use host, guest or compare');
const browser=await chromium.launch({headless:true,channel:'chrome',args:[
  '--mute-audio','--enable-unsafe-swiftshader','--disable-dev-shm-usage','--disable-background-timer-throttling'
]});
// Keep the real DOM, HUD, inputs, WebGL setup, clocks, simulation and networking.
// The software rasterizer on these machines can stall input for tens of seconds.
// Full 3D rendering is tested separately on a graphics-equipped machine.
console.log('Network test: touch HUD, no GPU draw calls');
const page=await browser.newPage({viewport:{width:800,height:560},hasTouch:true,deviceScaleFactor:.35});
page.setDefaultTimeout(70000);
const errors=[],report=[],rtts=[];
// Observe each updated HUD sample once, even while a tap, reconnect or
// promotion is in progress. The Node-side list survives page reloads.
await page.exposeFunction('recordClientRtt',value=>{
  if(Number.isFinite(value)&&value>=0)rtts.push(value);
});
const traffic={host:0,join:0,in:0,out:0};
// The browser's monotonic timestamps exclude test runner callback delays.
// Track only existing keepalives. A reload can change both role and edge.
const monitor=await page.context().newCDPSession(page);
const sockets=new Map(), legs=new Map();
let round=0;
monitor.on('Network.webSocketCreated',({requestId,url})=>{
  const side=new URL(url).pathname.match(/^\/[A-Z0-9]{6}\/(host|join)$/)?.[1];
  if(side)sockets.set(requestId,{side,edge:'unknown',pending:[]});
});
monitor.on('Network.webSocketHandshakeResponseReceived',({requestId,response})=>{
  const socket=sockets.get(requestId);
  if(!socket||response.status!==101)return;
  const ray=Object.entries(response.headers).find(([name])=>name.toLowerCase()==='cf-ray');
  socket.edge=ray?.[1]?.match(/-([A-Z]{3})$/)?.[1]||'unknown';
  console.log('Relay edge',socket.side,socket.edge);
});
monitor.on('Network.webSocketClosed',({requestId})=>sockets.delete(requestId));
monitor.on('Network.webSocketFrameSent',({requestId,timestamp,response})=>{
  if(response.opcode===1&&response.payloadData==='ping')
    sockets.get(requestId)?.pending.push({round,timestamp});
});
monitor.on('Network.webSocketFrameReceived',({requestId,timestamp,response})=>{
  if(response.opcode!==1||response.payloadData!=='pong')return;
  const socket=sockets.get(requestId),sent=socket?.pending.shift();
  if(!sent||!round||sent.round!==round)return;
  const key=socket.side+' '+socket.edge;
  if(!legs.has(key))legs.set(key,[]);
  legs.get(key).push(Math.round((timestamp-sent.timestamp)*1000));
});
await monitor.send('Network.enable');
page.on('websocket',ws=>{
  const url=new URL(ws.url());
  const route=url.pathname.match(/\/[A-Z0-9]{6}\/(host|join)\/?$/);
  if(!route)return;
  if(url.protocol!=='wss:' || url.hostname.endsWith('.trycloudflare.com'))errors.push('Unexpected relay');
  traffic[route[1]]++;
  ws.on('framereceived',e=>{traffic.in+=e.payload.length;});
  ws.on('framesent',e=>{traffic.out+=e.payload.length;});
});
page.on('pageerror',e=>{errors.push(e.name);console.log('Browser error:',e.name);});
page.on('response',r=>{
  if(r.url().startsWith(site)&&r.status()>=400)console.log('HTTP',r.status(),new URL(r.url()).pathname);
});
await page.addInitScript(isGuest=>{
  for(const key of ['drawElements','drawArrays','drawElementsInstanced','drawArraysInstanced','drawRangeElements'])
    Object.defineProperty(WebGL2RenderingContext.prototype,key,{value:()=>{}});
  Object.defineProperty(Element.prototype,'requestPointerLock',{value:undefined});
  Object.defineProperty(Element.prototype,'webkitRequestPointerLock',{value:undefined});
  if(window===top)new MutationObserver(records=>{
    for(const {target} of records){
      if(target.id==='hqConnection' && target.dataset.path==='relay' &&
          !target.textContent.includes('网页主机') && target.dataset.rtt!=null)
        window.recordClientRtt(Number(target.dataset.rtt)).catch(()=>{});
    }
  }).observe(document,{attributes:true,attributeFilter:['data-rtt'],subtree:true});

  // Both seats initially support RTC. Require TURN but supply no TURN servers,
  // so browser negotiation runs without a usable direct candidate. After its
  // first reload the guest has no RTC API, including when promoted in round 3.
  window.probe={offers:0,joins:[]};
  if(isGuest&&performance.getEntriesByType('navigation')[0]?.type==='reload'){
    for(const key of ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection'])
      Object.defineProperty(window,key,{value:undefined,configurable:true});
  }else{
    window.RTCPeerConnection=class extends RTCPeerConnection{
      constructor(config,...rest){
        super({...config,iceTransportPolicy:'relay',iceServers:[]},...rest);
      }
      createOffer(...args){
        window.probe.offers++;
        return super.createOffer(...args);
      }
    };
  }
  window.WebSocket=class extends WebSocket{
    constructor(...args){
      super(...args);
      if(/\/[A-Z0-9]{6}\/join\/?$/.test(new URL(this.url).pathname))window.probe.joins.push(this);
    }
  };
},!owner);

const game=page.frameLocator('#webBattle');
const ready=()=>page.waitForSelector('#hqReady');
const clock=async()=>{
  const text=await game.locator('#clock').innerText();
  assert.ok(/^\d+:\d{2}$/.test(text),'Invalid clock');
  return text.split(':').reduce((m,s)=>m*60+Number(s),0);
};
const network=()=>page.evaluate(()=>{
  const el=document.getElementById('hqConnection');
  return {host:el?.textContent.includes('网页主机'),path:el?.dataset.path,
    rtt:Number(el?.dataset.rtt),tick:Number(el?.dataset.checkpoint),
    rtc:typeof RTCPeerConnection==='function',offers:window.probe.offers};
});
function defaultRoute(){
  const u=new URL(page.url());
  assert.ok(!u.searchParams.has('relay')&&!u.searchParams.has('server'),'Unexpected manual server override');
}
async function guestReady(){
  await page.waitForFunction(()=>{
    const el=document.getElementById('hqConnection');
    return el?.dataset.path==='relay'&&!el.textContent.includes('网页主机')&&Number(el.dataset.checkpoint)>0;
  });
}
// The test harness distributes only an invitation and a public, UI-generated
// map link. Both runners independently decode it before entering the room.
async function chart(){
  const button=id=>'[data-act="'+id+'"]';
  async function share(){
    await page.click(button('share'));
    const link=await page.inputValue('[data-code]');
    await page.click(button('cancel'));
    return link;
  }
  let link;
  if(owner){
    await page.goto(site+'?editor=1&theater=15');
    await page.tap('[data-tool=marsh]');
    const board=page.locator('.ed-board canvas');
    const {width,height}=await board.boundingBox();
    for(const i of [4,10])await board.tap({position:{x:width*(i+.5)/15,y:height/2}});
    link=await share();
    writeFileSync('chart.txt',link);
  }else link=readFileSync('chart.txt','utf8').trim();
  assert(link.startsWith(site+'?editor=1#taw1=') && link.length<12000,'Invalid public map link');
  await page.goto(link,{waitUntil:'domcontentloaded'});
  assert.equal((await page.innerText('[data-size]')).trim(),'15 × 15');
  assert.ok(await share()===link,'The imported map has changed');
  if(owner){
    await page.tap(button('library'));
    await page.fill('[data-map-name]',chartName);
    await page.tap(button('saveAs'));
    await page.waitForSelector('.ed-cover',{state:'hidden'});
  }
  console.log('Public editor shared 15x15 chart verified',link.length);
}
async function configure(map,tickets){
  if(map==='custom')await page.selectOption('#sb-library',{label:chartName});
  else await page.selectOption('#sb-map',map);
  await page.waitForFunction(m=>document.querySelector('#sb-map').value===m,map);
  await sleep(800);
  if(map==='20'||map==='quarry'){
    await page.selectOption('[data-alliance="1"]',map==='20'?'0':'1');
    await sleep(500);
    await page.selectOption('[data-alliance="3"]',map==='20'?'2':'3');
    await sleep(500);
  }
  await page.fill('#sb-tickets',String(tickets));
  await page.press('#sb-tickets','Tab');
  await sleep(800);
}
async function deploy(map,tickets){
  await page.waitForFunction(({map,tickets})=>document.querySelector('#sb-map')?.value===map &&
      document.querySelector('#sb-tickets')?.value===String(tickets) &&
      (map!=='20'||(document.querySelector('[data-alliance="1"]')?.value==='0' &&
        document.querySelector('[data-alliance="3"]')?.value==='2')) &&
      (map!=='quarry'||(document.querySelector('[data-alliance="1"]')?.value==='1' &&
        document.querySelector('[data-alliance="3"]')?.value==='3')),{map,tickets});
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
async function pilot(index){
  await game.locator('#enter').tap({timeout:15000});
  await game.locator('body.pilot').waitFor({state:'attached',timeout:12000});
  await game.locator('#touchFire').waitFor({timeout:12000});
  await sleep(900);
  const client=await page.context().newCDPSession(page);
  const center=async id=>{
    const b=await game.locator('#'+id).boundingBox();
    return {x:b.x+b.width/2,y:b.y+b.height/2};
  };
  const left={...await center('touchStick'),id:1}, right={...await center('touchFire'),id:2};
  const touch=(type,...touchPoints)=>client.send('Input.dispatchTouchEvent',{type,touchPoints});
  try{
    await touch('touchStart',left,right);
    await touch('touchMove',{...left,y:left.y-40},{...right,x:right.x+23,y:right.y-5});
    await sleep(1100);
    assert.equal(await game.locator('.thumbPad.held').count(),2);
    console.log('Both sticks active',index,'ammo',await game.locator('#ammo').innerText());
  }finally{
    await touch('touchEnd');
    await client.detach();
  }
  assert.equal(await game.locator('.thumbPad.held').count(),0);
  if(await game.locator('body.pilot').count())await game.locator('#touchExit').tap({timeout:12000});
  await game.locator('body:not(.pilot)').waitFor({state:'attached'});
  console.log('Pilot controls sent',index,JSON.stringify(await network()));
}
async function interrupt(index){
  const before=await clock(),started=Date.now(),joins=traffic.join;
  assert.ok(before>3,'Clock did not advance');
  if(index===1){
    console.log('Network guest switches to a browser without RTC at',before);
    await page.reload({waitUntil:'domcontentloaded'});
  }else if(index===2){
    // Close the real browser socket. No page refresh, no click on "retry".
    const field=await page.waitForSelector('#webBattle');
    await page.evaluate(()=>{
      const socket=window.probe.joins.find(s=>s.readyState===WebSocket.OPEN);
      if(!socket)throw Error('Missing active public relay');
      socket.close();
    });
    await field.waitForElementState('hidden',{timeout:18000});
  }else if(owner){
    await page.waitForFunction(()=>document.getElementById('hqConnection')?.textContent.includes('已同步'));
    console.log('Host reload at',before);
    await page.reload({waitUntil:'domcontentloaded'});
  }else{
    await page.waitForFunction(()=>document.querySelector('#hqConnection')?.textContent.includes('网页主机'));
    assert.ok(traffic.host>0,'Promoted guest did not claim the relay');
  }
  await page.waitForSelector('#webBattle');
  defaultRoute();
  if(index!==3||owner){
    await guestReady();
    assert.ok(traffic.join>joins,'Rejoin did not create a fresh relay connection');
  }
  await game.locator('#clock').filter({hasNotText:'00:00'}).waitFor({timeout:10000});
  const after=await clock(),link=await network();
  assert.equal(link.host,index===3&&!owner);
  assert.equal(link.path,'relay');
  assert.equal(link.rtc,owner);
  assert.ok(after>=before-4,'Restoration lost more than four seconds');
  const label=index===3?(owner?'Former host rejoined':'Promoted guest'):'Network guest reconnected';
  console.log(label,index,'clock',before,after,'wall ms',Date.now()-started,JSON.stringify(link));
}
async function fight(index,map,tickets){
  await deploy(map,tickets);
  const begin=Date.now(),initial={...traffic};
  let recovered=false;
  rtts.length=0;
  legs.clear();
  round=index;
  if(!owner)await guestReady();
  console.log('Field',index,JSON.stringify(await network()));
  await pilot(index);
  while(Date.now()-begin<210000){
    if(await game.locator('#modal h2').isVisible()){
      const winner=await game.locator('#modal h2').first().innerText();
      if(winner==='战斗结束')throw Error('Simulation stopped without a winner');
      if(/胜利$/.test(winner)){
        await sleep(450);
        const seconds=await clock(),rx=traffic.in-initial.in,tx=traffic.out-initial.out;
        round=0;
        for(const [leg,samples] of legs){
          samples.sort((a,b)=>a-b);
          console.log('Relay keepalive',index,leg,'samples',samples.length,'median/p95 (ms)',
            samples[Math.floor(samples.length/2)],samples[Math.floor(samples.length*.95)]);
        }
        rtts.sort((a,b)=>a-b);
        console.log('Result',index,winner,'at',seconds,'s, wall',Math.round((Date.now()-begin)/1000),
          's, guest RTT median/p95 (ms)',rtts[Math.floor(rtts.length/2)]??'-',rtts[Math.floor(rtts.length*.95)]??'-',
          'received/sent KiB',Math.round(rx/1024),Math.round(tx/1024),'errors',errors.length);
        assert.ok(rx>6000&&tx>6000,'Insufficient two-way relay traffic');
        if(!owner||index===3)assert.ok(recovered,'Expected reconnect or transfer did not occur');
        if(!owner||index===3)assert.ok(rtts.length>=2,'No client RTT observations');
        if(map==='20')assert.ok(winner.includes('联合'),'Alliance victory was not displayed');
        report.push({map,winner,seconds});
        assert.equal(await game.locator('#hqAgain').isVisible(),index===3?!owner:owner);
        if(await game.locator('#hqAgain').isVisible()){await sleep(4000);await game.locator('#hqAgain').click();}
        await ready();
        return;
      }
    }
    if(!recovered&&(!owner||index===3)&&Date.now()-begin>(index===3?(owner?18500:7500):11000)){
      await interrupt(index);
      recovered=true;
    }
    await sleep(900);
  }
  throw Error('Match did not finish within time budget');
}
try{
  await chart();
  const code=owner?'':readFileSync('room.txt','utf8').trim();
  if(!owner)assert.ok(/^[A-Z0-9]{6}$/.test(code),'Invalid room invitation');
  await page.goto(site+(owner?'':'?room='+code),{waitUntil:'domcontentloaded'});
  await page.fill('#hqName',owner?'Dune':'Reef');
  const began=Date.now();
  await page.click(owner?'#hqCreate':'#hqJoin');
  await ready();
  defaultRoute();
  const key=await page.innerText('#hqRoomCode'),link=await network();
  assert.ok(/^[A-Z0-9]{6}$/.test(key)&&(owner||code===key),'Different room');
  console.log('Lobby reached',role,'in ms',Date.now()-began,JSON.stringify(link));
  assert.equal(link.rtc,true);
  if(owner){
    assert.ok(link.host&&traffic.host>0,'Host did not register a public relay');
    await configure(...battles[0]);
    writeFileSync('room.txt',key);
  }else{
    assert.ok(link.offers>0,'Browser did not attempt a direct offer');
    assert.ok(!link.host&&link.path==='relay'&&traffic.join>0,'No automatic RTC fallback');
  }
  await page.waitForFunction(()=>document.querySelector('#hqCount')?.textContent.startsWith('2 /'),null,{timeout:140000});
  for(const [i,[map,tickets]] of battles.entries()){
    if(i>0&&owner)await configure(map,tickets);
    await fight(i+1,map,tickets);
    assert.ok(await page.innerText('#hqRoomCode')===key,'Changed room after rematch');
  }
  assert.deepEqual(errors,[]);
  writeFileSync(role+'.json',JSON.stringify(report));
  console.log('All three public matches completed');
}catch(e){
  console.log('Failed',e.name,e.message.split('\n')[0].replace(/https?:\/\/\S+|wss?:\/\/\S+|[A-Z0-9]{6}/g,'******'));
  console.log('Network',JSON.stringify(traffic),JSON.stringify(await network().catch(()=>null)));
  process.exitCode=1;
}finally{await browser.close();}
