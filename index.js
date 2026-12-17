import { getContext, extension_settings } from '../../../extensions.js';

const MODULE = 'phone_call';

const LANGS = {
    en: { label: '영어', name: 'English', sr: 'en-US', el: 'en' },
    ja: { label: '일본어', name: 'Japanese', sr: 'ja-JP', el: 'ja' },
    ko: { label: '한국어', name: 'Korean', sr: 'ko-KR', el: 'ko' },
};

const DEFAULTS = {
    profileId: '',          // Connection Manager 프로필 ID ('' = 현재 연결)
    callLang: 'ko',         // 캐릭터가 말하는 언어
    micLang: 'ko',          // 내 음성 인식 언어
    subLang: 'ko',          // 자막(번역) 언어: ko / en / ja / off
    elevenKey: '',
    elevenModel: 'eleven_flash_v2_5',
    defaultVoice: '',
    maxTokens: 300,
};

/* ---------------- 유틸 ---------------- */

function S() {
    if (!extension_settings[MODULE]) extension_settings[MODULE] = {};
    for (const k in DEFAULTS) {
        if (extension_settings[MODULE][k] === undefined) extension_settings[MODULE][k] = DEFAULTS[k];
    }
    return extension_settings[MODULE];
}
const saveS = () => getContext().saveSettingsDebounced();
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sub = t => { const c = getContext(); return c.substituteParams ? c.substituteParams(t) : t; };

function needSub() {
    const s = S();
    return s.subLang !== 'off' && s.subLang !== s.callLang;
}

/* ---------------- 채팅별 전화번호부 (chat metadata) ---------------- */

function getBook() {
    const md = getContext().chatMetadata;
    if (!md.phone_book) md.phone_book = { contacts: [], overrides: {} };
    if (!md.phone_book.contacts) md.phone_book.contacts = [];
    if (!md.phone_book.overrides) md.phone_book.overrides = {};
    return md.phone_book;
}
const saveBook = () => getContext().saveMetadata();

function autoContacts() {
    const ctx = getContext();
    let chars = [];
    if (ctx.groupId) {
        const g = (ctx.groups || []).find(x => x.id == ctx.groupId);
        chars = (g?.members || []).map(av => ctx.characters.find(c => c.avatar === av)).filter(Boolean);
    } else if (ctx.characterId !== undefined && ctx.characters[ctx.characterId]) {
        chars = [ctx.characters[ctx.characterId]];
    }
    return chars.map(c => ({
        id: 'char:' + c.avatar,
        name: c.name,
        photo: `/thumbnail?type=avatar&file=${encodeURIComponent(c.avatar)}`,
        card: [c.description, c.personality, c.scenario].filter(Boolean).map(sub).join('\n').slice(0, 3500),
        voiceId: '',
        note: '',
    }));
}

function allContacts() {
    const b = getBook();
    const auto = autoContacts().map(c => ({ ...c, ...(b.overrides[c.id] || {}), auto: true }));
    const manual = b.contacts.map(c => ({ ...c, auto: false }));
    return [...auto, ...manual];
}

/* ---------------- 오버레이 ---------------- */

function overlay(html) {
    let el = document.getElementById('pc_overlay');
    if (!el) {
        el = document.createElement('div');
        el.id = 'pc_overlay';
        document.body.appendChild(el);
    }
    el.innerHTML = html;
    return el;
}
const closeOverlay = () => document.getElementById('pc_overlay')?.remove();

