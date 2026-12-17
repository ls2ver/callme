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
    maxTokens: 200,
    bargeIn: true,          // 상대가 말하는 중에 내가 말하면 끊기
    commitMs: 700,          // 말이 멈춘 뒤 확정까지 대기(ms). 작을수록 빠름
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
    const md = getContext().chatMetadata || (window.__pcFallbackMeta = window.__pcFallbackMeta || {});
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
    el.onclick = null;
    el.onchange = null;
    el.innerHTML = html;
    return el;
}
const closeOverlay = () => document.getElementById('pc_overlay')?.remove();

let bookList = [];
let lastAct = 0;
// 다른 확장/테마가 click을 막아도 동작하도록 pointerup 단계에서도 처리 (중복 방지 포함)
function rowAction(ev) {
    const btn = ev.target?.closest?.('#pc_overlay .pc_call, #pc_overlay .pc_edit');
    if (!btn) return;
    const row = btn.closest('.pc_row');
    const c = bookList.find(x => x.id === row?.dataset.id);
    if (!c) return;
    const now = Date.now();
    if (now - lastAct < 700) return;
    lastAct = now;
    if (btn.classList.contains('pc_call')) safeStart(c);
    else openEditor(c);
}

function safeStart(c) {
    try {
        console.log('[phone] startCall', c);
        toastr.info(`${c?.name || ''}에게 전화를 겁니다…`);
        startCall(c).catch(e => {
            console.error('[phone] startCall 오류', e);
            toastr.error('전화 오류: ' + (e?.message || e));
        });
    } catch (e) {
        console.error('[phone] startCall 동기 오류', e);
        toastr.error('전화 오류: ' + (e?.message || e));
    }
}

function openBook() {
    try {
        openBookInner();
    } catch (e) {
        console.error('[phone] 전화번호부 오류', e);
        toastr.error('전화번호부 오류: ' + (e?.message || e));
        // 최소한의 화면이라도 열기
        try {
            const el = overlay(`
                <div class="pc_screen">
                    <div class="pc_top"><span></span><button class="pc_circle" id="pc_close"><i class="fa-solid fa-xmark"></i></button></div>
                    <h1 class="pc_title">전화번호부</h1>
                    <div class="pc_err">${esc(e?.message || e)}</div>
                </div>`);
            el.querySelector('#pc_close').onclick = closeOverlay;
        } catch { /* noop */ }
    }
}

