/* SillyTavern Phone Call v0.2 */
const MODULE = 'phone_call';
const ctx = () => SillyTavern.getContext();

const LANGS = {
    ko: { name: 'Korean', tts: 'ko-KR', label: '한국어' },
    en: { name: 'English', tts: 'en-US', label: 'English' },
    ja: { name: 'Japanese', tts: 'ja-JP', label: '日本語' },
};

const DEFAULTS = {
    api: { mode: 'profile', profileId: '', url: 'https://openrouter.ai/api/v1', key: '', model: '' },
    lang: 'en',      // language the other person speaks
    subs: true,      // show Korean subtitles
    contacts: [],    // edited characters and NPCs: {id, type:'char'|'npc', avatar, owner (chat key, NPC only), name, label, photo}
    removed: [],     // character avatars removed from the phone book
    logs: [],        // {id, contactId, contactName, start, minutes, summary, summaryKo}
};

/* ---------- helpers ---------- */
function fill(obj, def) {
    for (const k of Object.keys(def)) {
        if (!(k in obj)) obj[k] = structuredClone(def[k]);
        else if (def[k] && typeof def[k] === 'object' && !Array.isArray(def[k])) fill(obj[k], def[k]);
    }
}
function S() {
    const es = ctx().extensionSettings;
    if (!es[MODULE]) es[MODULE] = {};
    const s = es[MODULE];
    fill(s, DEFAULTS);
    if (!LANGS[s.lang]) s.lang = 'en';
    if (s.api.mode !== 'custom') s.api.mode = 'profile';
    return s;
}
const save = () => ctx().saveSettingsDebounced();
const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
const setPath = (o, p, v) => { const ks = p.split('.'); const l = ks.pop(); ks.reduce((a, k) => a[k], o)[l] = v; };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (t, n) => {
    t = String(t || '').replace(/```[\s\S]*?```/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
};
const fixMacros = (text, name) => String(text || '').replace(/\{\{char\}\}/gi, name).replace(/\{\{user\}\}/gi, ctx().name1);

// <takeSentences>
function takeSentences(seg) {
    const re = /(?:[。！？]+["」』)]*|[.!?…]+["'”’)\]]*(?:\s+|$))/g;
    const out = []; let start = 0, m;
    while ((m = re.exec(seg))) {
        const end = m.index + m[0].length;
        const s = seg.slice(start, end).trim();
        if (s) out.push(s);
        start = end;
    }
    return { out, used: start };
}
// </takeSentences>

/* ---------- contacts ---------- */
const findChar = (avatar) => (ctx().characters || []).find((x) => x.avatar === avatar);
const thumb = (avatar) => `/thumbnail?type=avatar&file=${encodeURIComponent(avatar)}`;
const photoOf = (ct) => ct.photo || (ct.avatar ? thumb(ct.avatar) : '');

function currentAvatars() {
    const c = ctx(), set = new Set();
    if (c.groupId) c.groups.find((g) => g.id == c.groupId)?.members.forEach((a) => set.add(a));
    else if (c.characterId !== undefined && c.characters[c.characterId]) set.add(c.characters[c.characterId].avatar);
    return set;
}

// Key of the open chat: a character's avatar, or the group id.
function chatKey() {
    const c = ctx();
    if (c.groupId) return 'group:' + c.groupId;
    return c.characterId !== undefined ? c.characters[c.characterId]?.avatar || '' : '';
}

// Phone book = characters of the open chat + NPCs added in this chat.
function getContacts() {
    const s = S(), key = chatKey(), out = [];
    currentAvatars().forEach((avatar) => {
        const ch = findChar(avatar);
        if (!ch || s.removed.includes(avatar)) return;
        out.push(s.contacts.find((x) => x.type === 'char' && x.avatar === avatar)
            || { id: 'char:' + avatar, type: 'char', avatar, name: ch.name, label: ch.name, photo: '' });
    });
    s.contacts.filter((x) => x.type === 'npc' && (!x.owner || x.owner === key)).forEach((x) => out.push(x));
    return out;
}

const charInfo = (ch) => [ch.description, ch.personality && `Personality: ${ch.personality}`, ch.scenario && `Scenario: ${ch.scenario}`]
    .filter(Boolean).map((t) => fixMacros(t, ch.name)).join('\n');

/* ---------- RP prompt (same as RP) ---------- */
let rpPrefix = null, rpIsFallback = false;

// Dry run: captures the exact prompt SillyTavern would send for the next RP reply
// (card, persona, lorebook, chat history, preset).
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

// Only used when the capture fails (e.g. group chats).
function buildFallback(ct) {
    const c = ctx();
    const ch = ct.type === 'char' ? findChar(ct.avatar) : null;
    const persona = clip(c.powerUserSettings?.persona_description, 500);
    const history = c.chat.filter((m) => m.mes && (!m.is_system || m.extra?.type === 'narrator'))
        .slice(-12).map((m) => `${m.name}: ${clip(m.mes, 400)}`).join('\n');
    return [{
        role: 'system',
        content: ['Roleplay background.', ch && `[${ct.name}]\n${clip(charInfo(ch), 1500)}`,
            persona && `[${c.name1}]\n${persona}`, history && `[Recent story]\n${history}`].filter(Boolean).join('\n\n'),
    }];
}

function callRules(ct) {
    const s = S(), user = ctx().name1, L = LANGS[s.lang];
    const past = s.logs.filter((l) => l.contactId === ct.id).slice(-3).map((l) => `- ${clip(l.summary, 300)}`).join('\n');
    const ch = ct.type === 'char' ? findChar(ct.avatar) : null;
    const needInfo = ch && !rpIsFallback && !currentAvatars().has(ct.avatar);
    const who = ct.type === 'npc'
        ? `You play ${ct.name}, a character from this story (use the story context for who they are; improvise consistently if it says nothing).`
        : needInfo
            ? `You play ${ct.name}. Ignore any earlier instruction to play someone else.\n[${ct.name}]\n${clip(charInfo(ch), 1500)}`
            : `You play ${ct.name}.`;
    const lang = s.lang === 'ko'
        ? 'Speak Korean.'
        : `Speak only ${L.name}. ${user} talks in Korean, but treat everything ${user} says as if it were spoken in ${L.name} and understand it naturally; never mention languages or translation. Output format: <your spoken words in ${L.name}> ||| <natural Korean translation>. Nothing else.`;
    return [
        `[PHONE CALL] ${user} is now on a live phone call with ${ct.name}. ${who}`,
        past && `Earlier calls:\n${past}`,
        `Rules: spoken words only, 1-2 short casual sentences. No actions, narration, emojis or quotes. Never speak for ${user}. ${lang}`,
    ].filter(Boolean).join('\n');
}

// Append-only: the prefix never changes during a call, so provider prompt caches keep hitting.
function buildMessages(transcript) {
    const a = S().api;
    const mark = a.mode === 'custom' && /openrouter\.ai/.test(a.url);
    const rules = callRules(contact);
    const msgs = [...structuredClone(rpPrefix),
        { role: 'system', content: mark ? [{ type: 'text', text: rules, cache_control: { type: 'ephemeral' } }] : rules }];
    transcript.forEach((t) => {
        if (t.role === 'user') msgs.push({ role: 'user', content: t.text });
        else if (t.raw) msgs.push({ role: 'assistant', content: t.raw });
    });
    if (!transcript.length) msgs.push({ role: 'user', content: '(Call connected. Answer and greet.)' });
    return msgs;
}

/* ---------- API (streaming) ---------- */
async function streamAI(messages, onText, maxTokens = 220) {
    const c = ctx(), a = S().api;
    if (a.mode === 'profile') {
        if (!a.profileId) throw new Error('확장 설정에서 연결 프로필을 선택하세요.');
        const res = await c.ConnectionManagerRequestService.sendRequest(a.profileId, messages, maxTokens,
            { stream: true, signal: null, extractData: true, includePreset: true, includeInstruct: true, instructSettings: {} });
        if (typeof res === 'function') {
            let full = '';
            for await (const ch of res()) { full = ch?.text ?? full; onText(full); }
            return full;
        }
        const t = res?.content ?? '';
        onText(t);
        return t;
    }
    const tokKey = /api\.openai\.com/.test(a.url) ? 'max_completion_tokens' : 'max_tokens';
    const res = await fetch(a.url.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(a.key ? { Authorization: 'Bearer ' + a.key } : {}) },
        body: JSON.stringify({ model: a.model, messages, stream: true, [tokKey]: maxTokens }),
    });
    if (!res.ok) throw new Error(`API 오류 ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '', full = '';
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const ln of lines) {
            const t = ln.trim();
            if (!t.startsWith('data:')) continue;
            const d = t.slice(5).trim();
            if (d === '[DONE]') continue;
            try {
                const delta = JSON.parse(d).choices?.[0]?.delta?.content;
                if (delta) { full += delta; onText(full); }
            } catch { /* partial line */ }
        }
    }
    return full;
}
const callAI = async (messages, maxTokens) => (await streamAI(messages, () => {}, maxTokens)).replace(/<think>[\s\S]*?<\/think>/g, '').trim();

/* ---------- TTS (uses SillyTavern's own TTS settings) ---------- */
const playing = new Set();
let playCount = 0;
document.addEventListener('play', (e) => { if (e.target instanceof HTMLMediaElement) { playing.add(e.target); playCount++; } }, true);
['ended', 'pause', 'error', 'emptied'].forEach((ev) => document.addEventListener(ev, (e) => { if (e.target instanceof HTMLMediaElement) playing.delete(e.target); }, true));
const ttsBusy = () => playing.size > 0 || !!window.speechSynthesis?.speaking;

function stopSpeech() {
    try { speechSynthesis.cancel(); } catch { /* ignore */ }
    playing.forEach((a) => { try { a.pause(); } catch { /* ignore */ } });
}

async function speakSentence(text, token) {
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const st = ctx().extensionSettings.tts;
    const stOn = !!(st && (st.enabled ?? st.ttsEnabled)) || $('#tts_enabled').prop('checked');
    if (stOn) {
        const ch = contact.type === 'char' ? findChar(contact.avatar) : null;
        const safe = text.replace(/\|/g, ',').replace(/\{\{/g, '{ {').replace(/"/g, "'");
        const cmd = ch ? `/speak voice="${ch.name.replace(/"/g, '')}" ${safe}` : `/speak ${safe}`;
        const mark = playCount, t0 = Date.now();
        await ctx().executeSlashCommandsWithOptions(cmd);
        while (token === callToken && playCount === mark && !ttsBusy() && Date.now() - t0 < 4000) await sleep(80);
        while (token === callToken && ttsBusy() && Date.now() - t0 < 90000) await sleep(120);
        return;
    }
    await new Promise((res) => {
        const u = new SpeechSynthesisUtterance(text);
        u.lang = LANGS[S().lang].tts;
        u.onend = u.onerror = () => res();
        speechSynthesis.speak(u);
    });
}