function openBook() {
    const ctx = getContext();
    if (!ctx.chatId) { toastr.warning('먼저 채팅에 들어가 주세요.'); return; }
    const list = allContacts();
    const rows = list.map(c => `
        <div class="pc_row" data-id="${esc(c.id)}">
            <img class="pc_av" src="${esc(c.photo || '')}" onerror="this.style.visibility='hidden'">
            <div class="pc_name">${esc(c.name)}</div>
            <button class="pc_icon pc_edit" title="편집"><i class="fa-solid fa-pen"></i></button>
            <button class="pc_call" title="전화"><i class="fa-solid fa-phone"></i></button>
        </div>`).join('');
    const el = overlay(`
        <div class="pc_screen">
            <div class="pc_top">
                <button class="pc_pill" id="pc_add">+ 추가</button>
                <button class="pc_circle" id="pc_close"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <h1 class="pc_title">전화번호부</h1>
            <div class="pc_list">${rows || '<div class="pc_empty">연락처가 없어요. 추가 버튼으로 만들어 주세요.</div>'}</div>
        </div>`);
    el.querySelector('#pc_close').onclick = closeOverlay;
    el.querySelector('#pc_add').onclick = () => openEditor(null);
    el.querySelectorAll('.pc_row').forEach(row => {
        const c = list.find(x => x.id === row.dataset.id);
        row.querySelector('.pc_edit').onclick = () => openEditor(c);
        row.querySelector('.pc_call').onclick = () => startCall(c);
    });
}

function openEditor(c) {
    const isNew = !c;
    let photo = c?.photo || '';
    const el = overlay(`
        <div class="pc_screen">
            <div class="pc_top">
                <button class="pc_pill" id="pc_back">← 뒤로</button>
                <button class="pc_circle" id="pc_close"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <h1 class="pc_title">${isNew ? '인물 추가' : '연락처 편집'}</h1>
            <div class="pc_form">
                <div class="pc_photo_wrap">
                    <img id="pc_photo" class="pc_av big" src="${esc(photo)}" onerror="this.style.visibility='hidden'">
                    <button class="pc_pill" id="pc_pick">사진 선택</button>
                    <input type="file" id="pc_file" accept="image/*" hidden>
                </div>
                <label>저장명<input id="pc_f_name" value="${esc(c?.name || '')}"></label>
                <label>ElevenLabs Voice ID<input id="pc_f_voice" placeholder="비우면 기본 Voice ID 사용" value="${esc(c?.voiceId || '')}"></label>
                <label>${c?.auto ? '추가 메모 (캐릭터 카드에 덧붙임)' : '인물 설정 (성격, 말투, 나와의 관계)'}
                    <textarea id="pc_f_note" rows="5">${esc(c?.note || '')}</textarea></label>
                <div class="pc_form_btns">
                    <button class="pc_pill solid" id="pc_save">저장</button>
                    ${(!isNew && !c.auto) ? '<button class="pc_pill danger" id="pc_del">삭제</button>' : ''}
                </div>
            </div>
        </div>`);
    el.querySelector('#pc_close').onclick = closeOverlay;
    el.querySelector('#pc_back').onclick = openBook;
    el.querySelector('#pc_pick').onclick = () => el.querySelector('#pc_file').click();
    el.querySelector('#pc_file').onchange = async e => {
        const f = e.target.files[0];
        if (!f) return;
        photo = await resizeImage(f, 256);
        const img = el.querySelector('#pc_photo');
        img.src = photo;
        img.style.visibility = 'visible';
    };
    el.querySelector('#pc_save').onclick = async () => {
        const name = el.querySelector('#pc_f_name').value.trim();
        if (!name) { toastr.warning('저장명을 입력해 주세요.'); return; }
        const data = {
            name,
            photo,
            voiceId: el.querySelector('#pc_f_voice').value.trim(),
            note: el.querySelector('#pc_f_note').value.trim(),
        };
        const b = getBook();
        if (isNew) b.contacts.push({ id: 'm:' + Date.now(), ...data });
        else if (c.auto) b.overrides[c.id] = data;
        else Object.assign(b.contacts.find(x => x.id === c.id) || {}, data);
        await saveBook();
        openBook();
    };
    const del = el.querySelector('#pc_del');
    if (del) del.onclick = async () => {
        if (!confirm('이 연락처를 삭제할까요?')) return;
        const b = getBook();
        b.contacts = b.contacts.filter(x => x.id !== c.id);
        await saveBook();
        openBook();
    };
}

function resizeImage(file, size) {
    return new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const s = Math.min(img.width, img.height);
                const cv = document.createElement('canvas');
                cv.width = cv.height = size;
                cv.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
                resolve(cv.toDataURL('image/jpeg', 0.85));
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    });
}

/* ---------------- LLM ---------------- */

