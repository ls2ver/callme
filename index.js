/* SillyTavern Phone Call Beta */
const MODULE='phone_call', ctx=()=>SillyTavern.getContext();
const DEFAULTS={
 api:{mode:'profile',profileId:'',url:'https://openrouter.ai/api/v1',key:'',model:'',temperature:0.8},
 eleven:{key:'',sttModel:'scribe_v3_live'},
 outputLanguage:'en',replyTokens:160,writeToChat:true,npcs:[],contactPrefs:{},logs:[]
};
function fill(o,d){for(const k of Object.keys(d)){if(!(k in o))o[k]=structuredClone(d[k]);else if(d[k]&&typeof d[k]==='object'&&!Array.isArray(d[k]))fill(o[k],d[k]);}}
function S(){const e=ctx().extensionSettings;if(!e[MODULE])e[MODULE]={};fill(e[MODULE],DEFAULTS);return e[MODULE];}
const save=()=>ctx().saveSettingsDebounced(),uid=()=>Math.random().toString(36).slice(2,10);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const LANG={en:'English',ko:'한국어',ja:'日本語',zh:'中文',es:'Español',fr:'Français',de:'Deutsch',it:'Italiano',pt:'Português',ru:'Русский'};
let active=null,transcript=[],inCall=false,busy=false,queued=[],muted=false,startedAt=0,timer=null;
let rpPrefix=null,ws=null,mic=null,audioCtx=null,processor=null,source=null,audio=null,mediaSource=null,sourceBuffer=null,bufferQueue=[],streamFinished=false,stopPlayback=null;
const pref=id=>S().contactPrefs[id]||(S().contactPrefs[id]={});
function getCurrentChatCharacters(){
 const c=ctx(),chars=Array.isArray(c.characters)?c.characters:[],out=[];
 const addByAvatar=avatar=>{if(!avatar)return;const ch=chars.find(x=>x?.avatar===avatar);if(ch&&!out.some(x=>x.avatar===avatar))out.push(ch);};
 if(c.groupId!==null&&c.groupId!==undefined){
  const group=(c.groups||[]).find(g=>String(g.id)===String(c.groupId));
  (group?.members||[]).forEach(addByAvatar);
 }else{
  const characterIndex=Number.isInteger(c.characterId)?c.characterId:(/^\d+$/.test(String(c.characterId))?Number(c.characterId):null);
  let ch=characterIndex!==null?chars[characterIndex]:null;
  if(!ch&&c.name2)ch=chars.find(x=>x?.name===c.name2);
  if(!ch&&c.avatar)ch=chars.find(x=>x?.avatar===c.avatar);
  if(ch)addByAvatar(ch.avatar);
 }
 return out;
}
function getContacts(){
 const out=[];
 getCurrentChatCharacters().forEach(ch=>{if(!ch?.avatar)return;const id='char:'+ch.avatar,p=pref(id),base=ch.name||'Character';
  out.push({id,type:'char',ttsVoiceName:base,identity:p.identity||base,saved:p.saved||base,img:p.img||('/thumbnail?type=avatar&file='+encodeURIComponent(ch.avatar)),info:[ch.description,ch.personality&&'Personality: '+ch.personality,ch.scenario&&'Scenario: '+ch.scenario].filter(Boolean).join('\n')});
 });
 S().npcs.forEach(n=>{const id='npc:'+n.id,p=pref(id),base=n.name||'NPC';out.push({id,type:'npc',ttsVoiceName:'[Default Voice]',identity:p.identity||base,saved:p.saved||base,img:p.img||'',info:n.description||''});});
 return out;
}