/* ---------- STT (browser, always Korean) ---------- */
let rec = null, wantListen = false;

function startRec() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toastr.error('이 브라우저는 음성 인식을 지원하지 않습니다. Chrome/Edge를 쓰거나 텍스트로 입력하세요.'); return; }
    rec = new SR();
    rec.lang = 'ko-KR';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
        for (let i = e.resultIndex; i < e.results.length; i++) {
            const r = e.results[i], txt = r[0].transcript.trim();
            if (!r.isFinal) $('#pc_interim').text(txt);
            else { $('#pc_interim').text(''); if (txt) onUser(txt); }
        }
    };
    rec.onend = () => { if (wantListen && inCall) { try { rec.start(); } catch { /* running */ } } };
    rec.onerror = (e) => { if (e.error === 'not-allowed') { wantListen = false; toastr.error('마이크 권한이 필요합니다. (HTTPS 또는 localhost에서만 동작)'); } };
    try { rec.start(); } catch { /* ignore */ }
}

function setListen(on) {
    wantListen = on;
    if (on) { if (!rec) startRec(); else { try { rec.start(); } catch { /* running */ } } }
    else if (rec) { try { rec.abort(); } catch { /* ignore */ } }
}

/* ---------- call state ---------- */
let inCall = false, busy = false, muted = false, connected = false;
let contact = null, transcript = [], queued = [], startedAt = 0, timer = null, callToken = 0;