async function llm(messages, maxTokens) {
    const ctx = getContext();
    const s = S();
    let out = '';
    if (s.profileId) {
        if (!ctx.ConnectionManagerRequestService) throw new Error('Connection Manager를 사용할 수 없습니다. SillyTavern을 업데이트해 주세요.');
        const res = await ctx.ConnectionManagerRequestService.sendRequest(s.profileId, messages, maxTokens);
        out = typeof res === 'string' ? res : (res?.content ?? '');
    } else {
        const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
        const prompt = messages.filter(m => m.role !== 'system')
            .map(m => `${m.role === 'user' ? 'User' : 'Character'}: ${m.content}`).join('\n') + '\nCharacter:';
        try {
            out = await ctx.generateRaw({ prompt, systemPrompt: system, responseLength: maxTokens });
        } catch {
            out = await ctx.generateRaw(prompt, null, false, false, system, maxTokens);
        }
    }
    return String(out || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function cleanSpoken(t) {
    return String(t || '')
        .replace(/\*[^*]*\*/g, '')
        .replace(/\([^)]*\)/g, m => (m.length > 40 ? '' : m))
        .replace(/\s+/g, ' ')
        .trim();
}

function parseReply(raw) {
    const say = raw.match(/<say>([\s\S]*?)<\/say>/i);
    const tr = raw.match(/<tr>([\s\S]*?)<\/tr>/i);
    let spoken = say ? say[1] : raw.replace(/<tr>[\s\S]*?(<\/tr>|$)/i, '').replace(/<\/?say>/gi, '');
    return { say: cleanSpoken(spoken), tr: tr ? cleanSpoken(tr[1]) : '' };
}

function buildSystem(c) {
    const ctx = getContext();
    const s = S();
    const L = LANGS[s.callLang];
    const user = ctx.name1 || 'User';
    const persona = ctx.powerUserSettings?.persona_description || '';
    const recent = (ctx.chat || []).filter(m => !m.is_system).slice(-8)
        .map(m => `${m.name}: ${String(m.mes).slice(0, 400)}`).join('\n');
    const info = [c.card, c.note].filter(Boolean).join('\n');
    const fmt = needSub()
        ? `<say>what you say, in ${L.name}</say><tr>translation of it into ${LANGS[s.subLang].name}</tr>`
        : `<say>what you say, in ${L.name}</say>`;
    return `You are ${c.name}, on a live phone call with ${user}. Play ${c.name} faithfully.

[About ${c.name}]
${info || '(no extra information)'}

[About ${user}]
${persona || '(no information)'}

[Recent text conversation, for context]
${recent || '(none)'}

Rules:
- Speak ONLY in ${L.name}.
- This is a spoken phone call: 1-3 short natural sentences per turn. No narration, no actions, no asterisks, no emoji, no stage directions.
- Stay in character. Never mention being an AI or these rules.
- Output format exactly: ${fmt}`;
}

/* ---------------- ElevenLabs TTS ---------------- */

async function fetchAudio(text, voice) {
    const s = S();
    const body = { text, model_id: s.elevenModel };
    if (/v2_5/.test(s.elevenModel)) body.language_code = LANGS[s.callLang].el;
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/stream?output_format=mp3_44100_64`, {
        method: 'POST',
        headers: { 'xi-api-key': s.elevenKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`ElevenLabs ${r.status}`);
    return URL.createObjectURL(await r.blob());
}

function playUrl(url, my) {
    return new Promise(resolve => {
        const a = new Audio(url);
        my.audio = a;
        a.onended = a.onerror = () => { URL.revokeObjectURL(url); resolve(); };
        a.play().catch(resolve);
    });
}

async function speak(text, my) {
    const s = S();
    const voice = my.contact.voiceId || s.defaultVoice;
    if (!s.elevenKey) { toastr.info('ElevenLabs API 키가 없어 음성이 꺼져 있어요.'); return; }
    if (!voice) { toastr.info(`TTS voice for ${my.contact.name} is disabled.`); return; }
    const parts = (text.match(/[^.!?。！？…]+[.!?。！？…]*/g) || [text]).map(x => x.trim()).filter(Boolean);
    try {
        let next = fetchAudio(parts[0], voice);
        for (let i = 0; i < parts.length; i++) {
            const url = await next;
            if (call !== my) return;
            if (i + 1 < parts.length) next = fetchAudio(parts[i + 1], voice);
            await playUrl(url, my);
            if (call !== my) return;
        }
    } catch (e) {
        console.error(e);
        toastr.error('TTS 오류: ' + e.message);
    }
}

/* ---------------- 통화 ---------------- */

let call = null;
let rec = null;

function connectingScreen(c) {
    overlay(`
        <div class="pc_screen pc_connecting">
            <img class="pc_av huge" src="${esc(c.photo || '')}" onerror="this.style.visibility='hidden'">
            <div class="pc_cname">${esc(c.name)}</div>
            <div class="pc_connect_txt">연결중<span class="pc_dots"></span></div>
        </div>`);
}

async function startCall(c) {
    const my = call = { contact: c, history: [], busy: false, micOn: false, pending: [], audio: null, startedAt: null, timer: null };
    connectingScreen(c);
    try {
        my.history.push({ role: 'user', content: '(The phone call connects. Answer the phone.)' });
        const raw = await llm([{ role: 'system', content: buildSystem(c) }, ...my.history], S().maxTokens);
        if (call !== my) return;
        const r = await finishParse(raw);
        my.history.push({ role: 'assistant', content: fmtHistory(r) });
        renderCall(my);
        addBubble('char', r.say, r.tr);
        my.busy = true;
        await speak(r.say, my);
        my.busy = false;
        if (call !== my) return;
        toggleMic(true);
        flushPending(my);
    } catch (e) {
        console.error(e);
        toastr.error('연결 실패: ' + e.message);
        if (call === my) { call = null; openBook(); }
    }
}

function fmtHistory(r) {
    return needSub() && r.tr ? `<say>${r.say}</say><tr>${r.tr}</tr>` : `<say>${r.say}</say>`;
}

async function finishParse(raw) {
    const r = parseReply(raw);
    if (needSub() && !r.tr && r.say) {
        try {
            const t = await llm([
                { role: 'system', content: `Translate the user's text into ${LANGS[S().subLang].name}. Output only the translation.` },
                { role: 'user', content: r.say },
            ], 200);
            r.tr = cleanSpoken(t);
        } catch { /* 자막 실패는 무시 */ }
    }
    return r;
}