function openBookInner() {
    const ctx = getContext();
    if (!ctx.chatId) { toastr.warning('먼저 채팅에 들어가 주세요.'); return; }
    const list = allContacts();
    const rows = list.map(c => `
        <div class="pc_row" data-id="${esc(c.id)}">
            <img class="pc_av" src="${esc(c.photo || '')}" onerror="this.style.visibility='hidden'">
            <div class="pc_info">
                <div class="pc_name">${esc(c.name)}</div>
                <input class="pc_voice" placeholder="Voice ID (비우면 기본값)" value="${esc(c.voiceId || '')}" autocomplete="off">
            </div>
            <button type="button" class="pc_icon pc_edit" title="편집"><i class="fa-solid fa-pen"></i></button>
            <button type="button" class="pc_call" title="전화"><i class="fa-solid fa-phone"></i></button>
        </div>`).join('');
    const el = overlay(`
        <div class="pc_screen">
            <div class="pc_top">
                <button class="pc_pill" id="pc_add">+ 추가</button>
                <button class="pc_circle" id="pc_close"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <h1 class="pc_title">전화번호부 <small class="pc_ver">v1.4</small></h1>
            <div class="pc_list">${rows || '<div class="pc_empty">연락처가 없어요. 추가 버튼으로 만들어 주세요.</div>'}</div>
        </div>`);
    el.querySelector('#pc_close').onclick = closeOverlay;
    el.querySelector('#pc_add').onclick = () => openEditor(null);
    bookList = list;
    el.onchange = async ev => {
        const inp = ev.target.closest('.pc_voice');
        if (!inp) return;
        const row = inp.closest('.pc_row');
        const c = list.find(x => x.id === row?.dataset.id);
        if (!c) return;
        const v = inp.value.trim();
        const b = getBook();
        if (c.auto) b.overrides[c.id] = { ...(b.overrides[c.id] || {}), voiceId: v };
        else { const m = b.contacts.find(x => x.id === c.id); if (m) m.voiceId = v; }
        c.voiceId = v;
        await saveBook();
        toastr.success('Voice ID 저장됨');
    };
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

/* ---------------- LLM (일반 / 스트리밍) ---------------- */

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

// 가능하면 스트리밍으로 받고, 안 되면 일반 호출로 대체. onText(누적텍스트)를 계속 호출.
async function streamLLM(messages, maxTokens, signal, onText) {
    const ctx = getContext();
    const s = S();
    if (s.profileId && ctx.ConnectionManagerRequestService) {
        try {
            const res = await ctx.ConnectionManagerRequestService.sendRequest(
                s.profileId, messages, maxTokens,
                { stream: true, signal, extractData: true, includePreset: true, includeInstruct: true, instructSettings: {} },
            );
            const it = typeof res === 'function' ? res() : res;
            if (it && typeof it[Symbol.asyncIterator] === 'function') {
                let acc = '';
                for await (const chunk of it) {
                    if (signal.aborted) break;
                    const t = typeof chunk === 'string' ? chunk : (chunk?.text ?? '');
                    acc = (acc && t.length >= acc.length && t.startsWith(acc)) ? t : (acc + t);
                    onText(acc);
                }
                return acc;
            }
            const out = typeof res === 'string' ? res : (res?.content ?? '');
            onText(out);
            return out;
        } catch (e) {
            if (signal.aborted) throw e;
            console.warn('[phone] 스트리밍 실패, 일반 호출로 전환', e);
        }
    }
    const out = await llm(messages, maxTokens);
    if (!signal.aborted) onText(out);
    return out;
}

function cleanSpoken(t) {
    return String(t || '')
        .replace(/\*[^*]*\*/g, '')
        .replace(/\([^)]*\)/g, m => (m.length > 40 ? '' : m))
        .replace(/\s+/g, ' ')
        .trim();
}

function displayText(t) {
    return String(t || '').replace(/\*[^*]*\*/g, '').replace(/\*[^*]*$/, '').replace(/\s+/g, ' ').trim();
}

function parseReply(raw) {
    raw = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
    const say = raw.match(/<say>([\s\S]*?)(<\/say>|<tr>|$)/i);
    const tr = raw.match(/<tr>([\s\S]*?)(<\/tr>|$)/i);
    const spoken = say ? say[1] : raw.replace(/<tr>[\s\S]*$/i, '').replace(/<\/?say>/gi, '');
    return { say: cleanSpoken(spoken), tr: tr ? cleanSpoken(tr[1]) : '' };
}

