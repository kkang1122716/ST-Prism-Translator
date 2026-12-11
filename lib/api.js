// Sends one chat-style request to the model the user picked for translation.
// Routes: 'main' = SillyTavern's current connection, 'profile' = a saved Connection
// Manager profile, 'proxy' = an endpoint typed in by the user, relayed by the ST server.
// None of them occupy the main chat generation.

const st = () => SillyTavern.getContext();

export function cancelledError() {
    return Object.assign(new Error('취소했어요.'), { name: 'AbortError' });
}

// generateRaw takes no AbortSignal and changes ST's response length while it runs, so its
// requests must never overlap. Cancelling only stops waiting; the next request still waits
// until the cancelled one has really finished.
let mainTail = Promise.resolve();
function viaMain(messages, tokens) {
    const run = mainTail.then(() => st().generateRaw({ prompt: messages, responseLength: tokens, trimNames: false }));
    mainTail = run.catch(() => {});
    return run;
}

// generateRaw also stops when the user presses SillyTavern's Stop button: that is a cancel, not a failure.
const STOPPED = /Cancelled by (stop event|extension)/i;

function untilAborted(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(cancelledError());
    return new Promise((ok, fail) => {
        const stop = () => fail(cancelledError());
        signal.addEventListener('abort', stop, { once: true });
        promise.then(ok, fail).finally(() => signal.removeEventListener('abort', stop));
    });
}

export function listProfiles() {
    try {
        const svc = st().ConnectionManagerRequestService;
        return svc ? svc.getSupportedProfiles().map(p => ({ id: p.id, name: p.name, model: p.model || '' })) : [];
    } catch {
        return [];
    }
}

// Path endings people often paste by mistake; the ST server appends them itself.
const TRAILING = {
    openai: /\/chat\/completions$/,
    claude: /\/messages$/,
    makersuite: /\/v1(beta)?(\/models\/.*)?$/,
};

function endpointBase(raw, kind) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { throw new Error('주소 형식이 맞지 않아요. https:// 로 시작하는 주소를 넣어 주세요.'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('http(s) 주소만 쓸 수 있어요.');
    const path = u.pathname.replace(/\/+$/, '').replace(TRAILING[kind] || /$^/, '');
    return `${u.origin}${path}`;
}

function textOf(reply) {
    if (typeof reply === 'string') return reply;
    if (Array.isArray(reply?.content)) return reply.content.filter(p => p?.type === 'text').map(p => p.text).join('\n');
    const choice = reply?.choices?.[0];
    return choice?.message?.content ?? choice?.text ?? (typeof reply?.content === 'string' ? reply.content : '');
}

async function viaProxy(cfg, messages, maxTokens, signal) {
    const kind = cfg.provider || 'openai';
    if (!String(cfg.model || '').trim()) throw new Error('모델명을 입력해 주세요.');
    const payload = {
        chat_completion_source: kind,
        reverse_proxy: endpointBase(cfg.url, kind),
        proxy_password: String(cfg.key || ''),
        model: String(cfg.model).trim(),
        messages,
        max_tokens: maxTokens,
        temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.4,
        stream: false,
    };
    if (kind === 'claude') payload.use_sysprompt = true;
    const res = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST', headers: st().getRequestHeaders(), body: JSON.stringify(payload), signal,
    });
    const body = await res.json().catch(() => null);
    // The provider's error body is not shown: it can contain keys or the prompt.
    if (!res.ok || !body || body.error) throw new Error(`요청이 거절됐어요 (HTTP ${res.status}). 주소·키·모델명·API 형식을 확인해 주세요.`);
    return textOf(body);
}

/**
 * @param {object} settings
 * @param {{role:string, content:string}[]} messages
 * @param {{ signal?: AbortSignal, maxTokens?: number, withPreset?: boolean }} [opt]
 */
export async function callModel(settings, messages, { signal, maxTokens, withPreset = false } = {}) {
    const tokens = Number(maxTokens || settings.maxTokens) || 4000;
    if (signal?.aborted) throw cancelledError();
    let reply;
    try {
        if (settings.apiMode === 'proxy') {
            reply = await viaProxy(settings.proxy || {}, messages, tokens, signal);
        } else if (settings.apiMode === 'profile') {
            const svc = st().ConnectionManagerRequestService;
            if (!svc) throw new Error('이 SillyTavern 버전에는 Connection Manager가 없어요.');
            if (!settings.profileId) throw new Error('모델 연결에서 프로필을 골라 주세요.');
            const t = settings.profileTemperature;
            const overrides = t !== '' && t !== null && Number.isFinite(Number(t)) ? { temperature: Number(t) } : {};
            reply = textOf(await svc.sendRequest(settings.profileId, messages, tokens, {
                stream: false, signal, extractData: true, includePreset: !!withPreset, includeInstruct: true,
            }, overrides));
        } else {
            reply = await untilAborted(viaMain(messages, tokens), signal);
        }
    } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError' || STOPPED.test(String(e?.message || ''))) throw cancelledError();
        throw new Error(`${e?.message || e}${e?.cause?.message ? ` (${e.cause.message})` : ''}`);
    }
    if (!String(reply ?? '').trim()) throw new Error('모델이 빈 답을 보냈어요. 응답 토큰 한도나 안전 필터를 확인해 주세요.');
    return String(reply);
}