function renderCall(my) {
    const c = my.contact;
    const el = overlay(`
        <div class="pc_screen pc_callscreen">
            <div class="pc_callhead">
                <img class="pc_av" src="${esc(c.photo || '')}" onerror="this.style.visibility='hidden'">
                <div class="pc_headtxt"><div class="pc_cname">${esc(c.name)}</div><div id="pc_time" class="pc_time">00:00</div></div>
                <button id="pc_cc" class="pc_cc ${needSub() ? 'on' : ''}">CC</button>
            </div>
            <div class="pc_log ${needSub() ? '' : 'pc_nosub'}" id="pc_log"></div>
            <div class="pc_inputrow">
                <input id="pc_text" placeholder="텍스트로 말하기" autocomplete="off">
                <button id="pc_send" class="pc_icon"><i class="fa-solid fa-paper-plane"></i></button>
            </div>
            <div class="pc_btns">
                <button id="pc_mic" class="pc_round gray"><i class="fa-solid fa-microphone"></i></button>
                <button id="pc_hang" class="pc_round red"><i class="fa-solid fa-phone-slash"></i></button>
            </div>
        </div>`);
    my.startedAt = Date.now();
    my.timer = setInterval(() => {
        const t = Math.floor((Date.now() - my.startedAt) / 1000);
        const e = document.getElementById('pc_time');
        if (e) e.textContent = String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
    }, 1000);
    el.querySelector('#pc_hang').onclick = hangUp;
    el.querySelector('#pc_mic').onclick = () => toggleMic(!my.micOn);
    el.querySelector('#pc_cc').onclick = e => {
        e.currentTarget.classList.toggle('on');
        el.querySelector('#pc_log').classList.toggle('pc_nosub');
    };
    const send = () => {
        const i = el.querySelector('#pc_text');
        const t = i.value.trim();
        if (!t) return;
        i.value = '';
        userSay(t);
    };
    el.querySelector('#pc_send').onclick = send;
    el.querySelector('#pc_text').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); send(); } };
}

