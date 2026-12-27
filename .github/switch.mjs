// Black-box network fixture. A single loopback socket, no files, outbound
// connections, game code or persistence. Bind public tests to a random path.
import {WebSocketServer} from 'ws';
import {createServer} from 'node:http';
export async function startSwitch(port=0,path=''){
  const http=createServer((_,res)=>res.writeHead(404).end());
  const wss=new WebSocketServer({server:http,maxPayload:16384,perMessageDeflate:false});
  const rooms=new Map();
  const send=(s,data)=>{
    if(s.readyState!==1)return;
    if(s.bufferedAmount>2*1024*1024)return s.terminate();
    s.send(data);
  };
  wss.on('connection',(ws,req)=>{
    ws.on('error',()=>ws.terminate());
    if(!req.url.startsWith(path+'/')||wss.clients.size>128)return ws.close(4103);
    const m=/^\/([A-Z0-9]{6})\/(host|join)$/.exec(req.url.slice(path.length));
    if(!m)return ws.close(4103);
    const [,name,role]=m, host=role==='host';
    let room=rooms.get(name);
    if(host&&room)return ws.close(4101);
    if(!host&&(!room||room.links.size>=20))return ws.close(4104);
    if(host){
      room={owner:ws,links:new Map(),seq:0};
      rooms.set(name,room);
      send(ws,'ok');
    }
    const id=host?0:++room.seq;
    if(!host){
      if(id>65535)return ws.close(4104);
      room.links.set(id,ws);
      send(room.owner,'+'+id);
      send(ws,'+'+id);
    }
    ws.on('message',(data,binary)=>{
      if(rooms.get(name)!==room)return;
      if(!binary){
        if(data.length>6||!/^-[0-9]+$/.test(data.toString()))return ws.close(4103);
        if(host)room.links.get(-Number(data.toString()))?.close();
        else ws.close();
        return;
      }
      if(data.length<4)return ws.close(4103);
      if(host){
        const dest=room.links.get(data.readUInt16BE());
        if(dest)send(dest,data);
      }else{
        // A client can only talk to its own host, under its assigned id.
        data.writeUInt16BE(id);
        send(room.owner,data);
      }
    });
    ws.on('close',()=>{
      if(host){
        rooms.delete(name);
        for(const guest of room.links.values())guest.close(4100);
      }else if(room.links.delete(id))send(room.owner,'-'+id);
    });
    ws.alive=true;
    ws.on('pong',()=>ws.alive=true);
  });
  const timer=setInterval(()=>{
    for(const client of wss.clients){
      if(!client.alive)client.terminate();
      else {client.alive=false;client.ping();}
    }
  },6000);
  timer.unref();
  await new Promise((resolve,reject)=>http.on('error',reject).listen(port,'127.0.0.1',resolve));
  return {port:http.address().port,close(){
    clearInterval(timer);
    for(const s of wss.clients)s.terminate();
    wss.close();
    http.close();
  }};
}
if(import.meta.main)await startSwitch(Number(process.argv[2]||8790),process.argv[3]||'');
