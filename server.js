const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const{WebSocketServer}=require('ws'),QR=require('qrcode');
const Q=require('./questions');
const rooms=new Map(),PAUSE=Number(process.env.NEXT_DELAY||25000);
const PORT=Number(process.env.PORT)||3000;
// index.html ищем в public/, а если при загрузке на GitHub папка потерялась, то в корне
const PAGE=[path.join(__dirname,'public','index.html'),path.join(__dirname,'index.html')].find(f=>fs.existsSync(f));
if(!PAGE)console.error('ОШИБКА: не найден public/index.html — проверьте, что папка public загружена в репозиторий');
const server=http.createServer((req,res)=>{
  const url=req.url.split('?')[0];
  const out=(code,type,body)=>{res.writeHead(code,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-cache'});res.end(body)};
  if(url==='/health')return out(PAGE?200:500,'application/json',JSON.stringify({status:PAGE?'ok':'no index.html',rooms:rooms.size,uptime:Math.round(process.uptime())}));
  if(url==='/favicon.ico')return out(204,'image/x-icon');
  if(url!=='/'&&url!=='/index.html')return out(404,'text/plain','Страница не найдена');
  fs.readFile(PAGE||'',(e,d)=>e?out(500,'text/plain','Не найден public/index.html'):out(200,'text/html',d));
});
// публичный адрес для QR: PUBLIC_URL, домен Railway/Render или адрес, с которого открыт экран ведущего
function publicUrl(req){
  const d=process.env.PUBLIC_URL||process.env.RAILWAY_PUBLIC_DOMAIN||process.env.RENDER_EXTERNAL_URL;
  const u=req.headers.origin||d||(req.headers['x-forwarded-proto']||'http')+'://'+req.headers.host;
  const best=process.env.PUBLIC_URL||(/\/\/(localhost|127\.|0\.0\.0\.0)/.test(u)&&d?d:u);
  return(/^https?:\/\//.test(best)?best:'https://'+best).replace(/\/+$/,'');
}
const wss=new WebSocketServer({server,maxPayload:2048});
const send=(ws,m)=>ws&&ws.readyState===1&&ws.send(JSON.stringify(m));
const id=()=>crypto.randomBytes(12).toString('hex');

function view(r,me){
  const q=Q[r.order[r.i]],shown=r.phase==='question'||r.phase==='reveal';
  const players=[...r.players.values()].map(p=>({id:p.id,name:p.name,score:p.score,online:p.ws?.readyState===1,answered:!!p.answer,gain:r.phase==='reveal'?p.gain:0})).sort((a,b)=>b.score-a.score);
  const s={type:'state',code:r.code,phase:r.phase,num:r.i+1,total:r.order.length,cfg:r.cfg,paused:r.paused,
    left:r.phase==='question'?(r.paused?r.remaining:r.deadline-Date.now()):0,players};
  if(shown)s.q={text:q.q,category:q.category,round:q.type,time:r.dur,note:r.phase==='reveal'?q.note:'',counts:r.phase==='reveal'?r.counts:null,fastest:r.phase==='reveal'?r.fastest:'',points:q.points,options:r.opts,correct:r.phase==='reveal'?r.correct:null};
  if(me)s.me={id:me.id,score:me.score,choice:me.answer?.choice??null,gain:r.phase==='reveal'?me.gain:0,place:players.findIndex(p=>p.id===me.id)+1};
  else s.qr=r.qr,s.link=r.link;
  return s;
}
function sync(r){r.used=Date.now();send(r.host,view(r));for(const p of r.players.values())send(p.ws,view(r,p))}
function timer(r,ms,fn){clearTimeout(r.timer);r.deadline=Date.now()+ms;r.fn=fn;r.timer=setTimeout(fn,ms)}
function next(r){
  if(r.i+1>=r.order.length)return finish(r);
  r.i++;r.phase='question';r.paused=false;
  const q=Q[r.order[r.i]];
  const mix=q.options.map((t,i)=>[crypto.randomInt(1e6),t,i]).sort((a,b)=>a[0]-b[0]);
  r.opts=mix.map(x=>x[1]);r.correct=mix.findIndex(x=>x[2]===q.correct);
  for(const p of r.players.values())p.answer=null,p.gain=0;
  r.dur=Math.round(q.time*r.cfg.mult);timer(r,r.dur*1000,()=>reveal(r));sync(r);
}
function reveal(r){
  if(r.phase!=='question')return;
  const q=Q[r.order[r.i]];
  for(const p of r.players.values()){
    const a=p.answer;
    p.gain=a&&a.choice===r.correct?q.points+(q.type==='Раунд на скорость'?Math.round(100*a.left/(r.dur*1000)):Math.round(50*a.left/(r.dur*1000))):0;
    p.score+=p.gain;
  }
  r.counts=[0,1,2,3].map(c=>[...r.players.values()].filter(p=>p.answer?.choice===c).length);
  r.fastest=[...r.players.values()].filter(p=>p.gain).sort((a,b)=>b.answer.left-a.answer.left)[0]?.name||'';
  r.phase='reveal';r.paused=false;timer(r,r.cfg.pause,()=>next(r));sync(r);
}
function finish(r){clearTimeout(r.timer);r.phase='end';r.paused=false;sync(r)}
function pickOrder(n){const all=Q.map((q,i)=>i),fin=all.filter(i=>Q[i].type==='Финальный раунд');
  const rest=all.filter(i=>!fin.includes(i)).map(i=>[Math.random(),i]).sort((a,b)=>a[0]-b[0]).map(x=>x[1]);
  return[...rest.slice(0,n-fin.length).sort((a,b)=>a-b),...fin]}
function reset(r){clearTimeout(r.timer);r.phase='lobby';r.i=-1;r.paused=false;r.order=pickOrder(r.cfg.count);for(const p of r.players.values())p.score=0,p.gain=0,p.answer=null}

wss.on('connection',(ws,req)=>{
  ws.alive=true;ws.on('pong',()=>ws.alive=true);ws.on('error',()=>{});
  ws.on('message',async raw=>{
    let m;try{m=JSON.parse(raw)}catch{return}
    if(!m||typeof m!=='object')return;
    if(m.type==='create'){
      if(rooms.size>=200)return send(ws,{type:'error',text:'Сервер переполнен'});
      let code;do code=String(crypto.randomInt(100000,1000000));while(rooms.has(code));
      const origin=publicUrl(req);
      const r={code,key:id(),players:new Map(),host:ws,cfg:{count:40,mult:1,pause:PAUSE},link:`${origin}/?room=${code}`};
      r.qr=await QR.toDataURL(r.link,{margin:1,width:360});
      reset(r);rooms.set(code,r);ws.room=r;ws.isHost=true;
      send(ws,{type:'hosted',code,key:r.key});return sync(r);
    }
    if(m.type==='rehost'||m.type==='join'){
      const r=rooms.get(String(m.code));
      if(!r)return send(ws,{type:'gone',text:'Комната не найдена. Проверьте код.'});
      if(m.type==='rehost'){
        if(m.key!==r.key)return send(ws,{type:'gone',text:'Нет доступа к комнате'});
        r.host=ws;ws.room=r;ws.isHost=true;return sync(r);
      }
      let p=[...r.players.values()].find(p=>p.token===m.token);
      if(!p){
        const name=String(m.name||'').trim().slice(0,16);
        if(!name)return send(ws,{type:'gone',text:'Введите имя'});
        if(r.players.size>=50)return send(ws,{type:'gone',text:'В комнате нет мест'});
        if([...r.players.values()].some(p=>p.name.toLowerCase()===name.toLowerCase()))return send(ws,{type:'gone',text:'Это имя уже занято'});
        p={id:id(),token:id(),name,score:0,gain:0,answer:null};r.players.set(p.id,p);
      }
      p.ws=ws;ws.room=r;ws.player=p;
      send(ws,{type:'joined',token:p.token,code:r.code});return sync(r);
    }
    const r=ws.room;if(!r)return;
    if(ws.isHost&&r.host===ws){
      if(m.type==='config'){
        if([20,40,70].includes(m.count))r.cfg.count=m.count;
        if([0.7,1,1.5,2].includes(m.mult))r.cfg.mult=m.mult;
        if([8000,15000,25000,45000].includes(m.pause))r.cfg.pause=m.pause;
        if(r.phase==='lobby')r.order=pickOrder(r.cfg.count);sync(r);
      }
      else if(m.type==='start'&&r.phase==='lobby'&&r.players.size)next(r);
      else if(m.type==='next'&&r.phase==='reveal')next(r);
      else if(m.type==='skip')reveal(r);
      else if(m.type==='pause'&&(r.phase==='question'||r.phase==='reveal')){
        if(r.paused){r.paused=false;timer(r,r.remaining,r.fn)}
        else{r.paused=true;r.remaining=Math.max(0,r.deadline-Date.now());clearTimeout(r.timer)}
        sync(r);
      }
      else if(m.type==='end')finish(r);
      else if(m.type==='restart'){reset(r);sync(r)}
      else if(m.type==='kick'){
        const p=r.players.get(m.id);if(!p)return;
        r.players.delete(p.id);send(p.ws,{type:'gone',text:'Ведущий отключил вас от игры'});
        if(p.ws)p.ws.room=null;sync(r);
      }
    }else if(ws.player&&m.type==='answer'){
      const p=ws.player;
      // защита: один ответ, только на текущий вопрос и только вовремя
      if(r.phase!=='question'||r.paused||p.answer||m.num!==r.i+1||![0,1,2,3].includes(m.choice)||Date.now()>r.deadline)return;
      p.answer={choice:m.choice,left:r.deadline-Date.now()};
      const on=[...r.players.values()].filter(p=>p.ws?.readyState===1);
      on.every(p=>p.answer)?reveal(r):sync(r);
    }
  });
  ws.on('close',()=>{if(ws.room)sync(ws.room)});
});
setInterval(()=>{
  for(const ws of wss.clients){if(!ws.alive){ws.terminate();continue}ws.alive=false;ws.ping()}
  for(const[c,r]of rooms)if(Date.now()-r.used>3*36e5){clearTimeout(r.timer);rooms.delete(c)}
},25000);
server.on('error',e=>{console.error('Не удалось запустить сервер:',e.message);process.exit(1)});
server.listen(PORT,'0.0.0.0',()=>console.log(`Сервер слушает 0.0.0.0:${PORT}`));
process.on('SIGTERM',()=>process.exit(0));