// 스트리밍 중 <say> 안의 텍스트만 뽑기
function extractSay(acc) {
    let t = String(acc || '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trimStart();
    const i = t.search(/<say>/i);
    if (i >= 0) t = t.slice(i + 5);
    else if (/^<\/?s?a?y?$/i.test(t)) return { text: '' };
    const end = t.search(/<\/say>|<tr>/i);
    if (end >= 0) t = t.slice(0, end);
    else t = t.replace(/<[^>]{0,5}$/, '');
    return { text: t };
}

async function translateLine(text) {
    try {
        const t = await llm([
            { role: 'system', content: `Translate the user's text into ${LANGS[S().subLang].name}. Output only the translation.` },
            { role: 'user', content: text },
        ], 200);
        return cleanSpoken(t);
    } catch { return ''; }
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
- Speak ONLY in ${L.name}. ${user} may speak a mix of languages; understand all of them but always answer in ${L.name}.
- This is a live spoken phone call: reply FAST and SHORT, 1-2 natural short sentences. Start speaking immediately, no preamble. No narration, no actions, no asterisks, no emoji, no stage directions.
- If the user's last line seems cut off or interrupts you, react naturally.
- Stay in character. Never mention being an AI or these rules.
- Output format exactly: ${fmt}`;
}

/* ---------------- ElevenLabs TTS (문장 단위 파이프라인) ---------------- */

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

let ttsActive = 0;
const ttsWaiters = [];
async function ttsFetch(text, voice) {
    if (ttsActive >= 3) await new Promise(r => ttsWaiters.push(r));
    ttsActive++;
    try { return await fetchAudio(text, voice); }
    finally { ttsActive--; ttsWaiters.shift()?.(); }
}

function playUrl(url, my) {
    return new Promise(resolve => {
        const a = new Audio(url);
        my.audio = a;
        const done = () => { my.stopAudio = null; URL.revokeObjectURL(url); resolve(); };
        a.onended = a.onerror = done;
        my.stopAudio = () => { try { a.pause(); } catch { /* noop */ } done(); };
        a.play().catch(done);
    });
}

async function playLoop(my) {
    try {
        while (my.q.length) {
            const it = my.q.shift();
            const url = await it.p;
            if (!url) continue;
            if (call !== my || it.g !== my.gen) { URL.revokeObjectURL(url); continue; }
            await playUrl(url, my);
        }
    } finally {
        my.player = null;
    }
}

function enqueueSpeech(my, raw) {
    const text = cleanSpoken(raw);
    if (!text || !/[\p{L}\p{N}]/u.test(text)) return;
    const s = S();
    const voice = my.contact.voiceId || s.defaultVoice;
    if (!s.elevenKey) {
        if (!my.warned) { my.warned = true; toastr.info('ElevenLabs API 키가 없어 음성이 꺼져 있어요.'); }
        return;
    }
    if (!voice) {
        if (!my.warned) { my.warned = true; toastr.info(`TTS voice for ${my.contact.name} is disabled.`); }
        return;
    }
    const p = ttsFetch(text, voice).catch(e => {
        if (!my.ttsErr) { my.ttsErr = true; toastr.error('TTS 오류: ' + e.message); }
        return null;
    });
    my.q.push({ p, g: my.gen });
    if (!my.player) my.player = playLoop(my);
}

// 스트리밍 텍스트에서 말할 수 있는 조각(문장)을 떼어냄. 첫 조각은 쉼표에서도 끊어 빨리 시작.
function takeChunks(my, final) {
    const T = /[.!?。！？…\n]/;
    const C = /[,，、]/;
    const b = my.buf;
    const out = [];
    let s = 0;
    for (let i = 0; i < b.length; i++) {
        const ch = b[i];
        let cut = false;
        if (T.test(ch)) {
            while (i + 1 < b.length && T.test(b[i + 1])) i++;
            cut = !(i + 1 < b.length && /\d/.test(b[i + 1]));
        } else if (my.firstChunk && C.test(ch) && i - s + 1 >= 10) {
            cut = true;
        }
        if (cut) {
            const piece = b.slice(s, i + 1).trim();
            if (piece) { out.push(piece); my.firstChunk = false; }
            s = i + 1;
        }
    }
    my.buf = b.slice(s);
    if (final && my.buf.trim()) { out.push(my.buf.trim()); my.buf = ''; }
    return out;
}

/* ---------------- 통화 ---------------- */

let call = null;
let rec = null;
let commitTimer = null;
let lastCommit = { t: '', at: 0 };

function connectingScreen(c) {
    overlay(`
        <div class="pc_screen pc_connecting">
            <img class="pc_av huge" src="${esc(c.photo || '')}" onerror="this.style.visibility='hidden'">
            <div class="pc_cname">${esc(c.name)}</div>
            <div class="pc_connect_txt">연결중<span class="pc_dots"></span></div>
            <button class="pc_round red" id="pc_cancel" title="취소"><i class="fa-solid fa-phone-slash"></i></button>
        </div>`);
    document.getElementById('pc_cancel').onclick = hangUp;
}

async function startCall(c) {
    const my = call = {
        contact: c, history: [], busy: false, micOn: false, micTried: false, rendered: false,
        audio: null, stopAudio: null, q: [], player: null, gen: 0, ac: null,
        buf: '', firstChunk: true, partial: '', pushed: true, warned: false, ttsErr: false,
        startedAt: null, timer: null,
    };
    connectingScreen(c);
    my.history.push({ role: 'user', content: '(The phone call connects. Answer the phone.)' });
    await turn(my, null);
    if (call === my && !my.rendered) {
        const msg = my.lastError || '응답이 비어 있어요. API 프로필/모델 설정을 확인해 주세요.';
        endCall();
        const el = overlay(`
            <div class="pc_screen pc_connecting">
                <div class="pc_cname">연결 실패</div>
                <div class="pc_err">${esc(msg)}</div>
                <button class="pc_pill solid" id="pc_errback">전화번호부로</button>
            </div>`);
        el.querySelector('#pc_errback').onclick = openBook;
    }
}

function fmtHistory(r) {
    return needSub() && r.tr ? `<say>${r.say}</say><tr>${r.tr}</tr>` : `<say>${r.say}</say>`;
}

function pushUser(my, t) {
    const l = my.history[my.history.length - 1];
    if (l && l.role === 'user') l.content += ' ' + t;
    else my.history.push({ role: 'user', content: t });
}

function ensureCall(my) {
    if (my.rendered) return;
    my.rendered = true;
    renderCall(my);
    if (S().bargeIn) { my.micTried = true; toggleMic(true); }
}

function renderCall(my) {
    const c = my.contact;
    const el = overlay(`
        <div class="pc_screen pc_callscreen">
            <div class="pc_callhead">
                <img class="pc_av" src="${esc(c.photo || '')}" onerror="this.style.visibility='hidden'">
                <div class="pc_headtxt"><div class="pc_cname">${esc(c.name)}</div><div id="pc_time" class="pc_time">00:00</div></div>
                <button id="pc_lang" class="pc_cc on" title="내 음성 인식 언어">${S().micLang.toUpperCase()}</button>
                <button id="pc_cc" class="pc_cc ${needSub() ? 'on' : ''}" title="자막">CC</button>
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
    el.querySelector('#pc_lang').onclick = e => {
        const order = ['ko', 'en', 'ja'];
        const s = S();
        s.micLang = order[(order.indexOf(s.micLang) + 1) % order.length];
        saveS();
        e.currentTarget.textContent = s.micLang.toUpperCase();
        if (rec) { pauseMic(); startRec(); }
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
    if (!log) return null;
    const b = document.createElement('div');
    b.className = 'pc_b ' + (who === 'user' ? 'pc_user' : 'pc_charb');
    b.innerHTML = `<div class="pc_orig"></div>`;
    b.querySelector('.pc_orig').textContent = text;
    log.appendChild(b);
    if (who === 'char' && tr) updateBubble(b, text, tr);
    log.scrollTop = log.scrollHeight;
    return b;
}

function updateBubble(b, text, tr) {
    if (!b) return;
    b.querySelector('.pc_orig').textContent = text;
    if (tr !== undefined && tr) {
        let t = b.querySelector('.pc_tr');
        if (!t) { t = document.createElement('div'); t.className = 'pc_tr'; b.appendChild(t); }
        t.textContent = tr;
    }
    const log = document.getElementById('pc_log');
    if (log) log.scrollTop = log.scrollHeight;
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

// 진행 중인 응답/음성을 즉시 중단 (말 끊기)
function interrupt(my) {
    if (!my) return;
    if (my.busy && !my.pushed && my.partial) {
        my.history.push({ role: 'assistant', content: `<say>${my.partial}</say>` });
        my.pushed = true;
    }
    my.gen++;
    try { my.ac?.abort(); } catch { /* noop */ }
    my.ac = null;
    my.q.length = 0;
    my.buf = '';
    my.stopAudio?.();
    my.busy = false;
    typing(false);
}

function userSay(text) {
    if (!call) return;
    interrupt(call);
    turn(call, text);
}

async function turn(my, text) {
    my.gen++;
    const g = my.gen;
    const ac = new AbortController();
    my.ac = ac;
    my.busy = true;
    my.pushed = false;
    my.partial = '';
    my.buf = '';
    my.firstChunk = true;
    my.ttsErr = false;
    const alive = () => call === my && my.gen === g;

    if (text) { addBubble('user', text); pushUser(my, text); }
    if (!S().bargeIn) pauseMic();
    if (my.rendered) typing(true);

    let bubble = null;
    let consumed = 0;
    try {
        const raw = await streamLLM(
            [{ role: 'system', content: buildSystem(my.contact) }, ...my.history],
            S().maxTokens, ac.signal,
            acc => {
                if (!alive()) return;
                const say = extractSay(acc).text;
                const shown = displayText(say);
                my.partial = shown;
                if (shown) {
                    ensureCall(my);
                    typing(false);
                    if (!bubble) bubble = addBubble('char', shown);
                    else updateBubble(bubble, shown);
                }
                const fresh = say.slice(consumed);
                consumed = say.length;
                if (fresh) {
                    my.buf += fresh;
                    for (const ch of takeChunks(my, false)) enqueueSpeech(my, ch);
                }
            },
        );
        if (!alive()) return;

        // 남은 텍스트 마무리
        const finalSay = extractSay(raw).text;
        my.buf += finalSay.slice(consumed);
        for (const ch of takeChunks(my, true)) enqueueSpeech(my, ch);

        const r = parseReply(raw);
        if (!r.say) throw new Error('응답이 비어 있어요.');
        ensureCall(my);
        typing(false);
        if (bubble) updateBubble(bubble, r.say, r.tr);
        else bubble = addBubble('char', r.say, r.tr);
        my.history.push({ role: 'assistant', content: fmtHistory(r) });
        my.pushed = true;

        if (needSub() && !r.tr) {
            translateLine(r.say).then(t => { if (t) updateBubble(bubble, r.say, t); });
        }
        while (my.player && alive()) await my.player;
    } catch (e) {
        if (!alive()) return;
        if (!ac.signal.aborted) {
            console.error('[phone] 응답 실패', e);
            my.lastError = e?.message || String(e);
            toastr.error('응답 실패: ' + my.lastError);
        }
    }
    if (!alive()) return;
    typing(false);
    my.busy = false;
    my.ac = null;
    if (!my.micTried && my.rendered) { my.micTried = true; toggleMic(true); }
    else if (my.micOn && !rec) startRec();
}

function endCall() {
    const my = call;
    if (!my) return;
    clearInterval(my.timer);
    clearTimeout(commitTimer);
    my.gen++;
    try { my.ac?.abort(); } catch { /* noop */ }
    my.q.length = 0;
    my.stopAudio?.();
    pauseMic();
    call = null;
}

function hangUp() {
    if (!call) return closeOverlay();
    endCall();
    openBook();
}

/* ---------------- 마이크 (실시간 인식 + 빠른 확정 + 말 끊기) ---------------- */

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
        if (!call.busy || S().bargeIn) startRec();
    } else {
        call.micOn = false;
        setMicUi(false);
        clearTimeout(commitTimer);
        pauseMic();
    }
}

function commitSpeech(txt) {
    clearTimeout(commitTimer);
    const now = Date.now();
    if (txt === lastCommit.t && now - lastCommit.at < 1500) return;
    lastCommit = { t: txt, at: now };
    if (rec) { try { rec.abort(); } catch { /* noop */ } } // onend에서 새 세션으로 재시작
    userSay(txt);
}

function startRec() {
    if (rec || !call) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    const r = new SR();
    r.lang = LANGS[S().micLang].sr;
    r.continuous = true;
    r.interimResults = true;
    r.onresult = e => {
        if (!call) return;
        let txt = '';
        for (let i = 0; i < e.results.length; i++) txt += e.results[i][0].transcript;
        txt = txt.trim();
        if (!txt) return;
        // 상대가 말하는 중에 내가 말하기 시작하면 즉시 끊기
        if (call.busy && S().bargeIn && txt.length >= 2) interrupt(call);
        clearTimeout(commitTimer);
        const last = e.results[e.results.length - 1];
        if (last.isFinal) commitSpeech(txt);
        else commitTimer = setTimeout(() => commitSpeech(txt), S().commitMs);
    };
    r.onerror = e => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
            toastr.error('마이크 권한이 필요합니다. (HTTPS 또는 localhost에서만 동작)');
            if (call) call.micOn = false;
            setMicUi(false);
        }
    };
    r.onend = () => {
        if (rec === r) rec = null;
        if (call && call.micOn && (!call.busy || S().bargeIn)) setTimeout(startRec, 150);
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
                <b>📞 전화 (Phone Call) v1.4</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label>API 프로필 (통화용으로 빠른 모델 추천)</label>
                <select id="pc_s_profile" class="text_pole">${profileOptions()}</select>
                <label>캐릭터가 말하는 언어</label>
                <select id="pc_s_call" class="text_pole">${langOptions(false)}</select>
                <label>내 음성 인식 언어 (통화 중 KO/EN/JA 버튼으로도 변경)</label>
                <select id="pc_s_mic" class="text_pole">${langOptions(false)}</select>
                <label>자막(번역) 언어</label>
                <select id="pc_s_sub" class="text_pole">${langOptions(true)}</select>
                <label class="checkbox_label"><input type="checkbox" id="pc_s_barge"><span>말 끊기 (상대가 말하는 중에 말하면 바로 멈춤, 이어폰 권장)</span></label>
                <label>말 끝 판단 대기 (ms, 작을수록 빠르지만 말이 끊길 수 있음)</label>
                <input id="pc_s_commit" class="text_pole" type="number" min="200" max="2000" step="50">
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
                <div class="pc_open_wrap"><div class="menu_button pc_open_btn" id="pc_s_open">📞 전화번호부 열기</div></div>
            </div>
        </div>
    </div>`;
    $('#extensions_settings').append(html);

    const bind = (id, key, num) => {
        const el = document.getElementById(id);
        el.value = s[key];
        const upd = () => { s[key] = num ? Number(el.value) : el.value; saveS(); };
        el.addEventListener('change', upd);
        if (el.tagName === 'INPUT') el.addEventListener('input', upd);
    };
    bind('pc_s_profile', 'profileId');
    bind('pc_s_call', 'callLang');
    bind('pc_s_mic', 'micLang');
    bind('pc_s_sub', 'subLang');
    bind('pc_s_key', 'elevenKey');
    bind('pc_s_model', 'elevenModel');
    bind('pc_s_voice', 'defaultVoice');
    bind('pc_s_tokens', 'maxTokens', true);
    bind('pc_s_commit', 'commitMs', true);

    const barge = document.getElementById('pc_s_barge');
    barge.checked = !!s.bargeIn;
    barge.addEventListener('change', () => { s.bargeIn = barge.checked; saveS(); });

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
    $('#pc_menu_btn').on('click', () => { openBook(); });
}

jQuery(() => {
    window.addEventListener('pointerup', rowAction, true);
    window.addEventListener('click', rowAction, true);
    mountSettings();
    mountButtons();
    const ctx = getContext();
    ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
        endCall();
        closeOverlay();
    });
});
