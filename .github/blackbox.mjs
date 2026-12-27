// Black-box test of the published site, with a separate browser process per runner.
// No game internals, account data, screenshots or candidate addresses in logs.
import {chromium} from 'playwright-core';
import {readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
const site='https://kinray7.github.io/total-advanced-warfare/';
const owner=process.argv[2]==='host';
const migrate=process.env.MIGRATE==='true';
const browser=await chromium.launch({headless:true,channel:'chrome',args:[
  '--mute-audio','--enable-unsafe-swiftshader','--disable-dev-shm-usage','--disable-background-timer-throttling'
]});
const page=await browser.newPage({viewport:{width:960,height:640}});
page.setDefaultTimeout(70000);
const errors=[];
page.on('pageerror',e=>{errors.push(e.name);console.log('Browser error:',e.name)});
page.on('response',r=>{ if (r.url().startsWith(site)&&r.status()>=400)console.log('HTTP',r.status(),new URL(r.url()).pathname); });
await page.addInitScript(()=>{
  Object.defineProperty(Element.prototype,'requestPointerLock',{value:undefined});
  Object.defineProperty(Element.prototype,'webkitRequestPointerLock',{value:undefined});
  const RTC=window.RTCPeerConnection;
  window.connections=[];
  window.candidates=new Set();
  window.RTCPeerConnection=class extends RTC {
    constructor(...args){
      super(...args);
      window.connections.push(this);
      this.addEventListener('icecandidate',e=>{if(e.candidate)window.candidates.add(e.candidate.type)});
    }
  };
});
const stats=()=>page.evaluate(async()=>{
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
});
const game=page.frameLocator('#webBattle');
const ready=()=>page.waitForSelector('#hqReady');
async function configure(map,tickets){
  await page.selectOption('#sb-map',map);
  await page.waitForFunction(m=>document.querySelector('#sb-map').value===m,map);
  await sleep(800);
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
  const begin=Date.now();
  let handoff=false, peak=0, engaged=false;
  const rtts=[];
  console.log('Field',index,JSON.stringify(await stats()));
  while(Date.now()-begin<195000){
    if(await game.locator('#modal h2').isVisible()){
      const result=await game.locator('#modal h2').first().innerText();
      if(/胜利|战斗结束/.test(result)) {
        rtts.sort((a,b)=>a-b);
        console.log('Result',index,result,'at',await game.locator('#clock').innerText(),
          'wall',Math.round((Date.now()-begin)/1000),'s, RTT median/p95 (ms)',rtts[Math.floor(rtts.length/2)],rtts[Math.floor(rtts.length*.95)],
          'received KiB',Math.round(peak/1024),'errors',errors.length);
        assert.ok(engaged && peak>6000,'A real WebRTC session was not observed');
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
      await game.locator('#enter').click({timeout:5000});
      await page.keyboard.down('w'); await page.mouse.move(440,303);await page.mouse.down();
      await sleep(1600); await page.mouse.up(); await page.keyboard.up('w');
      if(await game.locator('body.pilot').count())await page.keyboard.press('f');
      engaged=true;
      console.log('Pilot controls sent',index,JSON.stringify(network));
    }
    if(migrate && index===3 && !handoff && Date.now()-begin>15000){
      handoff=true;
      if(owner){
        console.log('Host reload at',await game.locator('#clock').innerText());
        await page.reload();
        await page.waitForSelector('#webBattle');
        console.log('Former host rejoined',JSON.stringify(await stats()));
      }else{
        await page.waitForFunction(()=>document.querySelector('#hqConnection')?.textContent.includes('网页主机'));
        await page.waitForSelector('#webBattle');
        await sleep(3000);
        console.log('Promoted guest at',await game.locator('#clock').innerText());
      }
    }
    await sleep(950);
  }
  throw Error('Match did not finish within time budget');
}
try{
  const code=owner?'':readFileSync('room.txt','utf8').trim();
  if(!owner)assert.match(code,/^[A-Z0-9]{6}$/);
  await page.goto(site+(owner?'':'?room='+code),{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.querySelector('#hqConnection')?.textContent.includes('WebRTC'));
  await page.fill('#hqName',owner?'Dune':'Reef');
  await page.click(owner?'#hqCreate':'#hqJoin');
  await ready();
  if(owner){
    await configure('8',45);
    const key=await page.innerText('#hqRoomCode');
    assert.match(key,/^[A-Z0-9]{6}$/);
    writeFileSync('room.txt',key);
  }
  console.log('Lobby reached',process.argv[2]);
  await page.waitForFunction(()=>document.querySelector('#hqCount')?.textContent.startsWith('2 /'),null,{timeout:140000});
  await fight(1);
  if(owner)await configure('20',60);
  await fight(2);
  if(owner)await configure('normandy',100);
  await fight(3);
  assert.deepEqual(errors,[]);
  console.log('All three public matches completed');
}catch(e){
  console.log('Failed',e.name, e.message.split('\n')[0].replace(/[A-Z0-9]{6}/g,'******'));
  console.log('Network',JSON.stringify(await stats().catch(()=>null)));
  console.log('Lobby status',await page.evaluate(()=>['hqLoginTip','hqConnection','hqWaitLabel'].map(k=>document.getElementById(k)?.textContent?.slice(0,60))).catch(()=>null));
  process.exitCode=1;
}finally{await browser.close();}