const clip=(t,n=6000)=>{t=String(t||'').replace(/<[^>]+>/g,'').trim();return t.length>n?t.slice(0,n)+'…':t;};
async function captureRpPrompt(){
 const c=ctx();let chat=null,prompt=null;
 const onChat=d=>{if(!chat&&Array.isArray(d?.chat))chat=structuredClone(d.chat);};
 const onPrompt=d=>{if(!prompt&&typeof d?.prompt==='string')prompt=d.prompt;};
 c.eventSource.on(c.eventTypes.CHAT_COMPLETION_PROMPT_READY,onChat);
 if(c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS)c.eventSource.on(c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS,onPrompt);
 try{await c.generate('normal',{},true);}catch(e){console.warn('[phone_call] RP prompt capture failed',e);}
 finally{c.eventSource.removeListener(c.eventTypes.CHAT_COMPLETION_PROMPT_READY,onChat);if(c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS)c.eventSource.removeListener(c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS,onPrompt);}
 return chat?.length?chat:(prompt?[{role:'system',content:prompt}]:null);
}
function rules(){
 const lang=LANG[S().outputLanguage]||S().outputLanguage;
 return `[LIVE PHONE CALL]\nYou are ${active.identity}, speaking with ${ctx().name1} on a live phone call. Stay fully in character using the supplied RP context.\nThe caller may speak any language and may switch languages mid-sentence. Understand the caller's words as spoken; do not translate their words before understanding them. Respond ONLY in ${lang}. Do not comment on language switching unless it naturally fits the conversation. Use concise, natural spoken dialogue only. No narration, action tags, markdown, or speaking for the caller.`;
}
function messages(){
 const m=rpPrefix?structuredClone(rpPrefix):[];
 m.push({role:'system',content:rules()});
 transcript.forEach(t=>m.push({role:t.role,content:t.text}));
 if(!transcript.length)m.push({role:'user',content:'The call just connected. Greet the caller naturally.'});
 return m;
}
async function callAI(msgs,max=S().replyTokens){
 const c=ctx(),a=S().api;let text='';
 if(a.mode==='profile'){if(!a.profileId)throw Error('Connection Manager 프로필을 선택해줘.');const r=await c.ConnectionManagerRequestService.sendRequest(a.profileId,msgs,max);text=r?.content??'';}
 else if(a.mode==='custom'){const r=await fetch(a.url.replace(/\/$/,'')+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',...(a.key?{Authorization:'Bearer '+a.key}:{})},body:JSON.stringify({model:a.model,messages:msgs,max_tokens:max,temperature:a.temperature})});if(!r.ok)throw Error('LLM API 오류 '+r.status);text=(await r.json()).choices?.[0]?.message?.content||'';}
 else text=await c.generateRaw({prompt:msgs,responseLength:max});
 return String(text).replace(/<think>[\s\S]*?<\/think>/g,'').trim();
}
const clean=t=>String(t).replace(/\*[^*]*\*/g,'').replace(/<[^>]+>/g,'').replace(/["“”]/g,'').replace(/\s+/g,' ').trim();
function stopTTS(){
 // Stop SillyTavern's own TTS audio element without touching its provider settings.
 const el=document.getElementById('tts_audio');
 if(el instanceof HTMLAudioElement){el.pause();el.currentTime=0;}
}
async function speak(text){
 const c=ctx(), voice=active?.ttsVoiceName||'[Default Voice]';
 const ttsEnabled=!!c.extensionSettings?.tts?.enabled;
 if(!ttsEnabled)throw Error('SillyTavern 설정에서 TTS를 켜줘.');
 const audioEl=document.getElementById('tts_audio');
 if(!audioEl)throw Error('SillyTavern TTS가 아직 준비되지 않았어. Extensions에서 TTS를 한 번 열어줘.');
 stopTTS();
 let settled=false, started=false, timerId;
 const cleanup=()=>{clearTimeout(timerId);audioEl.removeEventListener('play',onPlay);audioEl.removeEventListener('ended',onEnd);audioEl.removeEventListener('error',onError);};
 return new Promise(async(resolve,reject)=>{
  const finish=(err)=>{if(settled)return;settled=true;cleanup();err?reject(err):resolve();};
  const onPlay=()=>{started=true;};
  const onEnd=()=>finish();
  const onError=()=>finish(Error('SillyTavern TTS 재생에 실패했어. TTS 설정을 확인해줘.'));
  audioEl.addEventListener('play',onPlay);audioEl.addEventListener('ended',onEnd);audioEl.addEventListener('error',onError);
  timerId=setTimeout(()=>finish(Error(started?'TTS 재생이 너무 오래 걸려 중단했어.':'TTS가 시작되지 않았어. TTS 음성과 캐릭터 음성 맵을 확인해줘.')),90000);
  try{
   const command=`/speak voice=${JSON.stringify(voice)} ${text}`;
   await c.executeSlashCommandsWithOptions(command);
   if(!audioEl.paused){started=true;}
  }catch(e){finish(e);}
 });
}
function stopSTT(){
 if(ws){try{ws.close();}catch{}ws=null;}
 if(processor){try{processor.disconnect();}catch{}processor=null;}
 if(source){try{source.disconnect();}catch{}source=null;}
 if(audioCtx){try{audioCtx.close();}catch{}audioCtx=null;}
 if(mic){mic.getTracks().forEach(t=>t.stop());mic=null;}
}
function base64(bytes){let s='';for(let i=0;i<bytes.length;i+=0x8000)s+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return btoa(s);}
async function startSTT(){
 const key=S().eleven.key;if(!key)throw Error('ElevenLabs API Key를 설정해줘.');
 // Client-side use of a single-use token. The API key remains in local extension settings;
 // a private server-side token broker is safer for shared/public deployments.
 const tokenResponse=await fetch('https://api.elevenlabs.io/v1/single-use-token/realtime_scribe',{method:'POST',headers:{'xi-api-key':key}});
 if(!tokenResponse.ok)throw Error('Scribe 토큰 발급 실패 '+tokenResponse.status);
 const tokenData=await tokenResponse.json();if(!tokenData.token)throw Error('Scribe 토큰 응답에 token이 없어.');
 const q=new URLSearchParams({model_id:S().eleven.sttModel||'scribe_v3_live',token:tokenData.token,audio_format:'pcm_16000',commit_strategy:'vad',vad_silence_threshold_secs:'0.75',multilang_mode:'true'});
 const socket=new WebSocket('wss://api.elevenlabs.io/v1/speech-to-text/realtime?'+q.toString());ws=socket;
 await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=()=>reject(Error('Scribe WebSocket 연결 실패'));});
 socket.onmessage=e=>{let d;try{d=JSON.parse(e.data);}catch{return;}
  if(d.message_type==='partial_transcript')$('#pc_interim').text(d.text||'');
  if(d.message_type==='committed_transcript'&&d.text?.trim()){$('#pc_interim').text('');onUser(d.text.trim());}
  if(d.message_type==='error'||d.message_type==='quota_exceeded'||d.message_type==='rate_limited')toastr.error(d.error||d.message_type);
 };
 socket.onclose=()=>{if(inCall&&!muted&&!busy)status('음성 인식 연결이 끊겼어.');};
 mic=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
 audioCtx=new (window.AudioContext||window.webkitAudioContext)();await audioCtx.resume();
 source=audioCtx.createMediaStreamSource(mic);processor=audioCtx.createScriptProcessor(4096,1,1);
 processor.onaudioprocess=e=>{
  const output=e.outputBuffer.getChannelData(0);output.fill(0);
  if(!ws||ws.readyState!==WebSocket.OPEN||muted||!inCall)return;
  const input=e.inputBuffer.getChannelData(0),ratio=audioCtx.sampleRate/16000,len=Math.floor(input.length/ratio),pcm=new Int16Array(len);
  for(let i=0;i<len;i++){const x=input[Math.floor(i*ratio)];pcm[i]=Math.max(-1,Math.min(1,x))*(x<0?32768:32767);}
  if(pcm.length)ws.send(JSON.stringify({message_type:'input_audio_chunk',audio_base_64:base64(new Uint8Array(pcm.buffer))}));
 };
 source.connect(processor);processor.connect(audioCtx.destination);
}
function status(t){$('#pc_status').text(t);}
function renderTranscript(){const box=$('#pc_log').empty();transcript.forEach(t=>box.append(`<div class="pc_line pc_${t.role}">${esc(t.text)}</div>`));box.scrollTop(box[0].scrollHeight);}
async function startCall(ct){
 active=ct;transcript=[];queued=[];inCall=true;busy=false;muted=false;startedAt=Date.now();rpPrefix=null;
 $('#pc_book').hide();$('#pc_call').css('display','flex');$('#pc_name').text(ct.saved);$('#pc_avatar').css('background-image',ct.img?`url("${ct.img}")`:'none').text(ct.img?'':ct.saved.slice(0,1));
 renderTranscript();timer=setInterval(()=>{const n=Math.floor((Date.now()-startedAt)/1000);$('#pc_time').text(String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0'));},1000);
 status('RP 컨텍스트 불러오는 중…');try{rpPrefix=await captureRpPrompt();if(!rpPrefix)toastr.warning('RP 프롬프트를 가져오지 못했어.');}catch(e){console.warn(e);}
 if(inCall)await aiTurn();
}
function onUser(text){if(!inCall)return;if(busy){queued.push(text);return;}transcript.push({role:'user',text});renderTranscript();aiTurn();}
async function aiTurn(){
 busy=true;stopSTT();status('생각하는 중…');
 try{const raw=await callAI(messages());if(!inCall)return;const reply=clean(raw);if(reply){transcript.push({role:'assistant',text:reply});renderTranscript();status('말하는 중…');await speak(reply);}}
 catch(e){console.error('[phone_call]',e);toastr.error(String(e.message||e));}
 busy=false;if(!inCall)return;
 if(queued.length){queued.splice(0).forEach(t=>transcript.push({role:'user',text:t}));renderTranscript();return aiTurn();}
 if(!muted){try{await startSTT();status('듣는 중');}catch(e){status('마이크 연결 실패');toastr.error(String(e.message||e));}}else status('마이크 꺼짐');
}
async function summarize(){
 const body=transcript.map(t=>(t.role==='user'?ctx().name1:active.saved)+': '+t.text).join('\n');
 return (await callAI([{role:'system',content:`Summarize the phone call between ${ctx().name1} and ${active.identity} in 2-3 concise sentences, third person, English. Include topics, plans, emotions and new facts. Summary only.`},{role:'user',content:body}],140))||'(no summary)';
}
async function hangup(){
 if(!inCall)return;inCall=false;clearInterval(timer);stopSTT();stopTTS();const minutes=Math.max(1,Math.round((Date.now()-startedAt)/60000));
 if(transcript.some(t=>t.role==='user')){status('통화 요약 중…');let summary='';try{summary=await summarize();}catch(e){summary='(요약 실패) '+e.message;}
  S().logs.push({id:uid(),contactId:active.id,contactName:active.saved,start:startedAt,minutes,summary,transcript:structuredClone(transcript)});save();
  if(S().writeToChat){const line=`📞 Phone call with ${active.identity} (${minutes} min): ${summary}`.replace(/\|/g,'/').replace(/\{\{/g,'{ {').replace(/\s*\n\s*/g,' ');try{await ctx().executeSlashCommandsWithOptions('/sys '+line);}catch(e){console.warn(e);}}
  toastr.success('통화 요약을 저장했어.');renderSettings();
 }
 closePhone();
}
function buildOverlay(){
 if($('#pc_overlay').length)return;
 $('body').append(`<div id="pc_overlay"><div id="pc_phone">
 <div id="pc_book"><div class="pc_head"><span>전화번호부</span><button id="pc_close" class="pc_icon fa-solid fa-xmark"></button></div><div id="pc_list"></div></div>
 <div id="pc_call"><div id="pc_avatar"></div><div id="pc_name"></div><div id="pc_meta"><span id="pc_status"></span><span id="pc_time">00:00</span></div><div id="pc_log"></div><div id="pc_interim"></div><div id="pc_inputrow"><input id="pc_text" type="text" placeholder="텍스트로 입력하기"><button id="pc_send" class="pc_icon fa-solid fa-paper-plane"></button></div><div id="pc_btns"><button id="pc_mute" class="pc_round fa-solid fa-microphone"></button><button id="pc_hang" class="pc_round fa-solid fa-phone-slash"></button></div></div>
 </div></div>`);
 $('#pc_close').on('click',closePhone);$('#pc_hang').on('click',hangup);
 $('#pc_mute').on('click',async function(){muted=!muted;$(this).toggleClass('active',muted).toggleClass('fa-microphone',!muted).toggleClass('fa-microphone-slash',muted);if(muted){stopSTT();status('마이크 꺼짐');}else if(!busy){try{await startSTT();status('듣는 중');}catch(e){toastr.error(String(e.message||e));}}});
 const send=()=>{const v=$('#pc_text').val().trim();if(v){$('#pc_text').val('');onUser(v);}};$('#pc_send').on('click',send);$('#pc_text').on('keydown',e=>{if(e.key==='Enter')send();});
}
function openPhone(){
 buildOverlay();const list=$('#pc_list').empty(),contacts=getContacts();
 list.append('<button id="pc_quick_addnpc" class="menu_button">+ NPC 추가</button>');
 if(!contacts.length)list.append('<div class="pc_empty">현재 채팅의 캐릭터가 없어. NPC를 추가할 수 있어.</div>');
 $('#pc_quick_addnpc').on('click',()=>{const name=window.prompt('NPC 이름을 입력해줘.');if(!name?.trim())return;S().npcs.push({id:uid(),name:name.trim(),description:''});save();openPhone();renderSettings();});
 contacts.forEach(ct=>{const item=$(`<div class="pc_contact"><div class="pc_thumb"></div><div class="pc_cinfo"><div class="pc_cname">${esc(ct.saved)}</div><div class="pc_csub">${esc(ct.identity)}</div></div><span class="fa-solid fa-phone pc_callicon"></span></div>`);
  item.find('.pc_thumb').css('background-image',ct.img?`url("${ct.img}")`:'none').text(ct.img?'':ct.saved.slice(0,1));item.on('click',()=>startCall(ct));list.append(item);
 });
 $('#pc_call').hide();$('#pc_book').show();$('#pc_overlay').css('display','flex');
}
function closePhone(){if(inCall){hangup();return;}$('#pc_overlay').hide();}
function renderSettings(){
 const root=$('#pc_settings');if(!root.length)return;const s=S(),c=ctx(),profiles=c.extensionSettings.connectionManager?.profiles||[];
 root.html(`<h4>통화에 사용할 LLM</h4><label>연결 방식<select class="text_pole" data-path="api.mode" data-rerender><option value="profile">Connection Manager 프로필</option><option value="custom">OpenAI 호환 API 직접 입력</option><option value="main">현재 메인 API</option></select></label>
 ${s.api.mode==='profile'?`<label>프로필<select class="text_pole" data-path="api.profileId"><option value="">선택</option>${profiles.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>`:''}
 ${s.api.mode==='custom'?`<label>Base URL<input class="text_pole" data-path="api.url"></label><label>API Key<input class="text_pole" type="password" data-path="api.key"></label><label>Model<input class="text_pole" data-path="api.model"></label><label>Temperature<input class="text_pole" type="number" step=".1" data-path="api.temperature"></label>`:''}
 <h4>음성 설정</h4><small>통화 음성은 SillyTavern의 기존 TTS 설정과 캐릭터 음성 맵을 그대로 사용해. Extensions → TTS에서 TTS를 켜고 음성을 지정해줘.</small>
 <h4>ElevenLabs 음성 인식(STT)</h4><label>API Key<input class="text_pole" type="password" data-path="eleven.key" autocomplete="off"></label>
 <label>STT Model ID<input class="text_pole" data-path="eleven.sttModel" placeholder="scribe_v3_live"></label><small>Scribe v3 Live · 여러 언어를 자동 인식하고 말한 그대로 받아 적어.</small>
 <label>상대방 출력 언어<select class="text_pole" data-path="outputLanguage">${Object.entries(LANG).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label>
 <label>답변 최대 토큰<input class="text_pole" type="number" min="50" max="500" data-path="replyTokens"></label>
 <label><input type="checkbox" data-path="writeToChat"> 통화 요약을 RP 채팅에 기록</label>
 <h4>전화번호부</h4><small>현재 열려 있는 채팅의 캐릭터만 표시돼. 그룹 채팅은 그룹 멤버만 표시하고, 수동 NPC는 함께 표시돼.</small>
 ${getContacts().map(ct=>{const p=pref(ct.id);return `<div class="pc_card"><b>${esc(ct.saved)}</b><label>캐릭터 구분 이름<input class="text_pole" data-pref="${esc(ct.id)}.identity" value="${esc(p.identity||ct.identity)}"></label><label>전화번호부 저장명<input class="text_pole" data-pref="${esc(ct.id)}.saved" value="${esc(p.saved||ct.saved)}"></label><label>프로필 사진 URL<input class="text_pole" data-pref="${esc(ct.id)}.img" value="${esc(p.img||'')}" placeholder="기본 캐릭터 이미지 사용"></label></div>`;}).join('')}
 <h4>NPC</h4><small>전화번호부의 + NPC 추가 버튼으로도 등록할 수 있어. NPC는 직접 이름과 설정을 입력하면 돼.</small>${s.npcs.map((n,i)=>`<div class="pc_card"><label>이름<input class="text_pole" data-path="npcs.${i}.name"></label><label>설정<textarea class="text_pole" rows="3" data-path="npcs.${i}.description"></textarea></label><button class="menu_button pc_delnpc" data-i="${i}">삭제</button></div>`).join('')}
 <button id="pc_addnpc" class="menu_button">+ NPC 추가</button><h4>통화 기록</h4>${s.logs.slice().reverse().map(l=>`<div class="pc_card"><b>${esc(l.contactName)}</b><small>${new Date(l.start).toLocaleString()} · ${l.minutes}분</small><div>${esc(l.summary)}</div><button class="menu_button pc_dellog" data-id="${l.id}">삭제</button></div>`).join('')||'<small>기록 없음</small>'}`);
 root.find('[data-path]').each(function(){const el=$(this),v=el.attr('type')==='checkbox'?getPath(s,el.attr('data-path')):getPath(s,el.attr('data-path'));if(el.attr('type')==='checkbox')el.prop('checked',!!v);else el.val(v??'');});
 root.find('[data-path]').on('change',function(){const el=$(this),path=el.attr('data-path'),value=el.attr('type')==='checkbox'?el.prop('checked'):el.attr('type')==='number'?Number(el.val()):el.val(),keys=path.split('.'),last=keys.pop();keys.reduce((o,k)=>o[k],s)[last]=value;save();if(el.is('[data-rerender]'))renderSettings();});
 root.find('[data-pref]').on('change',function(){const m=$(this).attr('data-pref').match(/^(.*)\.(identity|saved|img)$/);if(m){pref(m[1])[m[2]]=$(this).val();save();}});
 root.find('.pc_delnpc').on('click',function(){s.npcs.splice(Number($(this).data('i')),1);save();renderSettings();});
 root.find('.pc_dellog').on('click',function(){s.logs=s.logs.filter(l=>l.id!==$(this).data('id'));save();renderSettings();});
 $('#pc_addnpc').on('click',()=>{s.npcs.push({id:uid(),name:'New NPC',description:''});save();renderSettings();});
}
function initPhoneCall(){
 try {
  S();
  // A fixed, always-visible launcher avoids depending on SillyTavern's changing toolbar/menu DOM.
  if(!document.getElementById('pc_fab')){
   $('body').append('<button id="pc_fab" type="button" aria-label="전화 열기"><i class="fa-solid fa-phone"></i></button>');
  }
  $('#pc_fab').off('click.phoneCall').on('click.phoneCall',function(e){e.preventDefault();e.stopPropagation();openPhone();});
  // Keep the legacy toolbar/menu launchers when those containers exist.
  if($('#leftSendForm').length&&!$('#pc_btn').length){
   $('#leftSendForm').append('<div id="pc_btn" class="fa-solid fa-phone interactable" title="전화" tabindex="0" role="button"></div>');
   $('#pc_btn').on('click',openPhone);
  }
  if($('#extensionsMenu').length&&!$('#pc_menu').length){
   $('#extensionsMenu').append('<div id="pc_menu" class="list-group-item flex-container flexGap5 interactable" tabindex="0"><div class="extensionsMenuExtensionButton fa-solid fa-phone"></div>전화</div>');
   $('#pc_menu').on('click',openPhone);
  }
  if($('#extensions_settings2').length&&!$('#pc_settings').length){
   $('#extensions_settings2').append('<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>📞 Phone Call Beta</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content" id="pc_settings"></div></div>');
  }
  renderSettings();
  const c=ctx();
  if(c?.eventSource&&c?.eventTypes?.CHAT_CHANGED){
   c.eventSource.on(c.eventTypes.CHAT_CHANGED,()=>{if(!inCall)$('#pc_overlay').hide();});
  }
  console.info('[phone_call] initialized; launcher ready');
 } catch(err) {
  console.error('[phone_call] initialization failed',err);
  if(window.toastr)toastr.error('Phone Call 초기화 실패: '+(err.message||err));
 }
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initPhoneCall,{once:true});
else initPhoneCall();
