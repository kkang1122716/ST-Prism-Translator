// Model calls. Three routes:
//   main    - the API currently connected in SillyTavern (generateRaw)
//   profile - a Connection Manager profile (pick any saved API + model)
//   proxy   - an OpenAI / Claude / Gemini compatible endpoint, relayed through the ST server
// None of them touch the main chat generation, so you can keep chatting while it runs.

function ctx() { return SillyTavern.getContext(); }

export function cancelledError() {
    const e = new Error('취소했어요.');
    e.name = 'AbortError';
    return e;
}

/** Resolve with the promise, or reject as soon as the signal aborts. */
function raceAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(cancelledError());
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(cancelledError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

export function listProfiles() {
    try {
        const svc = ctx().ConnectionManagerRequestService;
        return svc ? svc.getSupportedProfiles().map(p => ({ id: p.id, name: p.name, model: p.model || '' })) : [];
    } catch {
        return [];
    }
}

function normalizeProxyUrl(value, provider) {
    let url;
    try { url = new URL(String(value || '').trim()); } catch { throw new Error('프록시 주소가 올바르지 않아요. https://… 형태로 입력해 주세요.'); }
    if (!/^https?:$/.test(url.protocol)) throw new Error('프록시 주소는 http(s)만 지원해요.');
    let path = url.pathname.replace(/\/+$/, '');
    if (provider === 'openai') path = path.replace(/\/chat\/completions$/, '') || '/v1';
    if (provider === 'claude') path = path.replace(/\/messages$/, '') || '/v1';
    if (provider === 'makersuite') path = path.replace(/\/v1(beta)?$/, '');
    url.pathname = path;
    url.search = ''; url.hash = '';
    return url.toString().replace(/\/$/, '');
}

function pickText(data) {
    if (typeof data === 'string') return data;
    if (Array.isArray(data?.content)) return data.content.filter(b => b?.type === 'text').map(b => b.text).join('\n');
    return data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.content ?? '';
}

async function callProxy(p, messages, maxTokens, signal) {
    if (!p.model?.trim()) throw new Error('프록시 모델명을 입력해 주세요.');
    const body = {
        chat_completion_source: p.provider || 'openai',
        reverse_proxy: normalizeProxyUrl(p.url, p.provider),
        proxy_password: String(p.key || ''),
        model: p.model.trim(),
        messages,
        max_tokens: maxTokens,
        temperature: Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.4,
        stream: false,
        ...(p.provider === 'claude' ? { use_sysprompt: true } : {}),
    };
    const res = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify(body),
        signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* handled below */ }
    if (!res.ok || !data || data.error) {
        // Do not echo the provider error body: it may contain keys or prompts.
        throw new Error(`프록시 요청 실패 (HTTP ${res.status}). 주소·키·모델명·API 형식을 확인해 주세요.`);
    }
    return pickText(data);
}

/**
 * @param {object} settings extension settings
 * @param {string} system
 * @param {string} user
 * @param {{ signal?: AbortSignal, maxTokens?: number }} [opt]
 * @returns {Promise<string>}
 */
export async function callModel(settings, system, user, { signal, maxTokens } = {}) {
    const tokens = Number(maxTokens || settings.maxTokens) || 4000;
    const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
    if (signal?.aborted) throw cancelledError();

    let text;
    try {
        if (settings.apiMode === 'proxy') {
            text = await callProxy(settings.proxy || {}, messages, tokens, signal);
        } else if (settings.apiMode === 'profile') {
            const svc = ctx().ConnectionManagerRequestService;
            if (!svc) throw new Error('Connection Manager를 쓸 수 없는 버전이에요. SillyTavern을 업데이트해 주세요.');
            if (!settings.profileId) throw new Error('모델 탭에서 연결 프로필을 골라 주세요.');
            const temp = Number(settings.profileTemperature);
            const result = await svc.sendRequest(settings.profileId, messages, tokens, {
                stream: false, signal, extractData: true, includePreset: false, includeInstruct: true,
            }, Number.isFinite(temp) && settings.profileTemperature !== '' ? { temperature: temp } : {});
            text = pickText(result);
        } else {
            text = await raceAbort(ctx().generateRaw({ prompt: user, systemPrompt: system, responseLength: tokens, trimNames: false }), signal);
        }
    } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError') throw cancelledError();
        const cause = e?.cause?.message ? ` (${e.cause.message})` : '';
        throw new Error(`${e?.message || e}${cause}`);
    }
    if (!String(text ?? '').trim()) {
        throw new Error('모델이 빈 응답을 보냈어요. 응답 토큰 한도나 안전 필터를 확인해 주세요.');
    }
    return String(text);
}
