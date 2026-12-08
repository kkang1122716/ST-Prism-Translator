// Prism 번역기 — entry point.
import { S, ctx } from './src/core.js';
import { registerChat, registerCommands, translateInput } from './src/chat.js';
import { mountSettings, refreshPanel } from './src/settings.js';

function init() {
    S();
    mountSettings();
    $('#leftSendForm').append('<div id="pz_input_btn" class="fa-solid fa-language interactable" title="입력한 문장을 이야기 언어로 번역 (한 번 더 누르면 되돌리기) — Prism" tabindex="0"></div>');
    $('#pz_input_btn').on('click', translateInput).toggle(!!(S().enabled && S().inputButton));
    registerChat();
    registerCommands();
    ctx().eventSource.on(ctx().event_types.CHAT_CHANGED, () => refreshPanel());
}

jQuery(() => {
    try { init(); } catch (e) { console.error('[Prism] init failed', e); }
});
