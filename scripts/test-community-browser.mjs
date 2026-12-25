// Real local community/ticket acceptance. No production targets or seeded fake APIs.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createTestPng as testImage} from './browser-fixtures.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {chromium,webkit} from 'playwright';
import {navigate} from './browser-navigation.mjs';
const base=new URL(process.env.UI_TEST_BASE_URL||'http://localhost:5173');
assert(['localhost','127.0.0.1'].includes(base.hostname)&&base.protocol==='http:');assert(new URL(process.env.DATABASE_URL||'postgresql://invalid/unsafe').pathname.endsWith('_test'));
const output=new URL(process.env.COMMUNITY_OUTPUT||'../test-results/browser/community/',import.meta.url);await mkdir(output,{recursive:true,mode:0o700});
async function call(path,method='GET',body,person){const r=await fetch(`${base.origin}/api${path}`,{method,headers:{Origin:base.origin,...(body?{'Content-Type':'application/json'}:{}),...(person?{Cookie:person.cookie,'X-CSRF-Token':person.csrfToken}:{})},body:body?JSON.stringify(body):undefined});assert(r.ok,`${method} ${path}: HTTP ${r.status}`);return {...await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]||person?.cookie};}

let f;
if(process.env.COMMUNITY_FIXTURE)f=JSON.parse(await readFile(process.env.COMMUNITY_FIXTURE,'utf8'));
else{
 const prefix=randomUUID().replaceAll('-','').slice(0,10),password=`Review-${randomUUID()}-A7!`;
 const actor=async(name,displayName)=>call('/auth/register','POST',{username:`comm_${name}_${prefix}`,displayName,email:`comm_${name}_${prefix}@example.test`,password});
 const owner=await actor('owner','社区主'),a=await actor('a','小林'),b=await actor('b','阿远'),handler=await actor('handler','客服小周');
 const server=await call('/servers','POST',{name:'游戏交流社',description:'游戏、攻略和朋友。'},owner),other=await call('/servers','POST',{name:'另一个游戏社区'},owner);
 const initial=await call(`/servers/${server.id}`,'GET',null,owner),hall=initial.channels[0];await call(`/servers/${server.id}/channels/${hall.id}`,'PATCH',{name:'大厅'},owner);
 const announcement=await call(`/servers/${server.id}/channels`,'POST',{name:'公告',readOnly:true},owner);await call(`/servers/${server.id}/channels`,'POST',{name:'攻略'},owner);const secret=await call(`/servers/${server.id}/channels`,'POST',{name:'管理室',isPrivate:true},owner);
 const catalog=await call('/bots/catalog','GET',null,owner);const welcome=Object.values(catalog).find(v=>v&&typeof v==='object'&&v.builtin===true);assert(welcome);
 const install=await call(`/servers/${server.id}/bots`,'POST',{botId:welcome.id,channelIds:[hall.id],permissions:['SEND_MESSAGES','READ_MESSAGES','COMMANDS'],config:{welcome:'欢迎小林来到大厅，{name}！'}},owner);
 const invite=await call(`/servers/${server.id}/invites`,'POST',{hours:24,maxUses:10},owner);for(const actor of[a,b,handler])await call(`/invites/${invite.token}/join`,'POST',{},actor);await call(`/servers/${server.id}/members/${handler.user.id}`,'PATCH',{role:'MODERATOR'},owner);
 await call(`/servers/${other.id}/channels/${(await call(`/servers/${other.id}`,'GET',null,owner)).channels[0].id}`,'PATCH',{name:'大厅'},owner);
 await call(`/conversations/${hall.conversationId}/messages`,'POST',{content:'周末一起玩，攻略整理在频道里。',clientId:randomUUID()},owner);
 f={owner,a,b,handler,server,other,hall,announcement,secret,install};if(process.env.COMMUNITY_SAVE_FIXTURE)await writeFile(process.env.COMMUNITY_SAVE_FIXTURE,JSON.stringify(f),{mode:0o600});
}
async function context(browser,person,width){const context=await browser.newContext({viewport:{width,height:width<640?844:960},isMobile:width<640,hasTouch:width<640});const n=person.cookie.indexOf('=');await context.addCookies([{name:person.cookie.slice(0,n),value:person.cookie.slice(n+1),url:base.origin,httpOnly:true,sameSite:'Lax'}]);if(width<640)await context.addInitScript(()=>{const v=new EventTarget();Object.assign(v,{height:844,width:390,offsetTop:0,scale:1});Object.defineProperty(window,'visualViewport',{value:v,configurable:true});window.reviewKeyboard=h=>{v.height=h;v.dispatchEvent(new Event('resize'));};});await context.addInitScript(()=>{const Native=window.WebSocket;window.WebSocket=class extends Native{constructor(...args){super(...args);window.reviewSocket=this;}};});const page=await context.newPage(),errors=[],networkDiagnostics=[],state={offline:false};await page.addInitScript(()=>{window.reviewUnhandled=0;window.addEventListener('unhandledrejection',()=>window.reviewUnhandled++);});page.on('pageerror',e=>{if(state.intentionalDisconnect&&/^Fetch API cannot load http/.test(e.name)&&/due to access control checks\.$/.test(e.message))networkDiagnostics.push('Expected offline WebKit fetch diagnostic');else errors.push({name:e.name,message:e.message.replace(/https?:\/\/[^\s]+/g,v=>{try{const u=new URL(v);return u.origin+u.pathname;}catch{return '<URL>';}})});});return {context,page,errors,state,networkDiagnostics};}
// Finish the page's real HTTP work before deliberately replacing its document.
// Otherwise WebKit reports cancelled body reads as native Fetch page diagnostics.
// Check rejections before navigation too, so replacing the document cannot erase failures.
async function visit(page,url){await page.waitForLoadState('networkidle');assert.equal(await page.evaluate(()=>window.reviewUnhandled||0),0);await navigate(page,url);}
const results=[];
for(const [engine,type]of Object.entries({chromium,webkit}).filter(([engine])=>!process.env.REVIEW_ENGINE||engine===process.env.REVIEW_ENGINE)){
 const browser=await type.launch();try{for(const width of[1440,390].filter(w=>!process.env.REVIEW_WIDTH||w===Number(process.env.REVIEW_WIDTH))){
 const member=await context(browser,f.a,width),owner=await context(browser,f.owner,width);const page=member.page,op=owner.page;
 try{
 // A body interrupted after HTTP 200 must remain a visible request failure,
 // never a successful null value that crashes the settings render.
 const blocksUrl=`${base.origin}/api/blocks`;let incompleteBlocks=true;
 await page.route(blocksUrl,route=>incompleteBlocks?route.fulfill({status:200,contentType:'application/json',body:'[{'}):route.continue());
 await visit(page,`${base.origin}/settings#blocked`);await page.locator('#blocked .error-box button').waitFor();
 incompleteBlocks=false;await page.locator('#blocked .error-box button').click();await page.locator('#blocked .empty').waitFor();
 assert.equal(await page.locator('#blocked .error-box').count(),0);await page.unroute(blocksUrl);
 // A successful background refresh may remove either retry button before a pointer click stabilizes.
 // Dispatch against the current DOM atomically, then require real authorized data and the same route.
 if(width===1440){const detailUrl=`${base.origin}/api/servers/${f.server.id}`;let failing=true;await page.route(detailUrl,route=>failing?route.fulfill({status:503,contentType:'application/json',body:'{}'}):route.continue());await visit(page,`${base.origin}/servers/${f.server.id}`);const reload=page.locator('.community-sidebar .error-box button');await reload.waitFor();await page.locator('.empty button').waitFor();failing=false;await reload.evaluateAll(buttons=>buttons[0]?.click());await page.locator('.channel-row').first().waitFor();await page.locator('.empty button').evaluateAll(buttons=>buttons[0]?.click());await page.locator('.community-channel-cards a').first().waitFor();assert.equal(new URL(page.url()).pathname,`/servers/${f.server.id}`,'Retry must stay in the community');await page.unroute(detailUrl);}
 await visit(page,`${base.origin}/servers/${f.server.id}`);await page.locator('.channel-row').first().waitFor();assert.equal(await page.locator('.channel-row').filter({hasText:'管理室'}).count(),0);
 await page.locator(`a[href$="/channels/${f.announcement.conversationId}"]:visible`).first().click();await page.locator('.composer textarea').waitFor();assert(await page.locator('.composer textarea').isDisabled());
 await visit(page,`${base.origin}/servers/${f.server.id}/channels/${f.hall.conversationId}`);const input=page.locator('.composer textarea');await input.waitFor();await page.waitForFunction(()=>document.querySelector('.connection-hidden'));const marker=`${engine}-${width}-${randomUUID()}`;
 for(let n=0;n<3;n++){await input.fill(`${marker}-${n}`);await input.press('Enter');}await page.waitForFunction(m=>[...document.querySelectorAll('.message-content')].filter(e=>e.textContent.startsWith(m)).length===3,marker);assert(await input.evaluate(e=>e===document.activeElement));
 await input.fill('/');await page.locator('.channel-commands button').filter({hasText:'/ticket'}).waitFor();await page.locator('.channel-commands button').filter({hasText:'/ticket'}).click();await page.locator('[role=dialog] input[name=subject]').fill(`攻略问题 ${marker}`);await page.locator('[role=dialog] textarea[name=content]').fill('想私下请教社区主一个问题。');await page.locator('[role=dialog] button[type=submit], [role=dialog] form > button').last().click();await page.waitForURL('**/tickets/**/chat/**');await page.locator('.ticket-toolbar').waitFor();
 const path=new URL(page.url()).pathname,ticketId=path.split('/')[4],conversationId=path.split('/').at(-1);await page.locator('.message-content').filter({hasText:'想私下请教社区主'}).waitFor();
 await visit(op,`${base.origin}${path}`);await op.locator('.ticket-toolbar').waitFor();await op.locator('.composer textarea').fill('看到了，你可以把截图发在这张工单里。');await op.locator('.composer textarea').press('Enter');await page.locator('.message-content').filter({hasText:'看到了'}).waitFor();
 await page.locator('.composer input[type=file]').setInputFiles({name:'ticket-harbor.png',mimeType:'image/png',buffer:testImage()});await page.locator('.pending-media-item').waitFor();await page.locator('.composer textarea').press('Enter');await page.locator('.attachment-thumbnail img').last().waitFor();await page.locator('.attachment-thumbnail img').last().evaluate(img=>img.decode());assert(await page.locator('.attachment-thumbnail img').last().evaluate(img=>img.complete&&img.naturalWidth>0));
 await op.locator('.ticket-toolbar-actions .icon-btn').click();await op.getByRole('button',{name:'指派或改派',exact:true}).click();await op.getByRole('dialog').locator('select').selectOption(f.handler.user.id);await op.getByRole('dialog').getByRole('button',{name:'保存',exact:true}).click();await op.locator('.ticket-handler-line').filter({hasText:'客服小周'}).waitFor();await page.locator('.ticket-handler-line').filter({hasText:'客服小周'}).waitFor();
 if(width<640){await page.locator('.composer textarea').focus();await page.evaluate(()=>window.reviewKeyboard(430));await page.waitForFunction(()=>document.documentElement.dataset.keyboard==='open');const box=await page.locator('.composer textarea').boundingBox();assert(box.y+box.height<=430);assert(!await page.locator('.mobile-bottom-nav').isVisible());await page.locator('.composer textarea').fill('中文选词');await page.locator('.composer textarea').evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',keyCode:229,isComposing:true,bubbles:true,cancelable:true})));assert.equal(await page.locator('.composer textarea').inputValue(),'中文选词');await page.locator('.composer textarea').fill('');await page.locator('.composer textarea').blur();await page.evaluate(()=>window.reviewKeyboard(844));await page.waitForFunction(()=>document.documentElement.dataset.keyboard==='closed');}
 await page.screenshot({path:new URL(`${engine}-${width}-member-ticket.png`,output).pathname});await op.screenshot({path:new URL(`${engine}-${width}-owner-ticket.png`,output).pathname});
 const unrelated=await fetch(`${base.origin}/api/tickets/${ticketId}`,{headers:{Cookie:f.b.cookie,Origin:base.origin}});assert.equal(unrelated.status,403);const list=await call(`/servers/${f.server.id}/tickets`,'GET',null,f.b);assert(!list.tickets.some(t=>t.id===ticketId));
 await op.locator('.ticket-toolbar-actions .icon-btn').click();await op.getByRole('button',{name:'关闭工单',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.composer textarea')?.disabled===true);await op.getByRole('button',{name:'重开工单',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.composer textarea')?.disabled===false);assert.equal(new URL(op.url()).pathname,path);
 // Force a genuine transport loss; client must reconnect and keep the same history.
 member.state.intentionalDisconnect=true;owner.state.intentionalDisconnect=true;member.state.offline=true;await member.context.setOffline(true);await page.evaluate(()=>window.reviewSocket?.close());await page.locator('.connection-banner:not(.connection-hidden)').waitFor();await member.context.setOffline(false);await page.waitForFunction(()=>document.querySelector('.connection-hidden'),null,{timeout:20000});await page.locator('.message-content').filter({hasText:'看到了'}).waitFor();member.state.offline=false;assert.equal(await page.evaluate(()=>window.reviewUnhandled),0);
 // Navigate back through the actual ticket/queue/channel controls on both sizes.
 await page.locator('.ticket-toolbar-top > a').click();await page.locator('.ticket-queue header h1').waitFor();
 assert.equal(await page.locator('.ticket-queue header h1').textContent(),'我的工单');assert.equal(await page.locator('.mobile-sidebar-toggle').count(),0,'Ticket back links must not overlap a shell drawer trigger');
 await page.locator('.ticket-queue > .back-link').click();await page.locator(`a[href$="/channels/${f.hall.conversationId}"]:visible`).first().click();await input.waitFor();assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await visit(op,`${base.origin}/servers/${f.server.id}/settings#channels`);await op.getByRole('button',{name:'以普通成员身份预览',exact:true}).click();await op.locator('.preview-channel').first().waitFor();assert.equal(await op.locator('.preview-channel').filter({hasText:'管理室'}).count(),0);await op.keyboard.press('Escape');
 // Slow list reads expose stale toggle menus; successful mutations must use their authoritative response.
 const botListURL = `${base.origin}/api/servers/${f.server.id}/bots`;
 await op.route(botListURL, async route => {
  if (route.request().method() !== 'GET') return route.continue();
  const response = await route.fetch();
  await new Promise(resolve => setTimeout(resolve, 300));
  await route.fulfill({response});
 });
 await visit(op,`${base.origin}/servers/${f.server.id}/settings#community-bots`);await op.locator('.community-bot-row').first().getByRole('button').click();await op.getByRole('dialog').getByRole('button',{name:'配置',exact:true}).click();const botForm=op.locator('.community-setting-section form').filter({has:op.locator('input[name=commands]')});const welcomeText=`欢迎加入，{name}！ ${marker}`;await botForm.locator('textarea[name=welcome]').fill(welcomeText);await botForm.getByRole('button',{name:'保存',exact:true}).click();await op.locator('.community-bot-row').first().waitFor();await op.reload();await op.locator('.community-bot-row').first().waitFor();const savedBots=await call(`/servers/${f.server.id}/bots`,'GET',null,f.owner);assert.equal(Object.values(savedBots).find(bot=>bot&&typeof bot==='object'&&bot.id===f.install.id)?.config?.welcome,welcomeText,'Bot welcome configuration persists after refresh');await op.locator('.community-bot-row').first().getByRole('button').click();await op.getByRole('dialog').getByRole('button',{name:'停用',exact:true}).click();await op.getByRole('dialog').waitFor({state:'hidden'});await op.locator('.community-bot-row').first().getByRole('button').click();await op.getByRole('dialog').getByRole('button',{name:'启用',exact:true}).click();await op.getByRole('dialog').waitFor({state:'hidden'});
 await visit(op,`${base.origin}/servers/${f.server.id}/settings#community-members`);await op.locator('.community-member').filter({hasText:'小林'}).getByRole('button').last().click();await op.getByRole('dialog').getByRole('button',{name:'发起私密工单',exact:true}).click();await op.locator('[role=dialog] input[name=subject]').fill('社区主主动联系');await op.locator('[role=dialog] textarea[name=content]').fill('可以在这里单独回复我。');await op.locator('[role=dialog] form>button').last().click();await op.waitForURL('**/tickets/**/chat/**');await op.locator('.message-content').filter({hasText:'可以在这里单独回复我'}).waitFor();
 await page.locator(`.rail-community[href="/servers/${f.server.id}"] .rail-dot`).waitFor({state:'attached'});
 if(width<640)await page.locator('.mobile-bottom-nav a[href="/communities"] .mobile-unread-dot').waitFor();
 const ownerTicketPath=new URL(op.url()).pathname;
 // Delay the real community response: an unresolved role must stay in the loading
 // state, rather than briefly displaying the ordinary member's ticket heading.
 const queueDetailUrl=`${base.origin}/api/servers/${f.server.id}`;
 let releaseQueueDetail,queueDetailSeen;
 const queueDetailGate=new Promise(resolve=>{releaseQueueDetail=resolve;}),queueDetailRequested=new Promise(resolve=>{queueDetailSeen=resolve;});
 await op.route(queueDetailUrl,async route=>{queueDetailSeen();await queueDetailGate;await route.continue();});
 try{
  await op.locator('.ticket-toolbar-top > a').click();await queueDetailRequested;await op.locator('.ticket-queue').waitFor();
  assert.equal(await op.locator('.ticket-queue header h1').count(),0,'Do not guess the user role before community details load');
  assert.equal(await op.locator('.ticket-queue header button, .ticket-queue .claimable-tickets').count(),0,'Role actions require loaded community permissions');
  releaseQueueDetail();await op.locator('.ticket-queue header h1').waitFor();
  assert.equal(await op.locator('.ticket-queue header h1').textContent(),'工单队列');
 }finally{releaseQueueDetail();await op.unroute(queueDetailUrl);}
 await op.locator(`a[href="${ownerTicketPath}"]`).click();await op.locator('.ticket-toolbar').waitFor();
 for(const lang of['en','zh-CN']){await visit(page,`${base.origin}/settings#sound`);await page.locator('.sound-settings select').first().selectOption(lang);await visit(page,`${base.origin}${path}`);await page.locator('.ticket-toolbar').waitFor();assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
 assert.equal(await op.evaluate(()=>window.reviewUnhandled),0);assert.deepEqual(member.errors,[]);assert.deepEqual(owner.errors,[]);results.push({engine,width,passed:true,conversationId});
 }catch(error){console.error('Community layout diagnostic',JSON.stringify({engine,width,textarea:await page.locator('.composer textarea').evaluateAll(nodes=>nodes.map(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return {connected:el.isConnected,disabled:el.disabled,width:r.width,height:r.height,top:r.top,display:s.display,visibility:s.visibility};}))}));await page.screenshot({path:new URL(`${engine}-${width}-failure.png`,output).pathname});throw error;}finally{await member.context.close();await owner.context.close();}
 }}finally{await browser.close();}
}
await writeFile(new URL('results.json',output),JSON.stringify(results,null,2));console.log('Community browser acceptance passed: both engines, desktop/mobile, real channel messages, slash ticket, owner reply/assignment, privacy, close/reopen, reconnect, bilingual navigation.');
