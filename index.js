/* SillyTavern Phone Call extension v0.1 */
const MODULE = 'phone_call';
const ctx = () => SillyTavern.getContext();

const DEFAULTS = {
    api: { mode: 'profile', profileId: '', url: 'https://openrouter.ai/api/v1', key: '', model: '', temperature: 0.8, cacheMarker: false },
    tts: {
        openai: { url: 'http://localhost:5050/v1', key: '', model: 'tts-1' },
        eleven: { key: '', model: 'eleven_multilingual_v2' },
    },
    stt: { lang: 'en-US', bargeIn: false },
    contextMode: 'full', // 'full' = same prompt as RP (card, persona, lorebook, chat) / 'light' = trimmed
    historyCount: 8,   // recent RP messages sent to the AI
    msgChars: 300,     // max chars kept per RP message
    infoChars: 1500,   // max chars of character/NPC info
    replyTokens: 120,  // max tokens per spoken reply
    writeToChat: true,
    npcs: [],        // {id, name, description, owner (avatar or ''), voice:{provider, voice}}
    charVoices: [],  // {avatar, name, voice:{provider, voice}}
    logs: [],        // {id, contactId, contactName, start, minutes, summary, transcript}
};

/* ---------- settings helpers ---------- */
function fill(obj, def) {
    for (const k of Object.keys(def)) {
        if (!(k in obj)) obj[k] = structuredClone(def[k]);
        else if (def[k] && typeof def[k] === 'object' && !Array.isArray(def[k])) fill(obj[k], def[k]);
    }
}
function S() {
    const es = ctx().extensionSettings;
    if (!es[MODULE]) es[MODULE] = {};
    fill(es[MODULE], DEFAULTS);
    return es[MODULE];
}
const save = () => ctx().saveSettingsDebounced();
const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
const setPath = (o, p, v) => { const ks = p.split('.'); const l = ks.pop(); ks.reduce((a, k) => a[k], o)[l] = v; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10);
const newVoice = () => ({ provider: 'browser', voice: '' });

/* ---------- contacts ---------- */
function fixMacros(text, name) {
    const c = ctx();
    return String(text || '').replace(/\{\{char\}\}/gi, name).replace(/\{\{user\}\}/gi, c.name1);
}

function getContacts() {
    const c = ctx(), s = S(), out = [], seen = new Set();
    const addChar = (ch) => {
        if (!ch || seen.has(ch.avatar)) return;
        seen.add(ch.avatar);
        const v = s.charVoices.find((x) => x.avatar === ch.avatar)?.voice;
        out.push({
            id: 'char:' + ch.avatar, type: 'char', name: ch.name,
            img: `/thumbnail?type=avatar&file=${encodeURIComponent(ch.avatar)}`,
            info: [ch.description, ch.personality && `성격: ${ch.personality}`, ch.scenario && `상황: ${ch.scenario}`]
                .filter(Boolean).map((t) => fixMacros(t, ch.name)).join('\n'),
            voice: v || newVoice(), hasVoice: !!v,
        });
    };
    if (c.groupId) {
        const g = c.groups.find((x) => x.id == c.groupId);
        g?.members.forEach((av) => addChar(c.characters.find((x) => x.avatar === av)));
    } else if (c.characterId !== undefined && c.characters[c.characterId]) {
        addChar(c.characters[c.characterId]);
    }
    s.npcs.filter((n) => !n.owner || seen.has(n.owner)).forEach((n) => out.push({
        id: 'npc:' + n.id, type: 'npc', name: n.name, img: '',
        info: fixMacros(n.description, n.name), voice: n.voice, hasVoice: !!n.voice?.voice,
    }));
    return out;
}