function addBubble(who, text, tr) {
    const log = document.getElementById('pc_log');
    if (!log) return;
    const b = document.createElement('div');
    b.className = 'pc_b ' + (who === 'user' ? 'pc_user' : 'pc_charb');
    b.innerHTML = `<div class="pc_orig">${esc(text)}</div>` + (who === 'char' && tr ? `<div class="pc_tr">${esc(tr)}</div>` : '');
    log.appendChild(b);
    log.scrollTop = log.scrollHeight;
}

function typing(on) {
    const log = document.getElementById('pc_log');
    if (!log) return;
    log.querySelector('.pc_typing')?.remove();
    if (on) {
        const t = document.createElement('div');
        t.className = 'pc_b pc_charb pc_typing';
        t.innerHTML = '<span class="pc_dots"></span>';
        log.appendChild(t);
        log.scrollTop = log.scrollHeight;
    }
}

function userSay(text) {
    if (!call) return;
    if (call.busy) { call.pending.push(text); addBubble('user', text); return; }
    turn(call, text, true);
}

function flushPending(my) {
    if (call !== my || !my.pending.length) return;
    const t = my.pending.splice(0).join(' ');
    my.history.push({ role: 'user', content: t });
    turn(my, null, false);
}

async function turn(my, text, showBubble) {
    my.busy = true;
    pauseMic();
    if (text) {
        if (showBubble) addBubble('user', text);
        my.history.push({ role: 'user', content: text });
    }
    typing(true);
    try {
        const raw = await llm([{ role: 'system', content: buildSystem(my.contact) }, ...my.history], S().maxTokens);
        if (call !== my) return;
        const r = await finishParse(raw);
        if (call !== my) return;
        typing(false);
        my.history.push({ role: 'assistant', content: fmtHistory(r) });
        addBubble('char', r.say, r.tr);
        await speak(r.say, my);
    } catch (e) {
        console.error(e);
        typing(false);
        toastr.error('응답 실패: ' + e.message);
    }
    if (call !== my) return;
    my.busy = false;
    if (my.pending.length) { flushPending(my); return; }
    if (my.micOn) startRec();
}

function hangUp() {
    if (!call) return closeOverlay();
    clearInterval(call.timer);
    try { call.audio?.pause(); } catch { /* noop */ }
    pauseMic();
    call = null;
    openBook();
}

/* ---------------- 마이크 ---------------- */

function setMicUi(on) {
    const b = document.getElementById('pc_mic');
    if (b) { b.classList.toggle('gray', !on); b.classList.toggle('pink', on); }
}

function toggleMic(on) {
    if (!call) return;
    if (on) {
        if (!window.isSecureContext) {
            toastr.error('마이크 권한이 필요합니다. (HTTPS 또는 localhost에서만 동작)');
            call.micOn = false; setMicUi(false); return;
        }
        if (!(window.SpeechRecognition || window.webkitSpeechRecognition)) {
            toastr.error('이 브라우저는 음성 인식을 지원하지 않아요. 텍스트로 말해 주세요.');
            call.micOn = false; setMicUi(false); return;
        }
        call.micOn = true;
        setMicUi(true);
        if (!call.busy) startRec();
    } else {
        call.micOn = false;
        setMicUi(false);
        pauseMic();
    }
}

function startRec() {
    if (rec || !call) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    const r = new SR();
    r.lang = LANGS[S().micLang].sr;
    r.continuous = true;
    r.interimResults = false;
    r.onresult = e => {
        for (let i = e.resultIndex; i < e.results.length; i++) {
            if (e.results[i].isFinal) {
                const t = e.results[i][0].transcript.trim();
                if (t) userSay(t);
            }
        }
    };
    r.onerror = e => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
            toastr.error('마이크 권한이 필요합니다. (HTTPS 또는 localhost에서만 동작)');
            if (call) call.micOn = false;
            setMicUi(false);
        }
    };
    r.onend = () => {
        rec = null;
        if (call && call.micOn && !call.busy) setTimeout(startRec, 200);
    };
    rec = r;
    try { r.start(); } catch { rec = null; }
}

