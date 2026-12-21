import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../src/lib/syncResolver.ts';
const NOW=1_800_000_000_000, H=3_600_000, SINCE=NOW-10*H;
const lib=(id:string,o:any={})=>({mediaId:id,sourceId:'mangadex-es',type:'manga',url:'/'+id,title:'T'+id,category:'Default',addedAt:NOW-100*H,lastUpdatedAt:NOW-50*H,...o}) as any;
const prog=(m:string,u:string,pos:number,at:number,o:any={})=>({mediaId:m,sourceId:'mangadex-es',type:'manga',mediaTitle:'T'+m,mediaUrl:'/'+m,itemUrl:u,itemName:u,itemNumber:1,position:pos,total:100,completed:false,updatedAt:at,...o}) as any;
const ext=(id:string,type='manga',o:any={})=>({id,name:id,type,lang:'es',version:'1',baseUrl:'',supportsLatest:true,...o}) as any;
const L=(library:any[]=[],progress:any[]=[],o:any={})=>({library,progress,...o});
const run=(l:any,r:any,m:any={})=>S.reconcileSyncState(l,r,{now:NOW,lastSyncAt:SINCE,...m});
const deepFreeze=(o:any):any=>{if(o&&typeof o==='object'){Object.freeze(o);Object.values(o).forEach(deepFreeze)}return o};