/* ---------- AI ---------- */
const clip = (t, n) => {
    t = String(t || '').replace(/```[\s\S]*?```/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
};

let sysCache = '';
let rpPrefix = null;

// Capture the exact prompt SillyTavern would send for the next RP reply
// (card, persona, lorebook, chat history, preset) using a dry run.
async function captureRpPrompt() {
    const c = ctx();
    let chat = null, text = null;
    const onChat = (d) => { if (!chat && Array.isArray(d?.chat)) chat = structuredClone(d.chat); };
    const onText = (d) => { if (!text && typeof d?.prompt === 'string') text = d.prompt; };
    c.eventSource.on(c.eventTypes.CHAT_COMPLETION_PROMPT_READY, onChat);
    if (c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS) c.eventSource.on(c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS, onText);
    try { await c.generate('normal', {}, true); }
    catch (e) { console.warn('[phone_call] dry run failed', e); }
    finally {
        c.eventSource.removeListener(c.eventTypes.CHAT_COMPLETION_PROMPT_READY, onChat);
        if (c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS) c.eventSource.removeListener(c.eventTypes.GENERATE_AFTER_COMBINING_PROMPTS, onText);
    }
    if (chat?.length) return chat;
    if (text) return [{ role: 'system', content: text }];
    return null;
}

function callRules(ct, withInfo) {
    const s = S(), user = ctx().name1;
    const past = s.logs.filter((l) => l.contactId === ct.id).slice(-3).map((l) => `- ${clip(l.summary, 300)}`).join('\n');
    const who = ct.type === 'npc' && withInfo
        ? `You play ${ct.name}: ${clip(ct.info, s.infoChars) || 'no details'}. Ignore any earlier instruction to play another character.`
        : `You play ${ct.name}.`;
    return [
        `[PHONE CALL] ${user} is now on a live phone call with ${ct.name}. ${who}`,
        past && `Earlier calls:\n${past}`,
        `Rules: spoken words only, 1-2 short casual sentences. No actions, narration, emojis or quotes. Never speak for ${user}. English only.`,
    ].filter(Boolean).join('\n');
}

// Light mode: trimmed prompt built by this extension (no lorebook).
function buildSystem(ct) {
    const c = ctx(), s = S(), user = c.name1;
    const persona = clip(c.powerUserSettings?.persona_description, 500);
    const history = s.historyCount > 0 ? c.chat
        .filter((m) => m.mes && (!m.is_system || m.extra?.type === 'narrator'))
        .slice(-s.historyCount)
        .map((m) => `${m.name}: ${clip(m.mes, s.msgChars)}`).join('\n') : '';
    return [
        `You are ${ct.name} on a live phone call with ${user}. Stay in character.`,
        `[${ct.name}]\n${clip(ct.info, s.infoChars) || 'No details.'}`,
        persona && `[${user}]\n${persona}`,
        history && `[Recent story events; ${ct.name} only knows what they plausibly would]\n${history}`,
        callRules(ct, false),
    ].filter(Boolean).join('\n\n');
}

// Append-only: the prefix (RP prompt + call rules) never changes during a call and the
// transcript only grows at the end, so the provider's prompt cache keeps hitting.
function buildMessages(transcript) {
    const a = S().api;
    const mark = a.mode === 'custom' && a.cacheMarker;
    const stable = (text) => ({ role: 'system', content: mark ? [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] : text });
    const msgs = rpPrefix
        ? [...structuredClone(rpPrefix), stable(callRules(contact, true))]
        : [stable(sysCache)];
    transcript.forEach((t) => msgs.push({ role: t.role, content: t.text }));
    if (!transcript.length) msgs.push({ role: 'user', content: '(Call connected. Answer and greet.)' });
    return msgs;
}

async function callAI(messages, maxTokens = S().replyTokens) {
    const c = ctx(), a = S().api;
    let text = '';
    if (a.mode === 'profile') {
        if (!a.profileId) throw new Error('연결 프로필을 선택하세요.');
        const r = await c.ConnectionManagerRequestService.sendRequest(a.profileId, messages, maxTokens);
        text = r?.content ?? '';
    } else if (a.mode === 'custom') {
        const res = await fetch(a.url.replace(/\/$/, '') + '/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(a.key ? { Authorization: 'Bearer ' + a.key } : {}) },
            body: JSON.stringify({ model: a.model, messages, max_tokens: maxTokens, temperature: a.temperature }),
        });
        if (!res.ok) throw new Error(`API 오류 ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const j = await res.json();
        text = j.choices?.[0]?.message?.content ?? '';
    } else {
        text = await c.generateRaw({ prompt: messages, responseLength: maxTokens });
    }
    return String(text).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

const cleanSpeech = (t) => t.replace(/\*[^*]*\*/g, '').replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();

/* ---------- TTS ---------- */
let audioEl = null, pendingSpeak = null;

function stopSpeech() {
    try { speechSynthesis.cancel(); } catch { /* ignore */ }
    if (audioEl) { audioEl.pause(); audioEl = null; }
    if (pendingSpeak) { pendingSpeak(); pendingSpeak = null; }
}

async function speak(text, voice) {
    const t = S().tts;
    voice = voice || newVoice();
    if (voice.provider === 'browser') {
        return new Promise((res) => {
            pendingSpeak = res;
            const u = new SpeechSynthesisUtterance(text);
            const v = speechSynthesis.getVoices().find((x) => x.name === voice.voice);
            if (v) u.voice = v;
            u.lang = S().stt.lang;
            u.onend = u.onerror = () => { pendingSpeak = null; res(); };
            speechSynthesis.speak(u);
        });
    }
    let r;
    if (voice.provider === 'openai') {
        const o = t.openai;
        r = await fetch(o.url.replace(/\/$/, '') + '/audio/speech', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(o.key ? { Authorization: 'Bearer ' + o.key } : {}) },
            body: JSON.stringify({ model: o.model, input: text, voice: voice.voice }),
        });
    } else {
        r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice.voice)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'xi-api-key': t.eleven.key },
            body: JSON.stringify({ text, model_id: t.eleven.model }),
        });
    }
    if (!r.ok) throw new Error(`TTS 오류 ${r.status}`);
    const blob = await r.blob();
    return new Promise((res) => {
        pendingSpeak = res;
        const a = new Audio(URL.createObjectURL(blob));
        audioEl = a;
        a.onended = a.onerror = () => { pendingSpeak = null; res(); };
        a.play().catch(() => { pendingSpeak = null; res(); });
    });
}

/* ---------- STT ---------- */
let rec = null, wantListen = false;

function startRec() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toastr.error('이 브라우저는 음성 인식을 지원하지 않습니다. Chrome/Edge를 쓰거나 텍스트로 입력하세요.'); return; }
    rec = new SR();
    rec.lang = S().stt.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
        for (let i = e.resultIndex; i < e.results.length; i++) {
            const r = e.results[i], txt = r[0].transcript.trim();
            if (!r.isFinal) {
                $('#pc_interim').text(txt);
                if (speaking && S().stt.bargeIn && txt.length >= 2) stopSpeech();
            } else {
                $('#pc_interim').text('');
                if (txt) onUser(txt);
            }
        }
    };
    rec.onend = () => { if (wantListen && inCall) { try { rec.start(); } catch { /* already started */ } } };
    rec.onerror = (e) => { if (e.error === 'not-allowed') { wantListen = false; toastr.error('마이크 권한이 필요합니다. (HTTPS 또는 localhost에서만 동작)'); } };
    try { rec.start(); } catch { /* ignore */ }
}

function setListen(on) {
    wantListen = on;
    if (on) { if (!rec) startRec(); else { try { rec.start(); } catch { /* running */ } } }
    else if (rec) { try { rec.abort(); } catch { /* ignore */ } }
}

/* ---------- call state ---------- */
let inCall = false, busy = false, speaking = false, muted = false;
let contact = null, transcript = [], queued = [], startedAt = 0, timer = null;

function setStatus(t) { $('#pc_status').text(t); }

function renderTranscript() {
    const box = $('#pc_log').empty();
    transcript.forEach((t) => box.append(`<div class="pc_line pc_${t.role}">${esc(t.text)}</div>`));
    box.scrollTop(box[0].scrollHeight);
}

async function startCall(ct) {
    contact = ct; transcript = []; queued = []; inCall = true; muted = false; busy = false;
    startedAt = Date.now();
    sysCache = buildSystem(ct);
    rpPrefix = null;
    $('#pc_book').hide(); $('#pc_call').css('display', 'flex');
    $('#pc_name').text(ct.name);
    $('#pc_avatar').css('background-image', ct.img ? `url("${ct.img}")` : 'none').text(ct.img ? '' : ct.name.slice(0, 1));
    $('#pc_mute').removeClass('active');
    renderTranscript();
    timer = setInterval(() => {
        const sec = Math.floor((Date.now() - startedAt) / 1000);
        $('#pc_time').text(String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0'));
    }, 1000);
    setStatus('RP 컨텍스트 불러오는 중...');
    if (S().contextMode === 'full') {
        rpPrefix = await captureRpPrompt();
        if (!rpPrefix) toastr.warning('RP 프롬프트를 가져오지 못해 가벼운 모드로 진행합니다. (그룹 채팅 등에서 발생할 수 있음)');
    }
    if (!inCall) return;
    setStatus('연결 중...');
    await aiTurn();
}

function onUser(text) {
    if (!inCall) return;
    if (busy) { queued.push(text); return; }
    transcript.push({ role: 'user', text });
    renderTranscript();
    aiTurn();
}

async function aiTurn() {
    busy = true;
    if (!S().stt.bargeIn) setListen(false);
    setStatus('...');
    try {
        const raw = await callAI(buildMessages(transcript));
        if (!inCall) return;
        const reply = cleanSpeech(raw);
        if (reply) {
            transcript.push({ role: 'assistant', text: reply });
            renderTranscript();
            setStatus('말하는 중');
            speaking = true;
            try { await speak(reply, contact.voice); } finally { speaking = false; }
        }
    } catch (e) {
        console.error('[phone_call]', e);
        toastr.error(String(e.message || e));
    }
    busy = false;
    if (!inCall) return;
    if (queued.length) {
        queued.splice(0).forEach((q) => transcript.push({ role: 'user', text: q }));
        renderTranscript();
        return aiTurn();
    }
    if (!muted) setListen(true);
    setStatus(muted ? '마이크 꺼짐 (텍스트 입력 가능)' : '듣는 중');
}

async function summarize() {
    const user = ctx().name1;
    const body = transcript.map((t) => `${t.role === 'user' ? user : contact.name}: ${t.text}`).join('\n');
    const messages = [
        { role: 'system', content: `Summarize this phone call between ${user} and ${contact.name} in 2-3 short sentences, third person, English. Include topics, plans made, emotions, new facts. Output the summary only.` },
        { role: 'user', content: body },
    ];
    return (await callAI(messages, 150)) || '(no summary)';
}

async function hangup() {
    if (!inCall) return;
    inCall = false; wantListen = false;
    clearInterval(timer);
    if (rec) { try { rec.abort(); } catch { /* ignore */ } rec = null; }
    stopSpeech();

    const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
    if (transcript.some((t) => t.role === 'user')) {
        setStatus('통화 요약 중...');
        let summary;
        try { summary = await summarize(); } catch (e) { summary = '(요약 실패) ' + e.message; }
        const log = {
            id: uid(), contactId: contact.id, contactName: contact.name, start: startedAt, minutes, summary,
            transcript: transcript.map((t) => ({ role: t.role, text: t.text })),
        };
        S().logs.push(log);
        save();
        if (S().writeToChat) {
            const line = `📞 Phone call with ${contact.name} (${minutes} min): ${summary}`
                .replace(/\|/g, '/').replace(/\{\{/g, '{ {').replace(/\s*\n\s*/g, ' ');
            try { await ctx().executeSlashCommandsWithOptions('/sys ' + line); }
            catch (e) { console.error('[phone_call] chat write failed', e); }
        }
        toastr.success('통화 요약이 저장되었습니다.');
        renderSettings();
    }
    closePhone();
}

/* ---------- phone UI ---------- */
function buildOverlay() {
    if ($('#pc_overlay').length) return;
    $('body').append(`
    <div id="pc_overlay">
      <div id="pc_phone">
        <div id="pc_book">
          <div class="pc_head"><span>전화번호부</span><button id="pc_close" class="pc_icon fa-solid fa-xmark" title="닫기"></button></div>
          <div id="pc_list"></div>
        </div>
        <div id="pc_call">
          <div id="pc_avatar"></div>
          <div id="pc_name"></div>
          <div id="pc_meta"><span id="pc_status"></span><span id="pc_time">00:00</span></div>
          <div id="pc_log"></div>
          <div id="pc_interim"></div>
          <div id="pc_inputrow"><input id="pc_text" type="text" placeholder="텍스트로 말하기"><button id="pc_send" class="pc_icon fa-solid fa-paper-plane"></button></div>
          <div id="pc_btns">
            <button id="pc_mute" class="pc_round fa-solid fa-microphone" title="마이크"></button>
            <button id="pc_hang" class="pc_round fa-solid fa-phone-slash" title="끊기"></button>
          </div>
        </div>
      </div>
    </div>`);

    $('#pc_close').on('click', closePhone);
    $('#pc_hang').on('click', hangup);
    $('#pc_mute').on('click', function () {
        muted = !muted;
        $(this).toggleClass('active', muted).toggleClass('fa-microphone', !muted).toggleClass('fa-microphone-slash', muted);
        if (muted) { setListen(false); setStatus('마이크 꺼짐 (텍스트 입력 가능)'); }
        else if (!busy) { setListen(true); setStatus('듣는 중'); }
    });
    const sendText = () => { const v = $('#pc_text').val().trim(); if (v) { $('#pc_text').val(''); onUser(v); } };
    $('#pc_send').on('click', sendText);
    $('#pc_text').on('keydown', (e) => { if (e.key === 'Enter') sendText(); });
}

function openPhone() {
    buildOverlay();
    const list = $('#pc_list').empty();
    const contacts = getContacts();
    if (!contacts.length) list.append('<div class="pc_empty">연락처가 없습니다. 캐릭터 채팅을 열거나 확장 설정에서 NPC를 추가하세요.</div>');
    contacts.forEach((ct) => {
        const sub = ct.type === 'npc' ? 'NPC' : '캐릭터';
        const warn = ct.hasVoice ? '' : ' · 목소리 미지정';
        const item = $(`<div class="pc_contact"><div class="pc_thumb"></div><div class="pc_cinfo"><div class="pc_cname">${esc(ct.name)}</div><div class="pc_csub">${sub}${warn}</div></div><span class="fa-solid fa-phone pc_callicon"></span></div>`);
        item.find('.pc_thumb').css('background-image', ct.img ? `url("${ct.img}")` : 'none').text(ct.img ? '' : ct.name.slice(0, 1));
        item.on('click', () => startCall(ct));
        list.append(item);
    });
    $('#pc_call').hide(); $('#pc_book').show();
    $('#pc_overlay').css('display', 'flex');
}

function closePhone() {
    if (inCall) { hangup(); return; }
    $('#pc_overlay').hide();
}

/* ---------- settings UI ---------- */
function voiceEditor(path, v) {
    const prov = v?.provider || 'browser';
    const field = prov === 'browser'
        ? `<select class="text_pole" data-path="${path}.voice"><option value="">(기본 음성)</option>${(window.speechSynthesis?.getVoices() || []).map((x) => `<option>${esc(x.name)}</option>`).join('')}</select>`
        : `<input type="text" class="text_pole" data-path="${path}.voice" placeholder="${prov === 'openai' ? 'voice 이름 (예: alloy)' : 'ElevenLabs voice ID'}">`;
    return `<div class="pc_voice">
      <select class="text_pole" data-path="${path}.provider" data-rerender="1">
        <option value="browser">브라우저 TTS</option><option value="openai">OpenAI 호환 TTS</option><option value="elevenlabs">ElevenLabs</option>
      </select>${field}
      <button class="menu_button pc_test" data-vpath="${path}" title="목소리 테스트">▶</button></div>`;
}

function renderSettings() {
    const root = $('#pc_settings');
    if (!root.length) return;
    const s = S(), c = ctx();
    const profiles = c.extensionSettings.connectionManager?.profiles || [];
    const chars = c.characters || [];

    root.html(`
    <h4>API</h4>
    <label>통화에 쓸 API
      <select class="text_pole" data-path="api.mode" data-rerender="1">
        <option value="profile">연결 프로필 (Connection Manager)</option>
        <option value="custom">직접 입력 (OpenAI 호환)</option>
        <option value="main">현재 메인 API</option>
      </select></label>
    ${s.api.mode === 'profile' ? `<label>프로필
      <select class="text_pole" data-path="api.profileId"><option value="">(선택)</option>${profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
      <small>Extensions → Connection Manager에서 미리 저장해 둔 프로필을 고릅니다. 프로필이 없으면 먼저 만드세요.</small>` : ''}
    ${s.api.mode === 'custom' ? `
      <label>Base URL <input class="text_pole" type="text" data-path="api.url"></label>
      <label>API Key <input class="text_pole" type="password" data-path="api.key"></label>
      <label>모델 <input class="text_pole" type="text" data-path="api.model"></label>
      <label>Temperature <input class="text_pole" type="number" step="0.1" data-path="api.temperature"></label>
      <label class="checkbox_label"><input type="checkbox" data-path="api.cacheMarker"> 프롬프트 캐시 마커 추가 (OpenRouter 등으로 Claude/Gemini를 쓸 때)</label>
      <small>브라우저에서 직접 호출하므로 CORS를 허용하는 서버(OpenAI, OpenRouter, 로컬 서버 등)여야 합니다.</small>` : ''}

    <h4>음성</h4>
    <label>음성 인식 언어 <input class="text_pole" type="text" data-path="stt.lang" placeholder="en-US"></label>
    <label class="checkbox_label"><input type="checkbox" data-path="stt.bargeIn"> 말 끊기 (이어폰 권장, 스피커는 에코 위험)</label>
    <details><summary>OpenAI 호환 TTS 서버</summary>
      <label>Base URL <input class="text_pole" type="text" data-path="tts.openai.url"></label>
      <label>API Key <input class="text_pole" type="password" data-path="tts.openai.key"></label>
      <label>모델 <input class="text_pole" type="text" data-path="tts.openai.model"></label></details>
    <details><summary>ElevenLabs</summary>
      <label>API Key <input class="text_pole" type="password" data-path="tts.eleven.key"></label>
      <label>모델 <input class="text_pole" type="text" data-path="tts.eleven.model"></label></details>

    <h4>통화 옵션</h4>
    <label>RP 컨텍스트
      <select class="text_pole" data-path="contextMode">
        <option value="full">전체 (RP와 동일: 카드·페르소나·로어북·채팅 전부)</option>
        <option value="light">가벼운 모드 (토큰 절약, 로어북 제외)</option>
      </select></label>
    <small>아래 3개 숫자는 가벼운 모드에서만 적용됩니다.</small>
    <label>참고할 최근 RP 메시지 수 <input class="text_pole" type="number" min="0" max="100" data-path="historyCount"></label>
    <label>메시지당 최대 글자 수 <input class="text_pole" type="number" min="50" data-path="msgChars"></label>
    <label>캐릭터/NPC 설정 최대 글자 수 <input class="text_pole" type="number" min="200" data-path="infoChars"></label>
    <label>답변 최대 토큰 <input class="text_pole" type="number" min="30" data-path="replyTokens"></label>
    <label class="checkbox_label"><input type="checkbox" data-path="writeToChat"> 통화 후 요약을 채팅에 남기기 (RP에 반영)</label>

    <h4>캐릭터 목소리</h4>
    <small>지정하지 않으면 브라우저 기본 음성이 쓰입니다.</small>
    ${s.charVoices.map((cv, i) => `<div class="pc_card"><div class="pc_cardhead"><b>${esc(cv.name)}</b><button class="menu_button pc_del" data-kind="charVoices" data-i="${i}">삭제</button></div>${voiceEditor(`charVoices.${i}.voice`, cv.voice)}</div>`).join('')}
    <div class="pc_addrow"><select id="pc_charpick" class="text_pole">${chars.map((ch) => `<option value="${esc(ch.avatar)}">${esc(ch.name)}</option>`).join('')}</select>
      <button id="pc_addchar" class="menu_button">추가</button></div>

    <h4>NPC 연락처</h4>
    ${s.npcs.map((n, i) => `<div class="pc_card"><div class="pc_cardhead"><b>${esc(n.name || '새 NPC')}</b><button class="menu_button pc_del" data-kind="npcs" data-i="${i}">삭제</button></div>
      <label>이름 <input class="text_pole" type="text" data-path="npcs.${i}.name" data-rerender="1"></label>
      <label>전화번호부에 표시 <select class="text_pole" data-path="npcs.${i}.owner"><option value="">모든 채팅</option>${chars.map((ch) => `<option value="${esc(ch.avatar)}">${esc(ch.name)} 채팅에서만</option>`).join('')}</select></label>
      <label>설정 (성격, 말투, 사용자와의 관계)<textarea class="text_pole" rows="4" data-path="npcs.${i}.description"></textarea></label>
      ${voiceEditor(`npcs.${i}.voice`, n.voice)}</div>`).join('')}
    <button id="pc_addnpc" class="menu_button">+ NPC 추가</button>

    <h4>통화 기록</h4>
    ${s.logs.length ? s.logs.slice().reverse().map((l) => `<div class="pc_card"><div class="pc_cardhead"><b>${esc(l.contactName)}</b><small>${esc(new Date(l.start).toLocaleString())} · ${l.minutes}분</small></div><div class="pc_logsum">${esc(l.summary)}</div><button class="menu_button pc_dellog" data-id="${l.id}">삭제</button></div>`).join('') : '<small>아직 통화 기록이 없습니다.</small>'}
    `);

    // bind values
    root.find('[data-path]').each(function () {
        const el = $(this), v = getPath(s, el.attr('data-path'));
        if (el.is(':checkbox')) el.prop('checked', !!v); else el.val(v ?? '');
    });
    root.find('[data-path]').on('change', function () {
        const el = $(this);
        const val = el.is(':checkbox') ? el.prop('checked') : el.attr('type') === 'number' ? Number(el.val()) : el.val();
        setPath(s, el.attr('data-path'), val);
        save();
        if (el.attr('data-rerender')) renderSettings();
    });

    root.find('.pc_test').on('click', async function () {
        try { await speak('안녕하세요, 목소리 테스트입니다.', getPath(S(), $(this).attr('data-vpath'))); }
        catch (e) { toastr.error(String(e.message || e)); }
    });
    root.find('.pc_del').on('click', function () { S()[$(this).data('kind')].splice(Number($(this).data('i')), 1); save(); renderSettings(); });
    root.find('.pc_dellog').on('click', function () { const id = $(this).attr('data-id'); s.logs = s.logs.filter((l) => l.id !== id); save(); renderSettings(); });
    $('#pc_addnpc').on('click', () => { const cur = !c.groupId && c.characterId !== undefined ? c.characters[c.characterId]?.avatar || '' : '';
        s.npcs.push({ id: uid(), name: '', description: '', owner: cur, voice: newVoice() }); save(); renderSettings(); });
    $('#pc_addchar').on('click', () => {
        const av = $('#pc_charpick').val(), ch = chars.find((x) => x.avatar === av);
        if (!ch || s.charVoices.some((x) => x.avatar === av)) return;
        s.charVoices.push({ avatar: av, name: ch.name, voice: newVoice() }); save(); renderSettings();
    });
}

/* ---------- init ---------- */
jQuery(() => {
    S();
    $('#leftSendForm').append('<div id="pc_btn" class="fa-solid fa-phone interactable" title="전화" tabindex="0"></div>');
    $('#pc_btn').on('click', openPhone);
    $('#extensionsMenu').append('<div id="pc_menu" class="list-group-item flex-container flexGap5 interactable" tabindex="0"><div class="fa-solid fa-phone extensionsMenuExtensionButton"></div>전화</div>');
    $('#pc_menu').on('click', openPhone);

    $('#extensions_settings2').append(`
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header"><b>📞 전화</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
        <div class="inline-drawer-content" id="pc_settings"></div>
      </div>`);
    renderSettings();
    if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => renderSettings();
    ctx().eventSource.on(ctx().eventTypes.CHAT_CHANGED, () => { if (!inCall) $('#pc_overlay').hide(); });
});