function pauseMic() {
    if (!rec) return;
    rec.onend = null;
    try { rec.stop(); } catch { /* noop */ }
    rec = null;
}

/* ---------------- 설정 UI ---------------- */

function profileOptions() {
    const ps = extension_settings.connectionManager?.profiles || [];
    return '<option value="">현재 연결 사용</option>' +
        ps.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
}

function langOptions(withOff) {
    return Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('') +
        (withOff ? '<option value="off">끄기</option>' : '');
}

function mountSettings() {
    const s = S();
    const html = `
    <div class="pc_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>📞 전화 (Phone Call)</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label>API 프로필</label>
                <select id="pc_s_profile" class="text_pole">${profileOptions()}</select>
                <label>캐릭터가 말하는 언어</label>
                <select id="pc_s_call" class="text_pole">${langOptions(false)}</select>
                <label>내 음성 인식 언어</label>
                <select id="pc_s_mic" class="text_pole">${langOptions(false)}</select>
                <label>자막(번역) 언어</label>
                <select id="pc_s_sub" class="text_pole">${langOptions(true)}</select>
                <label>ElevenLabs API 키</label>
                <input id="pc_s_key" class="text_pole" type="password" autocomplete="off">
                <label>ElevenLabs 모델</label>
                <select id="pc_s_model" class="text_pole">
                    <option value="eleven_flash_v2_5">eleven_flash_v2_5 (가장 빠름)</option>
                    <option value="eleven_turbo_v2_5">eleven_turbo_v2_5</option>
                    <option value="eleven_multilingual_v2">eleven_multilingual_v2 (고음질)</option>
                </select>
                <label>기본 Voice ID</label>
                <input id="pc_s_voice" class="text_pole" placeholder="연락처에 Voice ID가 없을 때 사용">
                <label>응답 최대 토큰</label>
                <input id="pc_s_tokens" class="text_pole" type="number" min="50" max="1000">
                <div class="menu_button" id="pc_s_open" style="margin-top:8px">전화번호부 열기</div>
            </div>
        </div>
    </div>`;
    $('#extensions_settings').append(html);

    const bind = (id, key, num) => {
        const el = document.getElementById(id);
        el.value = s[key];
        el.addEventListener('change', () => { s[key] = num ? Number(el.value) : el.value; saveS(); });
        el.addEventListener('input', () => { if (el.tagName === 'INPUT') { s[key] = num ? Number(el.value) : el.value; saveS(); } });
    };
    bind('pc_s_profile', 'profileId');
    bind('pc_s_call', 'callLang');
    bind('pc_s_mic', 'micLang');
    bind('pc_s_sub', 'subLang');
    bind('pc_s_key', 'elevenKey');
    bind('pc_s_model', 'elevenModel');
    bind('pc_s_voice', 'defaultVoice');
    bind('pc_s_tokens', 'maxTokens', true);

    // 프로필 목록은 열 때마다 새로고침
    const refresh = () => {
        const sel = document.getElementById('pc_s_profile');
        sel.innerHTML = profileOptions();
        sel.value = s.profileId;
    };
    $('.pc_settings .inline-drawer-toggle').on('click', refresh);
    document.getElementById('pc_s_profile').addEventListener('focus', refresh);
    document.getElementById('pc_s_open').onclick = openBook;
}

function mountButtons() {
    $('#extensionsMenu').append(`
        <div id="pc_menu_btn" class="list-group-item flex-container flexGap5" title="전화">
            <div class="fa-solid fa-phone extensionsMenuExtensionButton"></div>
            <span>전화</span>
        </div>`);
    $('#pc_menu_btn').on('click', () => { $('#extensionsMenu').hide(); openBook(); });
}

jQuery(() => {
    mountSettings();
    mountButtons();
    const ctx = getContext();
    ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
        if (call) { clearInterval(call.timer); try { call.audio?.pause(); } catch { /* noop */ } pauseMic(); call = null; }
        closeOverlay();
    });
});