test('progress: newest wins both ways; completed sticky; max position',()=>{
  assert.equal(run(L([],[prog('a','1',50,NOW-1*H)]),{progress:[prog('a','1',80,NOW-2*H)]}).mergedProgress[0].position,50);
  let r=run(L([],[prog('a','1',50,NOW-3*H)]),{progress:[prog('a','1',80,NOW-2*H)]});
  assert.equal(r.mergedProgress[0].position,80); assert.equal(r.plan.push.progress.length,0); assert.equal(r.plan.local.saveProgress.length,1);
  r=run(L([],[prog('a','1',3,NOW-1*H)]),{progress:[prog('a','1',99,NOW-9*H,{completed:true})]});
  assert.equal(r.mergedProgress[0].completed,true); assert.equal(r.mergedProgress[0].position,99); assert.equal(r.plan.push.progress.length,0); assert.equal(r.plan.local.saveProgress.length,1);
  assert.equal(r.interventions.length,0);
});
test('explicit reset: op with deleted row, travels, re-read afterwards, other device deletes',()=>{
  const done=prog('a','1',99,NOW-5*H,{completed:true});
  const op={kind:'progress-reset',mediaId:'a',itemUrl:'1',at:NOW-1*H};
  const r=run(L([],[]),{progress:[done]},{pendingOps:[op]});
  assert.equal(r.mergedProgress.length,0); assert.equal(r.plan.push.progress[0].resetAt,NOW-1*H); assert.equal(r.plan.local.saveProgress.length,0);
  const b=run(L([],[done]),{progress:r.plan.push.progress});
  assert.deepEqual(b.plan.local.deleteProgress,[{mediaId:'a',itemUrl:'1'}]); assert.equal(b.plan.push.progress.length,0);
  const a2=run(L([],[]),{progress:r.plan.push.progress}); assert.equal(a2.mergedProgress.length,0); assert.equal(a2.plan.push.progress.length,0);
  const re=run(L([],[prog('a','1',4,NOW-0.5*H)]),{progress:[done]},{pendingOps:[op]});
  assert.equal(re.mergedProgress[0].completed,false); assert.equal(re.mergedProgress[0].position,4);
});
test('clock skew: slow corrected, fast clamped',()=>{
  // local clock 5h behind: true time NOW, local now NOW-5H. local edit at local NOW-5.1H == true NOW-0.1H
  let r=run(L([],[prog('a','1',60,NOW-5.1*H)]),{progress:[prog('a','1',20,NOW-1*H)],serverTime:NOW},{now:NOW-5*H,lastSyncAt:SINCE-5*H});
  assert.equal(r.mergedProgress[0].position,60); assert.equal(r.autoResolved[0].kind,'clock-skew');
  // remote far future is clamped
  r=run(L([],[prog('a','1',60,NOW)]),{progress:[prog('a','1',20,NOW+900*H)],serverTime:NOW});
  assert.equal(r.mergedProgress[0].position,60); assert.ok(r.mergedProgress[0].updatedAt<=NOW);
  assert.ok(r.plan.push.progress[0].updatedAt>=NOW+900*H);
});
test('tombstones',()=>{
  let r=run(L([lib('z')],[],{tombstones:[{mediaId:'a',deletedAt:NOW-2*H}]}),{library:[lib('a',{lastUpdatedAt:NOW-1*H}),lib('z')]});
  assert.deepEqual(r.mergedLibrary.map(e=>e.mediaId),['z']); assert.equal(r.plan.push.deletedMediaIds[0].deletedAt,NOW-1*H);
  r=run(L([lib('z')],[],{tombstones:[{mediaId:'a',deletedAt:NOW-2*H}]}),{library:[lib('a',{addedAt:NOW-1*H,lastUpdatedAt:NOW-1*H}),lib('z')]});
  assert.equal(r.mergedLibrary.length,2); assert.equal(r.tombstones.length,0);
  r=run(L([lib('a')]),{deletedMediaIds:[{mediaId:'a',deletedAt:NOW-2*H}]});
  assert.deepEqual(r.plan.local.removeFromLibrary,['a']);
  r=run(L([lib('a',{addedAt:NOW-1*H,lastUpdatedAt:NOW-1*H})]),{deletedMediaIds:[{mediaId:'a',deletedAt:NOW-2*H}]});
  assert.equal(r.plan.push.library.length,1); assert.equal(r.tombstones.length,0);
});
test('restamp ledger: pulled title deleted elsewhere is not a re-add',()=>{
  const orig=lib('a'); const saved=lib('a',{addedAt:NOW-1*H,lastUpdatedAt:NOW-1*H});
  const applied=S.recordAppliedLibrary(S.emptyAppliedLedger(),[{saved,original:orig}]);
  const del={deletedMediaIds:[{mediaId:'a',deletedAt:NOW-2*H}]};
  assert.equal(run(L([saved]),del).mergedLibrary.length,1);
  assert.equal(run(L([saved]),del,{applied}).mergedLibrary.length,0);
  const p=prog('a','1',10,NOW-5*H), ps={...p,updatedAt:NOW-1*H};
  const ap=S.recordAppliedProgress(applied,[{saved:ps,original:p}]);
  assert.equal(run(L([],[ps]),{progress:[prog('a','1',20,NOW-3*H)]},{applied:ap}).mergedProgress[0].position,20);
});
test('wipe protection',()=>{
  const rl=[lib('a'),lib('b'),lib('c')], baseline={a:[1,'Default'],b:[1,'Default'],c:[1,'Default']};
  let r=run(L([],[],{tombstones:rl.map(e=>({mediaId:e.mediaId,deletedAt:NOW-1}))}),{library:rl},{lastSyncAt:undefined,baseline});
  assert.equal(r.mergedLibrary.length,3); assert.equal(r.plan.push.deletedMediaIds.length,0); assert.equal(r.tombstones.length,0);
  for(const local of [[],[lib('new')]]){ r=run(L(local),{library:rl},{baseline}); assert.equal(r.plan.push.deletedMediaIds.length,0); assert.equal(r.plan.local.addToLibrary.length,3);}
  // only some are missing, and nothing says the user removed them: lost, never deleted
  r=run(L([lib('a'),lib('b')]),{library:rl},{baseline}); assert.equal(r.plan.push.deletedMediaIds.length,0); assert.deepEqual(r.plan.local.addToLibrary.map(e=>e.mediaId),['c']);
  // explicit removal of all
  r=run(L([],[],{tombstones:rl.map(e=>({mediaId:e.mediaId,deletedAt:NOW-1}))}),{library:rl},{baseline}); assert.equal(r.plan.push.deletedMediaIds.length,3);
});
test('wipe protection: losing a database with a single title restores it',()=>{
  const r=run(L(),{library:[lib('a')]},{baseline:{a:[1,'Default']}});
  assert.deepEqual(r.plan.push.deletedMediaIds,[]); assert.deepEqual(r.tombstones,[]);
  assert.deepEqual(r.plan.local.addToLibrary.map(e=>e.mediaId),['a']); assert.deepEqual(r.mergedLibrary.map(e=>e.mediaId),['a']);
  assert.ok(r.autoResolved.some(a=>a.kind==='wipe-protection'));
});
test('wipe protection: removing the last title on purpose still reaches the cloud',()=>{
  const r=run(L([],[],{tombstones:[{mediaId:'a',deletedAt:NOW-1}]}),{library:[lib('a')]},{baseline:{a:[1,'Default']}});
  assert.deepEqual(r.plan.push.deletedMediaIds.map(d=>d.mediaId),['a']); assert.deepEqual(r.tombstones.map(t=>t.mediaId),['a']);
  assert.deepEqual(r.plan.local.addToLibrary,[]); assert.deepEqual(r.mergedLibrary,[]);
});
const ctx=(o:any={})=>({isAndroid:false,suwayomiEnabled:true,...o});
const ent=(sourceId:string,type='manga')=>({sourceId,type,title:'X',url:'/x'}) as any;
test('sources',()=>{
  const R=S.resolveCrossDeviceSource as any;
  assert.equal(R(ent('a'),[ext('a')],ctx()).status,'ready');
  for(const id of ['suwayomi:77','suwayomi::77']) assert.equal(R(ent('apk-manga::x.es.foo::77'),[ext(id)],ctx()).resolvedSourceId,id);
  assert.equal(R(ent('suwayomi:77'),[ext('apk-manga::x.es.foo::77')],ctx({isAndroid:true})).resolvedSourceId,'apk-manga::x.es.foo::77');
  assert.equal(R(ent('apk-anime::x.es.foo::77','anime'),[ext('aniyomi-bridge::77','anime')],ctx()).resolvedSourceId,'aniyomi-bridge::77');
  assert.equal(R(ent('apk-manga::eu.kanade.tachiyomi.extension.all.mangadex::4938773340256184018'),[ext('mangadex-es'),ext('mangadex-en')],ctx()).resolvedSourceId,'mangadex-es');
  assert.equal(R(ent('suwayomi:2522335540328470744'),[ext('webtoon-en')],ctx({isAndroid:true})).resolvedSourceId,'webtoon-en');
  assert.equal(R(ent('apk-anime::eu.kanade.tachiyomi.animeextension.en.miruro::5','anime'),[ext('miruro-en','anime')],ctx()).resolvedSourceId,'miruro-en');
  assert.equal(R(ent('apk-anime::eu.kanade.tachiyomi.animeextension.es.tioanimeh::754333127542778562','anime'),[ext('tioanime-es','anime')],ctx()).status,'missing');
  assert.equal(R(ent('apk-manga::eu.kanade.tachiyomi.extension.all.mangadex::1'),[ext('mangadex-en')],ctx()).status,'missing');
  const kinds=(x:any)=>x.intervention.actions.map((a:any)=>a.kind+(a.primary?'*':''));
  assert.deepEqual(kinds(R(ent('apk-manga::x.es.tumangaonline::9'),[],ctx())),['install-suwayomi*','migrate-search']);
  assert.deepEqual(kinds(R(ent('apk-manga::x.es.tumangaonline::9'),[],ctx({isAndroid:true,suwayomiEnabled:false}))),['install-apk*','migrate-search']);
  assert.deepEqual(kinds(R(ent('apk-anime::x.es.animemovil::9','anime'),[],ctx({animeBridgeEnabled:true}))),['install-anime-bridge*','migrate-search']);
  const n=R(ent('apk-anime::x.es.animemovil::9','anime'),[],ctx()); assert.deepEqual(kinds(n),['migrate-search*']); assert.match(n.intervention.hint,/activa Anime Bridge/);
  assert.equal(R(ent('suwayomi:9'),[ext('mangadex-es')],ctx()).status,'deferred');
  const catalog=[{repoId:'',repoName:'',name:'Tachiyomi: TuManga',pkg:'x.es.tm',apk:'a.apk',apkUrl:'https://h/a.apk',lang:'es',version:'1',code:1,nsfw:false,type:'manga',sources:[{name:'TuManga',lang:'es',id:'9',baseUrl:''}]}];
  const c=R(ent('suwayomi:9'),[ext('mangadex-es')],ctx({isAndroid:true,suwayomiEnabled:false,catalog})); assert.equal(c.intervention.actions[0].apk.apkUrl,'https://h/a.apk'); assert.equal(c.intervention.extensionName,'TuManga');
  const r=run(L([]),{library:['a','b','c'].map(i=>lib(i,{sourceId:'apk-manga::x.es.tm::9'}))},{installedExtensions:[ext('mangadex-es')],context:ctx()});
  assert.equal(r.interventions.length,1); assert.equal((r.interventions[0] as any).titles.length,3);
  assert.equal(run(L([]),{library:[lib('a',{sourceId:'apk-manga::x.es.tm::9'})]},{installedExtensions:[ext('mangadex-es')],context:ctx(),snoozed:[r.interventions[0].id]}).interventions.length,0);
});
test('sources of a restored backup: found by their number, and one notice for all that are missing',()=>{
  const R=S.resolveCrossDeviceSource as any;
  assert.deepEqual(S.parseSourceId('backup:77'),{family:'backup',numericId:'77'});
  assert.equal(R(ent('backup:77'),[ext('apk-manga::x.es.foo::77')],ctx({isAndroid:true})).resolvedSourceId,'apk-manga::x.es.foo::77');
  assert.equal(R(ent('backup:77'),[ext('suwayomi:77')],ctx()).lookup,'title');
  assert.equal(R(ent('backup:4938773340256184018'),[ext('mangadex-es')],ctx()).resolvedSourceId,'mangadex-es');
  assert.equal(R(ent('backup:77'),[ext('mangadex-es')],ctx({suwayomiOnline:false})).status,'deferred');
  const library=[lib('a',{sourceId:'backup:1'}),lib('b',{sourceId:'backup:2'}),lib('c',{sourceId:'backup:2'}),lib('d',{sourceId:'backup:3'})];
  const meta={installedExtensions:[ext('mangadex-es')],context:ctx({backupNames:{'backup:1':'Lector Manga','backup:2':'TuMangaOnline'}})};
  const {interventions}=run(L([]),{library},meta); const [one]=interventions as any[];
  assert.equal(interventions.length,1); assert.deepEqual(one.mediaIds.sort(),['a','b','c','d']); assert.deepEqual(one.sources.sort(),['Lector Manga','TuMangaOnline']);
  assert.doesNotMatch(JSON.stringify(one),/propia|impórtala/);
  const single=run(L([]),{library:[lib('a',{sourceId:'backup:1'})]},meta).interventions as any[];
  assert.equal(single.length,1); assert.equal(single[0].extensionName,'Lector Manga'); assert.match(single[0].hint,/Instala su extensión/);
});
test('anime bridge',()=>{
  const R=S.resolveCrossDeviceSource as any;
  const kinds=(x:any)=>x.intervention.actions.map((a:any)=>a.kind+(a.primary?'*':''));
  const apk=ent('apk-anime::x.es.foo::9','anime'), bridge=ent('aniyomi-bridge::9','anime'), others=[ext('jkanime-es','anime')];
  const on=(o:any={})=>ctx({animeBridgeEnabled:true,animeBridgeOnline:true,...o});
  const catalog=[{repoId:'',repoName:'',name:'Aniyomi: Foo',pkg:'x.es.foo',apk:'a.apk',apkUrl:'https://h/a.apk',iconUrl:'https://h/a.png',lang:'es',version:'1',code:1,nsfw:false,type:'anime',sources:[{name:'Foo',lang:'es',id:'9',baseUrl:''}]}];
  // Android can use both places, and the phone goes first.
  assert.deepEqual(kinds(R(apk,others,on({isAndroid:true}))),['install-apk*','install-anime-bridge','migrate-search']);
  const found=R(bridge,others,on({catalog})); assert.deepEqual(kinds(found),['install-anime-bridge*','migrate-search']); assert.equal(found.intervention.actions[0].apk.iconUrl,'https://h/a.png');
  assert.equal(R(bridge,[ext('apk-anime::x.es.foo::9','anime')],on({isAndroid:true})).resolvedSourceId,'apk-anime::x.es.foo::9');
  // Unreachable is not uninstalled, but a phone can still install the APK.
  const down=on({animeBridgeOnline:false});
  assert.equal(R(bridge,others,down).status,'deferred'); assert.equal(R(apk,others,down).status,'deferred');
  assert.equal(R(apk,others,{...down,isAndroid:true}).status,'missing');
  assert.equal(R(bridge,others,ctx({animeBridgeEnabled:false,animeBridgeOnline:false})).status,'missing');
  assert.equal(R(ent('suwayomi:9'),[ext('mangadex-es')],on({suwayomiOnline:true,animeBridgeOnline:false})).status,'missing');
  // Without a session it cannot be asked, and only admins install.
  const login=on({animeBridgeOnline:undefined,animeBridgeBlocked:'login'});
  assert.equal(R(bridge,others,login).status,'deferred');
  const l=R(apk,others,login); assert.deepEqual(kinds(l),['migrate-search*']); assert.match(l.intervention.hint,/inicia sesión/);
  const m=R(apk,others,on({animeBridgeBlocked:'admin'})); assert.deepEqual(kinds(m),['migrate-search*']); assert.match(m.intervention.hint,/administrador/);
});
test('a bridge without a session asks to sign in instead of looking down',()=>{
  const R=S.resolveCrossDeviceSource as any;
  const kinds=(x:any)=>x.intervention.actions.map((a:any)=>a.kind);
  const out=ctx({suwayomiBlocked:'login',animeBridgeEnabled:true,animeBridgeBlocked:'login'});
  for(const [entry,others] of [[ent('suwayomi:9'),[ext('mangadex-es')]],[ent('aniyomi-bridge::9','anime'),[ext('jkanime-es','anime')]]] as const){
    const signedOut=R(entry,others,out); assert.deepEqual([signedOut.status,signedOut.login],['deferred',true]); assert.match(signedOut.reason,/Inicia sesión/); assert.doesNotMatch(signedOut.reason,/no responde/);
    const down=R(entry,others,ctx({suwayomiOnline:false,animeBridgeEnabled:true,animeBridgeOnline:false})); assert.deepEqual([down.status,down.login],['deferred',false]); assert.match(down.reason,/no responde/);
  }
  // Installing there would be refused too. A phone does not need it.
  const pc=R(ent('apk-manga::x.es.foo::9'),[ext('mangadex-es')],out); assert.deepEqual(kinds(pc),['migrate-search']); assert.match(pc.intervention.hint,/inicia sesión/);
  assert.deepEqual(kinds(R(ent('apk-manga::x.es.foo::9'),[ext('mangadex-es')],{...out,isAndroid:true})),['install-apk','migrate-search']);
});
test('the session only reaches the Anime Bridge of its own server',async()=>{
  const {animeBridgeAccess:access,animeBridgeTokenFor:token,DEFAULT_ANIME_BRIDGE_URL:url}=await import('../src/lib/socialClient.ts');
  const session=(role:string,serverUrl='https://kaniyomi.ishiroart.com')=>({token:'t',serverUrl,user:{id:'u',role}}) as any;
  for(const same of [url,`${url}/`,`${url}/api/health`,' ']) assert.equal(token(same,session('member')),'t',same);
  for(const other of [`${url}-evil`,'https://evil.test/aniyomi',url.replace('https:','http:'),url.replace('/aniyomi','/suwayomi')]) assert.equal(token(other,session('admin')),'',other);
  assert.equal(token(url,null),'');
  assert.deepEqual([access(url,null),access(url,session('admin','https://other.test')),access(url,session('member')),access(url,session('admin'))],['login','login','admin','ok']);
  assert.equal(access('http://192.168.1.5:4568',null),'ok');
});
const C=(l:string,r:string,m:any={},o:any={})=>run(L([lib('a',{category:l,lastUpdatedAt:NOW-1*H,...o.l})]),{library:[lib('a',{category:r,lastUpdatedAt:NOW-2*H,...o.r})]},m);
test('categories',()=>{
  let r=C('Al Día','Completados'); assert.equal(r.interventions[0].kind,'category-conflict'); assert.equal(r.plan.push.library.length,0); assert.deepEqual(r.unsettledMediaIds,['a']);
  assert.equal(C('Default','Completados').mergedLibrary[0].category,'Completados');
  r=C('Al Día','Por defecto'); assert.equal(r.mergedLibrary[0].category,'Al Día'); assert.equal(r.plan.push.library.length,1);
  assert.equal(C('al día','Al Día').interventions.length,0);
  r=C('A','B',{baseline:{a:[1,'A']}}); assert.equal(r.mergedLibrary[0].category,'B'); assert.deepEqual(r.plan.local.setCategory,[{mediaId:'a',category:'B'}]);
  r=C('Default','A',{baseline:{a:[1,'A']}}); assert.equal(r.mergedLibrary[0].category,'Default');
  assert.equal(C('B','C',{baseline:{a:[1,'A']}},{l:{lastUpdatedAt:1},r:{lastUpdatedAt:1}}).interventions.length,1);
  assert.equal(C('B','C',{lastSyncAt:undefined}).interventions.length,0);
  // choices settle it
  const it=C('B','C').interventions[0] as any;
  for(const ch of ['keep-local','use-remote'] as const){const p=S.planInterventionChoice(it,ch,NOW); const l=lib('a',{category:p.setCategory!.category,lastUpdatedAt:NOW-1*H});
    const n=run(L([l]),{library:[lib('a',{category:'C',lastUpdatedAt:NOW-2*H})]},{pendingOps:p.ops}); assert.equal(n.interventions.length,0); assert.equal(n.mergedLibrary[0].category,ch==='keep-local'?'B':'C');}
  // created cats + baseline
  r=run(L([],[],{categories:[{id:4,name:'X',type:'manga',sortOrder:2,hidden:false}]}),{library:[lib('a',{category:'Y'})]});
  assert.deepEqual(r.plan.local.createCategories,[{name:'Y',type:'manga'}]); assert.equal(r.mergedCategories[1].sortOrder,3);
  assert.deepEqual(S.buildSyncBaseline([lib('a'),lib('b')],['a'],{a:[1,'Z']}).a,[1,'Z']);
});
test('duplicates and merge by number',()=>{
  const mine=lib('a',{title:'Solo Leveling: Ragnarök'}), other=lib('b',{title:'solo leveling ragnarok',sourceId:'apk-manga::p::1'});
  const r=run(L([mine]),{library:[other]}); assert.equal(r.interventions[0].kind,'duplicate-title'); assert.equal(r.mergedLibrary.length,2);
  assert.equal(run(L([mine,other]),{library:[other]}).interventions.length,0);
  assert.notEqual(S.normalizeTitle('がき'),S.normalizeTitle('かき')); assert.equal(S.normalizeTitle('!!!'),'!!!');
  const p=S.planInterventionChoice(r.interventions[0] as any,'merge',NOW,{progress:[prog('b','x1',9,5,{itemNumber:1,completed:true}),prog('b','x2',9,5,{itemNumber:2}),prog('b','x3',9,5,{itemNumber:3}),prog('a','y1',2,9,{itemNumber:1})],targetItems:[{number:2,url:'y2',name:'n2'} as any]});
  assert.deepEqual(p.saveProgress.map(s=>[s.mediaId,s.itemUrl,s.completed]).sort(),[['a','y1',true],['a','y2',false]]); assert.equal(p.unmatched.length,1); assert.deepEqual(p.removeFromLibrary,['b']);
  assert.equal(p.ops.at(-1)!.kind,'library-delete');
});
test('progress conflict only from another device, choice settles',()=>{
  const l=prog('a','1',10,NOW-1*H), rr=prog('a','1',90,NOW-2*H,{deviceId:'other'});
  assert.equal(run(L([],[l]),{progress:[prog('a','1',90,NOW-2*H)]},{deviceId:'me'}).interventions.length,0);
  const r=run(L([],[l]),{progress:[rr]},{deviceId:'me'}); assert.equal(r.interventions.length,1); assert.equal(r.mergedProgress[0].position,10);
  for(const [c,pos] of [['merge',90],['keep-local',10],['use-remote',90]] as const){const p=S.planInterventionChoice(r.interventions[0] as any,c,NOW); const n=run(L([],[p.saveProgress[0]]),{progress:[rr]},{deviceId:'me',pendingOps:p.ops}); assert.equal(n.interventions.length,0); assert.equal(n.mergedProgress[0].position,pos);}
});
test('queue',()=>{
  const op=(at:number,pos:number,o:any={}):any=>({kind:'progress',at,entry:prog('a','1',pos,at,o)});
  let q=S.enqueuePendingOp([],op(1,9,{completed:true})); const sent=q; q=S.enqueuePendingOp(q,op(2,3)); assert.equal(q.length,1); assert.equal((q[0] as any).entry.completed,true);
  assert.equal(S.acknowledgePendingOps(q,sent).length,1); assert.equal(S.acknowledgePendingOps(q,q).length,0);
  q=S.enqueuePendingOp([{kind:'category-set',mediaId:'a',category:'X',at:1}],{kind:'library-delete',mediaId:'a',at:2}); assert.equal(q.length,1);
  const st=L([lib('a')],[prog('a','1',1,NOW-9*H)]); const ops:any=[op(NOW-H,40),{kind:'category-set',mediaId:'a',category:'X',at:NOW-H}];
  const once=S.applyPendingOps(st,ops); assert.deepEqual(S.applyPendingOps(once,ops),once);
  S.queuePendingOp(ops[0]); S.queuePendingOp(ops[0]); assert.equal(S.readPendingOps().length,1); S.confirmPendingOps([ops[0]]); assert.equal(S.readPendingOps().length,0);
  S.recordTombstone('a','u1',5); S.recordTombstone('a','u2',6); S.saveTombstones([],'u1'); assert.deepEqual(S.readTombstones('u1').length,0); assert.equal(S.readTombstones('u2').length,1);
});
test('malformed input, no mutation',()=>{
  assert.doesNotThrow(()=>S.reconcileSyncState({library:[null,{},1] as any,progress:[null,{}] as any,tombstones:[null] as any,categories:[null] as any},{library:null,progress:'x',deletedMediaIds:[{}]} as any,{pendingOps:[null,{kind:'?'},{kind:'progress',at:1}] as any}));
  assert.doesNotThrow(()=>S.reconcileSyncState({} as any,{}));
  assert.doesNotThrow(()=>run(deepFreeze(L([lib('a',{category:'B'})],[prog('a','1',1,5)],{tombstones:[{mediaId:'q',deletedAt:4}],categories:[]})),deepFreeze({library:[lib('a'),lib('b')],progress:[prog('a','1',5,6)]}),deepFreeze({pendingOps:[{kind:'category-set',mediaId:'a',category:'D',at:NOW-1}]})));
});
// server LWW simulation; random two-device convergence
test('fuzz: two devices converge and are idempotent',()=>{
  let seed=1; const rnd=(n:number)=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed%n};
  for(let k=0;k<400;k++){
    let t=NOW; const srv={lib:new Map<string,any>(),del:new Map<string,number>(),pr:new Map<string,any>()};
    const dev=[0,1].map(i=>({id:'d'+i,lib:new Map<string,any>(),pr:new Map<string,any>(),tomb:[] as any[],last:0,base:null as any,applied:S.emptyAppliedLedger()}));
    const conflicts:any[]=[];
    const sync=(d:any)=>{t+=1000; const res=S.reconcileSyncState({library:[...d.lib.values()],progress:[...d.pr.values()],tombstones:d.tomb},{library:[...srv.lib.values()],progress:[...srv.pr.values()],deletedMediaIds:[...srv.del].map(([mediaId,deletedAt])=>({mediaId,deletedAt})),serverTime:t},{now:t,lastSyncAt:d.last||undefined,baseline:d.base,applied:d.applied,deviceId:d.id});
      const p=res.plan; t+=10;
      for(const id of p.local.removeFromLibrary)d.lib.delete(id);
      for(const e of p.local.addToLibrary){const s={...e,addedAt:t,lastUpdatedAt:t};d.lib.set(e.mediaId,s);d.applied=S.recordAppliedLibrary(d.applied,[{saved:s,original:e}])}
      for(const c of p.local.setCategory)d.lib.get(c.mediaId).category=c.category;
      for(const e of p.local.saveProgress){const s={...e,updatedAt:t};d.pr.set(S.progressKey(e),s);d.applied=S.recordAppliedProgress(d.applied,[{saved:s,original:e}])}
      for(const e of p.push.library){const c=srv.lib.get(e.mediaId),x=srv.del.get(e.mediaId); if(x!==undefined?e.lastUpdatedAt>x:(!c||e.lastUpdatedAt>=c.lastUpdatedAt)){srv.lib.set(e.mediaId,e);srv.del.delete(e.mediaId)}else assert.fail('stale lib push')}
      for(const x of p.push.deletedMediaIds){const c=srv.lib.get(x.mediaId); if(!c||x.deletedAt>=c.lastUpdatedAt){srv.lib.delete(x.mediaId);srv.del.set(x.mediaId,x.deletedAt)}else assert.fail('stale del')}
      for(const e of p.push.progress){const c=srv.pr.get(S.progressKey(e)); if(!c||e.updatedAt>=c.updatedAt)srv.pr.set(S.progressKey(e),e);else assert.fail('stale prog')}
      d.tomb=res.tombstones; d.last=t; d.base=S.buildSyncBaseline([...d.lib.values()].map(e=>({...e})),res.unsettledMediaIds,d.base); conflicts.push(...res.unsettledMediaIds); return res};
    sync(dev[0]);sync(dev[1]);
    const done=new Set<string>();
    for(let s=0;s<25;s++){t+=60_000; const d=dev[rnd(2)] as any, id='m'+rnd(4);
      switch(rnd(6)){case 0: if(!d.lib.has(id)){d.lib.set(id,lib(id,{addedAt:t,lastUpdatedAt:t}))}break;
       case 1: if(d.lib.delete(id)) d.tomb=[...d.tomb.filter((x:any)=>x.mediaId!==id),{mediaId:id,deletedAt:t}];break;
       case 2: if(d.lib.has(id)) d.lib.get(id).category=['Default','A','B'][rnd(3)];break;
       case 3: case 4:{const pk=id+'|1';const comp=rnd(5)===0;if(comp)done.add(pk);d.pr.set(pk,prog(id,'1',rnd(100),t,{completed:comp}));break}
       case 5: sync(d)}}
    for(let i=0;i<3;i++){sync(dev[0]);sync(dev[1])}
    const c=sync(dev[0]), d2=sync(dev[1]); const open=new Set([...c.unsettledMediaIds,...d2.unsettledMediaIds]);
    const view=(d:any)=>JSON.stringify([[...d.lib.values()].map(e=>[e.mediaId,open.has(e.mediaId)?'?':e.category]).sort(),[...d.pr.values()].map(p=>[p.mediaId,p.position,p.completed]).sort()]);
    assert.equal(view(dev[0]),view(dev[1]),'run '+k);
    for(const x of [c,d2]){assert.equal(x.plan.push.library.length+x.plan.push.progress.length+x.plan.push.deletedMediaIds.length,0,'push '+k+JSON.stringify(x.plan.push)); assert.equal(Object.values(x.plan.local).flat().length,0,'local '+k+JSON.stringify(x.plan.local))}
  }
});
