// Проверка: ведущий + 2 игрока проходят всю игру (сервер: NEXT_DELAY=20 npm start)
const W=require('ws'),assert=require('assert'),Q=require('./questions');
const open=()=>new Promise(r=>{const w=new W('ws://localhost:'+(process.env.PORT||3000));w.on('open',()=>r(w))});
const tx=(w,m)=>w.send(JSON.stringify(m));
(async()=>{
  const h=await open(),a=await open(),b=await open();let code,joined=0,started=false,answered=0,kicked=false;
  b.on('message',d=>{const m=JSON.parse(d);if(m.type==='gone')kicked=true});
  h.on('message',d=>{const m=JSON.parse(d);
    if(m.type==='hosted'){code=m.code;tx(a,{type:'join',code,name:'Аня'});tx(b,{type:'join',code,name:'Боря'})}
    if(m.type!=='state')return;
    if(m.phase==='lobby'&&m.players.length===2&&!started){started=true;tx(h,{type:'start'})}
    if(m.phase==='end'&&!this.done){this.done=true;
      assert.strictEqual(answered,40);assert(m.players[0].score>5000);
      tx(h,{type:'kick',id:m.players[1].id});tx(h,{type:'restart'});
      setTimeout(()=>{assert(kicked);console.log('OK: в базе',Q.length,'вопросов, очки',m.players.map(p=>p.score));process.exit()},200);
    }
  });
  a.on('message',d=>{const m=JSON.parse(d);
    if(m.type==='state'&&m.phase==='question'&&m.me.choice===null&&m.num>answered){
      answered=m.num;const q=Q.find(x=>x.q===m.q.text),c=m.q.options.indexOf(q.options[0]);
      tx(a,{type:'answer',num:m.num,choice:c});tx(a,{type:'answer',num:m.num,choice:(c+1)%4});
      tx(b,{type:'answer',num:m.num,choice:(c+1)%4});
    }
  });
  tx(h,{type:'create'});setTimeout(()=>{console.log('FAIL timeout');process.exit(1)},30000);
})();