const setStatus = (t) => $('#pc_status').text(t);
const scrollLog = () => { const b = $('#pc_log'); if (b.length) b.scrollTop(b[0].scrollHeight); };

function makeBubble(t) {
    const b = $('<div class="pc_line"></div>').addClass(t.role === 'user' ? 'pc_user' : 'pc_assistant').data('t', t);
    b.append($('<div class="pc_txt"></div>').text(t.text));
    if (t.role === 'assistant') b.append($('<div class="pc_sub"></div>').text(t.sub || ''));
    b.on('click', () => b.toggleClass('reveal'));
    return b;
}
function renderTranscript() {
    const box = $('#pc_log').empty();
    transcript.forEach((t) => box.append(makeBubble(t)));
    scrollLog();
}
function updateLast() {
    const t = transcript[transcript.length - 1];
    if (!t) return;
    const box = $('#pc_log');
    let b = box.children().last();
    if (!b.length || b.data('t') !== t) { b = makeBubble(t); box.append(b); }
    b.find('.pc_txt').text(t.text);
    b.find('.pc_sub').text(t.sub || '');
    scrollLog();
}

function show(sel) { $('.pc_view').hide(); $(sel).css('display', 'flex'); }

function showCall() {
    if (connected) return;
    connected = true;
    startedAt = Date.now();
    show('#pc_call');
    $('#pc_log').toggleClass('nosub', !S().subs);
    $('#pc_subtoggle').toggleClass('off', !S().subs);
    timer = setInterval(() => {
        const sec = Math.floor((Date.now() - startedAt) / 1000);
        $('#pc_time').text(String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0'));
    }, 1000);
}

async function startCall(ct) {
    const token = ++callToken;
    contact = ct; transcript = []; queued = []; inCall = true; muted = false; busy = false; connected = false;
    startedAt = Date.now();
    const img = photoOf(ct);
    const setAv = (sel) => $(sel).css('background-image', img ? `url("${img}")` : 'none').text(img ? '' : (ct.label || ct.name).slice(0, 1));
    setAv('#pc_cav'); setAv('#pc_av');
    $('#pc_cname').text(ct.label || ct.name); $('#pc_name').text(ct.label || ct.name);
    $('#pc_mute').removeClass('active fa-microphone-slash').addClass('fa-microphone');
    $('#pc_time').text('00:00'); $('#pc_log').empty(); $('#pc_interim').text('');
    show('#pc_connect');

    $('#pc_cstatus').text('RP 컨텍스트 불러오는 중...');
    rpPrefix = await Promise.race([captureRpPrompt(), sleep(10000).then(() => null)]);
    rpIsFallback = !rpPrefix;
    if (!rpPrefix) {
        rpPrefix = buildFallback(ct);
        toastr.warning('RP 프롬프트를 그대로 가져오지 못해 간단한 요약 컨텍스트로 진행합니다. (그룹 채팅 등)');
    }
    if (!inCall || token !== callToken) return;
    $('#pc_cstatus').text('상대가 받는 중... (AI 응답 대기)');
    await aiTurn();
}

function onUser(text) {
    if (!inCall || !connected) return;
    if (busy) { queued.push(text); return; }
    transcript.push({ role: 'user', text, raw: text });
    renderTranscript();
    aiTurn();
}

async function aiTurn() {
    const token = callToken;
    busy = true;
    setListen(false);
    setStatus('...');
    const entry = { role: 'assistant', raw: '', text: '', sub: '' };
    let cursor = 0, flushed = false, started = false, chain = Promise.resolve();
    const enqueue = (s) => {
        chain = chain.then(() => (token === callToken ? speakSentence(s, token) : null)).catch((e) => console.error('[phone_call] tts', e));
    };
    const onText = (full) => {
        if (token !== callToken) return;
        full = full.replace(/<think>[\s\S]*?(<\/think>|$)/g, '');
        entry.raw = full.trim();
        const parts = full.split('|||');
        const sp = parts[0];
        entry.text = sp.trim();
        entry.sub = parts.slice(1).join(' ').trim();
        if (!started && entry.text) { started = true; transcript.push(entry); showCall(); setStatus('통화 중'); }
        if (started) updateLast();
        if (flushed) return;
        const { out, used } = takeSentences(sp.slice(cursor));
        out.forEach(enqueue);
        cursor += used;
        if (parts.length > 1) {
            const rem = sp.slice(cursor).trim();
            if (rem) enqueue(rem);
            cursor = sp.length; flushed = true;
        }
    };
    try {
        const raw = await streamAI(buildMessages(transcript.filter((t) => t !== entry)), onText);
        if (token !== callToken) return;
        onText(raw);
        if (!started) throw new Error('AI가 빈 응답을 보냈습니다. 모델/프로필 설정을 확인하세요. (추론 모델은 토큰이 부족하면 빈 응답이 올 수 있어요)');
        if (!flushed) { const rem = entry.text.slice(cursor).trim(); if (rem) enqueue(rem); }
        if (S().lang !== 'ko' && entry.text && !entry.sub) translateSub(entry);
        await chain;
    } catch (e) {
        console.error('[phone_call]', e);
        toastr.error(String(e.message || e));
        if (!started) { busy = false; if (token === callToken) { inCall = false; hangupSilently(); } return; }
    }
    if (token !== callToken) return;
    busy = false;
    if (queued.length) {
        queued.splice(0).forEach((q) => transcript.push({ role: 'user', text: q, raw: q }));
        renderTranscript();
        return aiTurn();
    }
    if (!muted) setListen(true);
    setStatus(muted ? '마이크 꺼짐 (텍스트 입력 가능)' : '듣는 중');
}

async function translateSub(entry) {
    try {
        entry.sub = await callAI([
            { role: 'system', content: 'Translate to natural Korean. Output only the translation.' },
            { role: 'user', content: entry.text },
        ], 150);
        const last = transcript[transcript.length - 1];
        if (last === entry) updateLast();
    } catch { /* subtitle is optional */ }
}

async function summarize() {
    const user = ctx().name1;
    const body = transcript.map((t) => `${t.role === 'user' ? user : contact.name}: ${t.text}`).join('\n');
    const raw = await callAI([
        { role: 'system', content: `Summarize this phone call between ${user} and ${contact.name} in 2-3 short sentences, third person, English (topics, plans made, emotions, new facts). Then write " ||| " followed by the same summary in Korean. Output only that.` },
        { role: 'user', content: body },
    ], 300);
    const [en, ko] = raw.split('|||').map((x) => x.trim());
    return { summary: en || '(no summary)', summaryKo: ko || '' };
}

function resetCallState() {
    inCall = false; wantListen = false; callToken++;
    clearInterval(timer);
    if (rec) { try { rec.abort(); } catch { /* ignore */ } rec = null; }
    stopSpeech();
}
function hangupSilently() { resetCallState(); closePhone(); }

async function hangup() {
    if (!inCall) { closePhone(); return; }
    const hadUser = connected && transcript.some((t) => t.role === 'user');
    const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
    const ct = contact, tr = transcript.slice();
    resetCallState();
    if (hadUser) {
        $('#pc_status').text('통화 요약 중...');
        let r;
        try { r = await summarize(); } catch (e) { r = { summary: '(summary failed) ' + e.message, summaryKo: '' }; }
        S().logs.push({ id: uid(), contactId: ct.id, contactName: ct.label || ct.name, start: startedAt, minutes, summary: r.summary, summaryKo: r.summaryKo });
        save();
        const line = `📞 Phone call with ${ct.name} (${minutes} min): ${r.summary}`
            .replace(/\|/g, '/').replace(/\{\{/g, '{ {').replace(/\s*\n\s*/g, ' ');
        try { await ctx().executeSlashCommandsWithOptions('/sys ' + line); }
        catch (e) { console.error('[phone_call] chat write failed', e); }
        toastr.success('통화 요약이 저장되었습니다.');
        renderSettings();
    }
    void tr;
    closePhone();
}

/* ---------- phone UI ---------- */
function fitViewport() {
    const vv = window.visualViewport, o = $('#pc_overlay');
    if (!o.length) return;
    if (vv) o.css({ top: vv.offsetTop + 'px', left: vv.offsetLeft + 'px', width: vv.width + 'px', height: vv.height + 'px' });
}

function readPhoto(file) {
    return new Promise((res, rej) => {
        const img = new Image(), r = new FileReader();
        r.onload = () => {
            img.onload = () => {
                const size = 160, cv = document.createElement('canvas');
                cv.width = cv.height = size;
                const m = Math.min(img.width, img.height);
                cv.getContext('2d').drawImage(img, (img.width - m) / 2, (img.height - m) / 2, m, m, 0, 0, size, size);
                res(cv.toDataURL('image/jpeg', 0.8));
            };
            img.onerror = rej; img.src = r.result;
        };
        r.onerror = rej; r.readAsDataURL(file);
    });
}

let editing = null;

function openEdit(ct, isNew) {
    editing = { ct, isNew, photo: ct.photo || '' };
    const img = editing.photo || (ct.avatar ? thumb(ct.avatar) : '');
    $('#pc_ephoto').css('background-image', img ? `url("${img}")` : 'none').text(img ? '' : '+');
    $('#pc_ename').val(ct.name); $('#pc_elabel').val(ct.label);
    $('#pc_edel').toggle(!isNew);
    show('#pc_edit');
}

function renderBook() {
    const list = $('#pc_list').empty();
    const items = getContacts();
    if (!items.length) list.append('<div class="pc_empty">이 채팅에는 연락처가 없습니다. 아래 버튼으로 NPC를 추가하세요.</div>');
    items.forEach((ct) => {
        const img = photoOf(ct);
        const row = $(`<div class="pc_contact"><div class="pc_thumb"></div><div class="pc_cinfo"><div class="pc_cname">${esc(ct.label || ct.name)}</div><div class="pc_csub">${ct.type === 'npc' ? 'NPC' : ''}</div></div><button class="pc_icon fa-solid fa-pen" title="편집"></button><span class="fa-solid fa-phone pc_callicon"></span></div>`);
        row.find('.pc_thumb').css('background-image', img ? `url("${img}")` : 'none').text(img ? '' : (ct.label || ct.name).slice(0, 1));
        row.on('click', () => startCall(ct));
        row.find('.fa-pen').on('click', (e) => { e.stopPropagation(); openEdit(ct, false); });
        list.append(row);
    });
}

function buildOverlay() {
    if ($('#pc_overlay').length) return;
    $('body').append(`
    <div id="pc_overlay"><div id="pc_phone">
      <div id="pc_book" class="pc_view">
        <div class="pc_head"><span class="pc_title">전화번호부</span>
          <select id="pc_lang" title="상대가 말하는 언어">${Object.entries(LANGS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('')}</select>
          <button id="pc_close" class="pc_icon fa-solid fa-xmark" title="닫기"></button></div>
        <div id="pc_list"></div>
        <button id="pc_add" class="pc_primary">+ NPC 추가</button>
      </div>
      <div id="pc_edit" class="pc_view">
        <div class="pc_head"><button id="pc_eback" class="pc_icon fa-solid fa-chevron-left"></button><span class="pc_title">연락처 편집</span><span class="pc_icon"></span></div>
        <div id="pc_ephoto" title="사진 변경"></div>
        <small class="pc_hint">사진을 눌러 변경</small>
        <input id="pc_efile" type="file" accept="image/*" hidden>
        <label>이름 (캐릭터 구분용)<input id="pc_ename" type="text"></label>
        <label>저장명 (전화번호부에 표시)<input id="pc_elabel" type="text"></label>
        <div class="pc_row"><button id="pc_esave" class="pc_primary">저장</button><button id="pc_edel" class="pc_danger">삭제</button></div>
      </div>
      <div id="pc_connect" class="pc_view">
        <div id="pc_cav" class="pc_avatar big"></div>
        <div id="pc_cname"></div>
        <div id="pc_cstatus" class="pc_dim pc_pulse">연결 중...</div>
        <button id="pc_chang" class="pc_round pc_red fa-solid fa-phone-slash" title="끊기"></button>
      </div>
      <div id="pc_call" class="pc_view">
        <div id="pc_chead">
          <div id="pc_av" class="pc_avatar"></div>
          <div id="pc_hinfo"><div id="pc_name"></div><div id="pc_meta"><span id="pc_status"></span><span id="pc_time">00:00</span></div></div>
          <button id="pc_subtoggle" class="pc_icon fa-solid fa-closed-captioning" title="자막 켜기/끄기"></button>
        </div>
        <div id="pc_log"></div>
        <div id="pc_interim"></div>
        <div id="pc_inputrow"><input id="pc_text" type="text" placeholder="텍스트로 말하기"><button id="pc_send" class="pc_icon fa-solid fa-paper-plane"></button></div>
        <div id="pc_btns">
          <button id="pc_mute" class="pc_round fa-solid fa-microphone" title="마이크"></button>
          <button id="pc_hang" class="pc_round pc_red fa-solid fa-phone-slash" title="끊기"></button>
        </div>
      </div>
    </div></div>`);

    if (window.visualViewport) { visualViewport.addEventListener('resize', fitViewport); visualViewport.addEventListener('scroll', fitViewport); }
    window.addEventListener('resize', fitViewport);

    $('#pc_close').on('click', closePhone);
    $('#pc_hang, #pc_chang').on('click', hangup);
    $('#pc_lang').on('change', function () { S().lang = this.value; save(); });
    $('#pc_add').on('click', () => openEdit({ id: 'npc:' + uid(), type: 'npc', owner: chatKey(), name: '', label: '', photo: '' }, true));
    $('#pc_eback').on('click', () => { renderBook(); show('#pc_book'); });
    $('#pc_ephoto').on('click', () => $('#pc_efile').trigger('click'));
    $('#pc_efile').on('change', async function () {
        const f = this.files?.[0];
        if (!f) return;
        try { editing.photo = await readPhoto(f); $('#pc_ephoto').css('background-image', `url("${editing.photo}")`).text(''); }
        catch { toastr.error('사진을 불러오지 못했습니다.'); }
        this.value = '';
    });
    $('#pc_esave').on('click', () => {
        const name = $('#pc_ename').val().trim();
        if (!name) { toastr.warning('이름을 입력하세요.'); return; }
        const ct = editing.ct;
        ct.name = name; ct.label = $('#pc_elabel').val().trim() || name; ct.photo = editing.photo;
        const list = S().contacts;
        if (!list.includes(ct)) list.push(ct);
        save(); renderBook(); show('#pc_book');
    });
    $('#pc_edel').on('click', () => {
        const ct = editing.ct, s = S();
        s.contacts = s.contacts.filter((x) => x.id !== ct.id);
        if (ct.type === 'char' && ct.avatar && !s.removed.includes(ct.avatar)) s.removed.push(ct.avatar);
        save(); renderBook(); show('#pc_book');
    });

    $('#pc_mute').on('click', function () {
        muted = !muted;
        $(this).toggleClass('active', muted).toggleClass('fa-microphone', !muted).toggleClass('fa-microphone-slash', muted);
        if (muted) { setListen(false); setStatus('마이크 꺼짐 (텍스트 입력 가능)'); }
        else if (!busy) { setListen(true); setStatus('듣는 중'); }
    });
    $('#pc_subtoggle').on('click', function () {
        const s = S(); s.subs = !s.subs; save();
        $('#pc_log').toggleClass('nosub', !s.subs); $(this).toggleClass('off', !s.subs);
    });
    const sendText = () => { const v = $('#pc_text').val().trim(); if (v) { $('#pc_text').val(''); onUser(v); } };
    $('#pc_send').on('click', sendText);
    $('#pc_text').on('keydown', (e) => { if (e.key === 'Enter') sendText(); });
}

function openPhone() {
    buildOverlay();
    $('#pc_lang').val(S().lang);
    renderBook();
    if (!inCall) show('#pc_book');
    $('#pc_overlay').css('display', 'flex');
    fitViewport();
}

function closePhone() {
    if (inCall) { hangup(); return; }
    $('#pc_overlay').hide();
}

/* ---------- settings ---------- */
function renderSettings() {
    const root = $('#pc_settings');
    if (!root.length) return;
    const s = S(), c = ctx();
    const profiles = c.extensionSettings.connectionManager?.profiles || [];
    root.html(`
    <h4>통화용 API</h4>
    <label>방식
      <select class="text_pole" data-path="api.mode" data-rerender="1">
        <option value="profile">연결 프로필 (추천)</option>
        <option value="custom">직접 입력 (OpenAI 호환)</option>
      </select></label>
    ${s.api.mode === 'profile' ? `
      <label>프로필
        <select class="text_pole" data-path="api.profileId"><option value="">(선택)</option>${profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
      <small>Extensions → Connection Manager에서 저장해 둔 프로필을 고릅니다.</small>` : `
      <label>Base URL <input class="text_pole" type="text" data-path="api.url"></label>
      <label>API Key <input class="text_pole" type="password" data-path="api.key"></label>
      <label>모델 <input class="text_pole" type="text" data-path="api.model"></label>`}
    <button id="pc_restore" class="menu_button">삭제한 연락처 복구</button>

    <h4>통화 기록</h4>
    ${s.logs.length ? s.logs.slice().reverse().map((l) => `<div class="pc_card"><div class="pc_cardhead"><b>${esc(l.contactName)}</b><small>${esc(new Date(l.start).toLocaleString())} · ${l.minutes}분</small></div><div class="pc_logsum">${esc(l.summaryKo || l.summary)}</div><button class="menu_button pc_dellog" data-id="${l.id}">삭제</button></div>`).join('') : '<small>아직 통화 기록이 없습니다.</small>'}
    `);

    root.find('[data-path]').each(function () {
        const el = $(this);
        el.val(getPath(s, el.attr('data-path')) ?? '');
    });
    root.find('[data-path]').on('change', function () {
        const el = $(this);
        setPath(s, el.attr('data-path'), el.val());
        save();
        if (el.attr('data-rerender')) renderSettings();
    });
    $('#pc_restore').on('click', () => { s.removed = []; save(); toastr.success('복구했습니다.'); });
    root.find('.pc_dellog').on('click', function () { const id = $(this).attr('data-id'); s.logs = s.logs.filter((l) => l.id !== id); save(); renderSettings(); });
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
    ctx().eventSource.on(ctx().eventTypes.CHAT_CHANGED, () => { if (!inCall) $('#pc_overlay').hide(); });
});
