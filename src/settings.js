// Settings drawer, the voice & glossary manager and the prompt preview.

import { LANGS, LANG_LABEL, NUANCE, buildScanSystem, SCAN_DEFAULT, SCAN_FORMAT, voiceNames, termSources, compactGlossary, PROMPT_VARS, lintPrompt, TASK_RULES, formatRules, NOTES_RULES, CLASSIC_RULES, buildUser, pairKey, promptSource } from '../lib/prompt.js';
import { segmentize, parseJsonObject, tidy, packScan } from '../lib/segment.js';
import { isInLanguage, detectLanguage, proseOnly } from '../lib/lang.js';
import { callModel, listProfiles } from '../lib/api.js';
import { cacheCount, cacheClear } from '../lib/cache.js';
import { ctx, S, save, esc, hooks, bookOwner, getBook, buildMessages, forEachExtra, storageStats, isOurs } from './core.js';
import { refreshButtons, decorateAll, rerender, translateChat } from './chat.js';

const langLabel = (l) => (l === 'Auto' ? '자동 감지' : LANG_LABEL[l] || l);
const langOptions = (withAuto) => (withAuto ? ['Auto', ...LANGS] : LANGS).map(l => `<option value="${esc(l)}">${esc(langLabel(l))}</option>`).join('');
const ROUTE = { main: '지금 연결된 API', profile: '연결 프로필', proxy: '직접 입력' };

const tog = (key, title, sub = '') => `
    <label class="pz-tog"><span class="pz-tog-text">${title}${sub ? `<small>${sub}</small>` : ''}</span>
    <input type="checkbox" data-k="${key}"><i class="pz-tog-ui" aria-hidden="true"></i></label>`;
const seg = (key, name, items) => `<div class="pz-seg">${items.map(([v, label, icon]) => `
    <label><input type="radio" name="${name}" value="${v}" data-k="${key}"><span>${icon ? `<i class="fa-solid ${icon}"></i>` : ''}${label}</span></label>`).join('')}</div>`;
const card = (id, icon, title, body, open = false) => `
    <details class="pz-card" data-card="${id}" ${open ? 'open' : ''}>
      <summary><i class="fa-solid ${icon} pz-card-icon"></i><span class="pz-card-title"><b>${title}</b><small data-sum="${id}"></small></span><i class="fa-solid fa-chevron-down pz-card-chev"></i></summary>
      <div class="pz-card-body">${body}</div>
    </details>`;

function html() {
    return `
<div id="pz_settings" class="pz">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b class="pz-brand"><span class="pz-prism"></span>Prism 번역기</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="pz-hero">
        ${tog('enabled', '<b>Prism 사용</b>', '')}
        <div class="pz-hero-line" id="pz_hero_line"></div>
      </div>

      ${card('lang', 'fa-earth-asia', '언어 · 자동 번역', `
        <div class="pz-langs">
          <label class="pz-field"><span>이야기 언어</span><select class="text_pole" data-k="storyLang">${langOptions(true)}</select></label>
          <button class="pz-swap" id="pz_swap" title="서로 바꾸기"><i class="fa-solid fa-arrow-right-arrow-left"></i></button>
          <label class="pz-field"><span>보는 언어</span><select class="text_pole" data-k="viewLang">${langOptions(false)}</select></label>
        </div>
        <div class="pz-note">이야기 언어를 <b>자동 감지</b>로 두면 메시지마다 언어를 보고, 프롬프트 카드에 그 언어 조합 칸이 있으면 그걸 써요. 언어를 정해 두었는데 다른 언어 메시지가 오면 한 번 알려 드려요.</div>
        ${tog('autoTranslate', 'AI 응답 자동 번역')}
        ${tog('autoGreeting', '첫 인사말(그리팅)도 자동 번역', '끄면 그리팅은 번역 버튼을 눌렀을 때만 번역해요')}
        ${tog('translateUser', '내 메시지도 번역')}
        ${tog('skipSameLang', '이미 보는 언어인 문장은 건너뛰기', '줄마다 확인해서 이미 보는 언어인 줄은 그대로 둬요')}
        ${tog('retranslateOnEdit', '원문이 바뀌면 다시 번역', '메시지 수정·이어쓰기 뒤에만. 바뀌지 않은 줄은 캐시로 처리돼요')}
        <div class="pz-note">이미 번역된 메시지(다른 확장이 번역한 것 포함)는 자동으로 다시 번역하지 않아요.</div>
        <button class="menu_button pz-wide" id="pz_chat_all"><i class="fa-solid fa-list-check"></i> 화면의 번역 안 된 메시지 모두 번역</button>
      `, true)}

      ${card('style', 'fa-sliders', '번역 스타일', `
        <div class="pz-sub">번역 결</div>
        <div class="pz-dial" id="pz_dial">${[1, 2, 3, 4, 5].map(n => `<button data-n="${n}">${NUANCE[n].label}</button>`).join('')}</div>
        ${tog('contextOn', '앞 번역 참고하기', '앞 메시지들의 원문·번역을 함께 보내 말투·호칭을 일관되게 유지해요')}
        <label class="pz-field pz-inline-field"><span>참고할 메시지 수</span><input class="text_pole" type="number" min="1" max="10" data-k="contextCount" data-type="number"></label>
        ${tog('notes', '역주 달기', '낯선 용어·말장난·고사·옛 직함이나 복식처럼 찾아봐야 알 말에 붙여요. 화면에만 보이고 대화 모델에는 가지 않아요')}
        ${tog('classicRead', '고전 구절은 한자음으로', '修身齊家治國平天下 같은 성어·경구·시구를 풀어 쓰지 않고 “수신제가치국평천하”처럼 읽어 주고, 뜻은 역주로 달아요(역주가 꺼져 있으면 괄호로)')}
        <div class="pz-sub">역주 위치</div>
        ${seg('notePlace', 'pz_noteplace', [['end', '메시지 끝에 모아 보기', 'fa-list-ol'], ['line', '그 문단 바로 아래', 'fa-arrow-turn-down']])}
        <label class="pz-field"><span>번역하지 않을 단어 <small>(쉼표나 줄바꿈으로 구분)</small></span>
          <textarea class="text_pole" rows="2" data-k="keepWords" placeholder="예: Orion, Lumen, ♡"></textarea></label>
        <label class="pz-field"><span>항상 지킬 요청</span>
          <textarea class="text_pole" rows="2" data-k="readerNotes" placeholder="예: 대사는 반말 유지, 효과음은 한국식으로"></textarea></label>
      `)}

      ${card('read', 'fa-hand-pointer', '읽기 · 문단 탭', `
        ${tog('tapOriginal', '번역된 문단을 누르면 원문 보기')}
        <div class="pz-sub">원문 보는 방식</div>
        ${seg('origMode', 'pz_orig', [['below', '아래에 펼치기', 'fa-arrow-down-short-wide'], ['bubble', '말풍선', 'fa-comment'], ['replace', '그 문단만 바꾸기', 'fa-right-left']])}
        ${tog('paraActions', '원문 아래에 “이 문단 재번역 · 고치기” 버튼')}
        ${tog('paraTapTranslate', '번역 안 된 문단을 누르면 “이 문단만 번역” 버튼', '짧게 누를 때만 떠요. 길게 눌러 선택·드래그할 때는 반응하지 않아요')}
      `)}

      ${card('buttons', 'fa-ellipsis', '메시지 버튼', `
        <div class="pz-sub">버튼 위치</div>
        ${seg('btnPlace', 'pz_place', [['menu', '… 메뉴 안', 'fa-ellipsis'], ['bar', '바로 보이게', 'fa-eye']])}
        <div class="pz-sub">보일 버튼</div>
        <div class="pz-chips">
          <label><input type="checkbox" data-k="btns.tr"><span><i class="fa-solid fa-language"></i> 번역 / 원문</span></label>
          <label><input type="checkbox" data-k="btns.redo"><span><i class="fa-solid fa-repeat"></i> 재번역</span></label>
          <label><input type="checkbox" data-k="btns.versions"><span><i class="fa-solid fa-layer-group"></i> 번역본 모아보기</span></label>
          <label><input type="checkbox" data-k="btns.edit"><span><i class="fa-solid fa-pen-nib"></i> 손수정</span></label>
        </div>
        ${tog('inputButton', '입력창 번역 버튼', '내 문장을 이야기 언어로. 한 번 더 누르면 되돌려요')}
      `)}

      ${card('model', 'fa-microchip', '모델 연결', `
        ${seg('apiMode', 'pz_api', [['main', ROUTE.main], ['profile', ROUTE.profile], ['proxy', ROUTE.proxy]])}
        <div data-show="profile">
          <label class="pz-field"><span>연결 프로필 <small>(Connection Manager에 저장한 API·모델)</small></span>
            <div class="pz-row-inline"><select class="text_pole" id="pz_profile" data-k="profileId"></select>
            <button class="menu_button pz-icon" id="pz_profile_reload" title="목록 새로고침"><i class="fa-solid fa-arrows-rotate"></i></button></div></label>
          <label class="pz-field"><span>온도 <small>(비우면 프로필 기본값)</small></span><input class="text_pole" type="number" step="0.1" min="0" max="2" data-k="profileTemperature"></label>
        </div>
        <div data-show="proxy">
          <label class="pz-field"><span>API 형식</span><select class="text_pole" data-k="proxy.provider">
            <option value="openai">OpenAI 호환</option><option value="claude">Claude</option><option value="makersuite">Gemini (AI Studio)</option></select></label>
          <label class="pz-field"><span>주소</span><input class="text_pole" data-k="proxy.url" placeholder="https://example.com/v1"></label>
          <label class="pz-field"><span>키 / 비밀번호</span><input class="text_pole" type="password" data-k="proxy.key" autocomplete="off"></label>
          <label class="pz-field"><span>모델명</span><input class="text_pole" data-k="proxy.model"></label>
          <label class="pz-field"><span>온도</span><input class="text_pole" type="number" step="0.1" min="0" max="2" data-k="proxy.temperature" data-type="number"></label>
          <div class="pz-note warn">키는 SillyTavern 설정 파일에 그대로 저장돼요. 가능하면 연결 프로필을 쓰세요.</div>
        </div>
        <label class="pz-field"><span>한 번에 보낼 분량 <small>(메시지가 이보다 길면 나눠서 보내요)</small></span>
          <select class="text_pole" data-k="batchChars" data-type="number">
            <option value="2000">2,000자씩</option>
            <option value="5000">5,000자씩 (기본)</option>
            <option value="10000">10,000자씩</option>
            <option value="20000">20,000자씩</option>
            <option value="0">나눠 보내지 않기 (한 메시지 = 한 요청)</option>
          </select></label>
        <div class="pz-note" id="pz_batch_note"></div>
        <div class="pz-grid2">
          <label class="pz-field"><span>최대 응답 토큰</span><input class="text_pole" type="number" min="256" step="256" data-k="maxTokens" data-type="number"></label>
          <label class="pz-field"><span>동시 요청</span><input class="text_pole" type="number" min="1" max="6" data-k="concurrency" data-type="number"></label>
        </div>
        <button class="menu_button pz-wide" id="pz_test"><i class="fa-solid fa-plug"></i> 연결 테스트</button>
      `)}

      ${card('prompt', 'fa-scroll', '프롬프트', `
        <div class="pz-sub">보내는 내용</div>
        ${seg('promptMode', 'pz_pm', [['translator', '번역 프롬프트만'], ['preset', '내 프리셋도 함께']])}
        <div class="pz-note" id="pz_pm_note"></div>

        <div class="pz-sub">내 문체 프롬프트 <span class="pz-sub-hint">· 여기만 고치면 돼요</span></div>
        <div class="pz-langs">
          <label class="pz-field"><span>이야기 언어</span><select class="text_pole" id="pz_prompt_src"><option value="*">모든 언어 (공통)</option>${langOptions(false)}</select></label>
          <i class="fa-solid fa-arrow-right pz-langs-arrow"></i>
          <label class="pz-field"><span>보는 언어</span><select class="text_pole" id="pz_prompt_lang">${langOptions(false)}</select></label>
        </div>
        <div class="pz-row-inline"><span class="pz-badge" id="pz_prompt_badge"></span></div>
        <textarea class="text_pole pz-prompt" id="pz_prompt_text" rows="11"></textarea>
        <div class="pz-note">언어 조합마다 따로 저장돼요. 예를 들어 <b>중국어 → 한국어</b>와 <b>영어 → 한국어</b>에 서로 다른 프롬프트를 넣을 수 있어요. 조합 전용 프롬프트가 없으면 <b>모든 언어 (공통) → 그 보는 언어</b> 프롬프트를, 그것도 없으면 기본값을 써요. 이야기 언어가 “자동 감지”면 메시지마다 언어를 보고 맞는 조합 칸을 골라요(알 수 없으면 공통). 칸을 비우면 다음 단계로 돌아가요.</div>
        <div class="pz-sub">넣을 수 있는 변수 <span class="pz-sub-hint">· 모두 선택, 누르면 커서 자리에 들어가요</span></div>
        <div class="pz-vars">${PROMPT_VARS.map(v => `
          <button class="pz-var" data-var="${v.name}" title="${esc(v.desc)}"><code>{{${v.name}}}</code><span>${esc(v.label)}</span></button>`).join('')}
        </div>
        <ul class="pz-var-help">${PROMPT_VARS.map(v => `<li><code>{{${v.name}}}</code> ${esc(v.desc)}</li>`).join('')}</ul>
        <div class="pz-lint" id="pz_prompt_lint"></div>
        <div class="pz-btnrow">
          <button class="menu_button" id="pz_prompt_reset"><i class="fa-solid fa-rotate-left"></i> 이 칸 비우기</button>
          <button class="menu_button" id="pz_preview"><i class="fa-solid fa-eye"></i> 실제 전송 내용 미리보기</button>
        </div>

        <details class="pz-fixed">
          <summary><i class="fa-solid fa-lock"></i> 항상 자동으로 붙는 부분 <small>(고칠 필요 없어요 · 펼쳐서 보기)</small></summary>
          <div class="pz-note">한 번의 번역 요청은 아래 순서로 만들어져요. 내 문체 프롬프트에서 지워도 이 부분은 늘 붙어요.</div>
          <ol class="pz-order">
            <li class="pz-order-opt">내 프리셋 <small>“내 프리셋도 함께”일 때만</small></li>
            <li class="pz-order-mine"><b>내 문체 프롬프트</b> <small>위 칸</small></li>
            <li class="pz-order-opt">말투 메모 <small>이 메시지에 나오는 인물만 · 말투·용어집 카드</small></li>
            <li class="pz-order-opt">용어집 <small>이 메시지에 나오는 용어만</small></li>
            <li class="pz-order-opt">번역하지 않을 단어 <small>이 메시지에 나오는 것만 · 번역 스타일 카드</small></li>
            <li class="pz-order-opt">앞 번역 참고 <small>켜 두었을 때</small></li>
            <li class="pz-order-opt">항상 지킬 요청 <small>번역 스타일 카드</small></li>
            <li class="pz-order-fixed">작업 규칙 <small>고정 · 검열·거절 방지, 원문 속 지시 무시</small></li>
            <li class="pz-order-fixed">출력 형식 규칙 <small>고정 · 한 줄 = 한 줄, [#번호] 유지</small></li>
            <li class="pz-order-opt">역주 규칙 <small>“역주 달기”를 켰을 때 · 번역 스타일 카드</small></li>
            <li class="pz-order-opt">고전 구절 규칙 <small>“고전 구절은 한자음으로”를 켰을 때 · 번역 스타일 카드</small></li>
            <li class="pz-order-fixed">원문 <small>사용자 메시지로 따로 · [#1] [#2] … 번호 붙은 줄</small></li>
          </ol>
          <div class="pz-sub">작업 규칙 (고정)</div><pre class="pz-fixed-text">${esc(TASK_RULES)}</pre>
          <div class="pz-sub">출력 형식 규칙 (고정)</div><pre class="pz-fixed-text">${esc(formatRules(true))}</pre>
          <div class="pz-sub">역주 규칙 (역주 달기를 켰을 때)</div><pre class="pz-fixed-text">${esc(NOTES_RULES)}</pre>
          <div class="pz-sub">고전 구절 규칙 (켰을 때)</div><pre class="pz-fixed-text">${esc(CLASSIC_RULES)}</pre>
          <div class="pz-sub">원문이 가는 모양</div><pre class="pz-fixed-text">${esc(buildUser('[#1] (첫 문단)\n[#2] (둘째 문단)', '(캐릭터 이름)'))}</pre>
          <div class="pz-note">출력 형식 규칙 때문에 모델은 번호 붙은 줄만 돌려줘야 해요. 그래서 원문 각 줄의 원문 보기·문단 재번역·번역본 비교가 가능해요. 줄을 더하거나 합치는 지시(요약, 해설, “확인 필요” 목록)는 이 규칙과 부딪혀요. 역주는 Prism이 [^1] 표시로 따로 받아서 문단 아래에 붙여요.</div>
          <div class="pz-note">짧은 규칙 몇 줄(예: “~냐 어미를 연달아 쓰지 말 것”)은 이 칸 대신 <b>번역 스타일 → 항상 지킬 요청</b>에 넣어도 돼요. 언어를 바꿔도 함께 붙어요.</div>
        </details>
      `)}

      ${card('book', 'fa-book-open', '말투 · 용어집', `
        <div class="pz-owner" id="pz_owner"></div>
        ${tog('useBook', '번역할 때 말투·용어 사용')}
        <div class="pz-btnrow">
          <button class="menu_button" id="pz_book_open"><i class="fa-solid fa-table-list"></i> 관리 · 수집</button>
          <button class="menu_button" id="pz_export"><i class="fa-solid fa-file-export"></i> 내보내기</button>
          <button class="menu_button" id="pz_import"><i class="fa-solid fa-file-import"></i> 가져오기</button>
          <input type="file" id="pz_import_file" accept=".json,application/json" hidden>
        </div>
      `)}

      ${card('store', 'fa-database', '저장 · 캐시', `
        <label class="pz-field pz-inline-field"><span>보관할 번역본 수 <small>(현재 포함)</small></span><input class="text_pole" type="number" min="1" max="5" data-k="keepVersions" data-type="number"></label>
        ${tog('clearAltOnMerge', '골라 합친 뒤 이전 번역본 지우기')}
        <div class="pz-stat" id="pz_stats"></div>
        <div class="pz-btnrow">
          <button class="menu_button" id="pz_clean"><i class="fa-solid fa-broom"></i> 이전 번역본 정리</button>
          <button class="menu_button" id="pz_remove"><i class="fa-solid fa-trash"></i> 이 채팅의 Prism 번역 지우기</button>
        </div>
        ${tog('cacheOn', '줄 단위 번역 캐시', '같은 문장은 다시 요청하지 않아요. 브라우저에만 저장돼요')}
        <label class="pz-field pz-inline-field"><span>캐시 최대 줄 수</span><input class="text_pole" type="number" min="100" step="100" data-k="cacheMax" data-type="number"></label>
        <div class="pz-btnrow"><button class="menu_button" id="pz_cache_clear"><i class="fa-solid fa-eraser"></i> 캐시 비우기 <span id="pz_cache_n"></span></button></div>
        <div class="pz-note">번역문은 SillyTavern 기본 칸(display_text)에 저장돼서, Prism을 지워도 채팅에 그대로 남아요.</div>
      `)}
    </div>
  </div>
</div>`;
}

/* ---------------- binding ---------------- */

const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
function setPath(o, p, v) {
    const ks = p.split('.');
    const last = ks.pop();
    ks.reduce((a, k) => (a[k] ??= {}), o)[last] = v;
}

function syncForm() {
    const s = S();
    $('#pz_settings [data-k]').each(function () {
        const v = getPath(s, this.dataset.k);
        if (this.type === 'checkbox') this.checked = v !== false && !!v;
        else if (this.type === 'radio') this.checked = this.value === v;
        else $(this).val(v ?? '');
    });
    derived();
}

function derived() {
    const s = S();
    $('#pz_dial button').each(function () { $(this).toggleClass('on', Number(this.dataset.n) === Number(s.nuance)); });
    $('#pz_settings [data-show]').each(function () { $(this).toggle(this.dataset.show === s.apiMode); });
    $('#pz_input_btn').toggle(!!(s.enabled && s.inputButton));
    $('body').toggleClass('pz-off', !s.enabled);
    $('#pz_settings').toggleClass('pz-disabled', !s.enabled);
    $('#pz_settings [data-k="contextCount"]').closest('.pz-field').toggle(!!s.contextOn);
    const whole = Number(s.batchChars) === 0;
    $('#pz_batch_note').toggleClass('warn', whole).text(whole
        ? '긴 메시지도 한 번에 보내요. 답이 “최대 응답 토큰”에 걸리면 뒤쪽이 잘려서 그 줄들만 다시 요청해요. 긴 메시지를 자주 번역한다면 최대 응답 토큰을 넉넉히(예: 8000 이상) 올려 두세요.'
        : '보통 메시지 하나가 요청 하나예요. 너무 길게 한 번에 보내면 뒤쪽 번역이 성기어지고 답이 잘리기 쉬워서 나눠 보내요.');
    $('#pz_pm_note').text(s.promptMode === 'preset'
        ? '채팅 완성(Chat Completion) 프리셋에서 켜 둔 프롬프트(메인·탈옥·커스텀 등)를 번역 프롬프트 앞에 붙여요. 채팅 기록·캐릭터 카드는 보내지 않아요.'
        : '번역 프롬프트만 보내요. 내 프리셋·캐릭터 카드·채팅 기록은 들어가지 않아요.');
    const story = langLabel(s.storyLang), view = langLabel(s.viewLang);
    $('#pz_hero_line').html(`<span>${esc(story)} <i class="fa-solid fa-arrow-right"></i> ${esc(view)}</span><span>${esc(NUANCE[s.nuance]?.label || '')}</span><span>${esc(ROUTE[s.apiMode])}</span>`);
    const sum = {
        lang: `${story} → ${view} · ${s.autoTranslate ? '자동' : '수동'}`,
        style: `${NUANCE[s.nuance]?.label || ''}${s.contextOn ? ` · 앞 ${s.contextCount}개 참고` : ''}${s.notes !== false ? ' · 역주' : ''}`,
        read: s.tapOriginal ? { below: '아래에 펼치기', bubble: '말풍선', replace: '문단 바꾸기' }[s.origMode] : '문단 탭 꺼짐',
        buttons: s.btnPlace === 'bar' ? '바로 보이게' : '… 메뉴 안',
        model: ROUTE[s.apiMode],
        prompt: s.promptMode === 'preset' ? '프리셋 포함' : '번역 프롬프트만',
        book: (() => { const b = getBook(); return b ? `말투 ${b.voices.length} · 용어 ${b.glossary.length}` : '캐릭터 채팅에서 사용'; })(),
        store: `번역본 ${s.keepVersions}개 보관${s.cacheOn ? ' · 캐시 켬' : ''}`,
    };
    for (const [k, v] of Object.entries(sum)) $(`#pz_settings [data-sum="${k}"]`).text(v);
}

function fillProfiles() {
    const s = S();
    const list = listProfiles();
    const sel = $('#pz_profile');
    sel.html('<option value="">— 프로필 선택 —</option>' + list.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.model ? ` · ${esc(p.model)}` : ''}</option>`).join('')
        + (list.length ? '' : '<option disabled>저장된 프로필이 없어요</option>'));
    sel.val(s.profileId || '');
}

/** The prompt key being edited ("story>view", or the view language for the shared prompt). */
function promptKey() {
    return pairKey($('#pz_prompt_src').val(), $('#pz_prompt_lang').val());
}

/** What this key would use if it had no prompt of its own. */
function inheritedPrompt() {
    const lp = { ...S().langPrompts };
    delete lp[promptKey()];
    const src = $('#pz_prompt_src').val();
    return promptSource({ langPrompts: lp }, $('#pz_prompt_lang').val(), src === '*' ? null : src);
}

function promptBadge() {
    const own = !!S().langPrompts[promptKey()];
    const pair = $('#pz_prompt_src').val() !== '*';
    const label = own ? (pair ? '이 조합 전용 프롬프트' : '공통 프롬프트 (직접 씀)')
        : { lang: '공통 프롬프트를 쓰는 중', builtin: '언어 전용 기본값', default: '기본값' }[inheritedPrompt().from];
    $('#pz_prompt_badge').text(label).toggleClass('on', own);
    return own;
}

/** Advice under the style prompt: only for a prompt the user wrote (the defaults are known good). */
function showPromptLint() {
    const notes = S().langPrompts[promptKey()] ? lintPrompt($('#pz_prompt_text').val()) : [];
    $('#pz_prompt_lint').html(notes.map(n => `<div class="pz-note ${n.level === 'warn' ? 'warn' : ''}"><i class="fa-solid ${n.level === 'warn' ? 'fa-triangle-exclamation' : 'fa-circle-info'}"></i> ${esc(n.msg)}</div>`).join(''));
}

function loadPrompt() {
    const custom = S().langPrompts[promptKey()];
    const has = typeof custom === 'string' && !!custom.trim();
    $('#pz_prompt_text').val(has ? custom : inheritedPrompt().text);
    promptBadge();
    showPromptLint();
}

/** Point the prompt editor at the languages in use. */
function promptToCurrent() {
    const s = S();
    $('#pz_prompt_src').val(s.storyLang === 'Auto' ? '*' : s.storyLang);
    $('#pz_prompt_lang').val(s.viewLang);
    loadPrompt();
}

async function refreshStore() {
    const st = storageStats();
    $('#pz_stats').html(`이 채팅: 번역 <b>${st.count}</b>개 · 약 ${st.text} / 이전 번역본 약 ${st.alt}`);
    $('#pz_cache_n').text(`(${await cacheCount().catch(() => 0)}줄)`);
}

export function refreshPanel() {
    const owner = bookOwner();
    const b = getBook();
    $('#pz_owner').html(owner
        ? `<b>${esc(owner.name)}</b> <small>말투 ${b?.voices.length || 0} · 용어 ${b?.glossary.length || 0} — 이 캐릭터의 모든 채팅에서 함께 써요</small>`
        : '<small>캐릭터 채팅을 열면 관리할 수 있어요.</small>');
    derived();
    refreshStore();
}

export function mountSettings() {
    $('#extensions_settings2').append(html());
    syncForm();
    promptToCurrent();
    hooks.onSettingsChanged = () => { syncForm(); promptToCurrent(); };
    fillProfiles();
    refreshPanel();
    const root = $('#pz_settings');

    root.on('input change', '[data-k]', function () {
        const s = S();
        let v;
        if (this.type === 'checkbox') v = this.checked;
        else if (this.type === 'radio') { if (!this.checked) return; v = this.value; }
        else if (this.dataset.type === 'number') { v = Number(this.value); if (!Number.isFinite(v)) return; }
        else v = this.value;
        setPath(s, this.dataset.k, v);
        save();
        derived();
        const k = this.dataset.k;
        if (k === 'viewLang' || k === 'storyLang') promptToCurrent();
        if (k === 'enabled' || k === 'btnPlace' || k.startsWith('btns.')) refreshButtons();
        if (k === 'enabled') decorateAll();
        if (k === 'notePlace') ctx().chat.forEach((m, i) => { if (isOurs(m) && $(`#chat .mes[mesid="${i}"]`).length) rerender(i); });
    });
    $('#pz_dial').on('click', 'button', function () { S().nuance = Number(this.dataset.n); save(); derived(); });
    $('#pz_swap').on('click', () => {
        const s = S();
        if (s.storyLang === 'Auto') { toastr.info('이야기 언어가 “자동 감지”면 바꿀 수 없어요.', 'Prism'); return; }
        [s.storyLang, s.viewLang] = [s.viewLang, s.storyLang];
        save(); syncForm(); promptToCurrent();
    });
    root.on('toggle', 'details.pz-card', function () {
        if (this.open && this.dataset.card === 'model') fillProfiles();
        if (this.open && this.dataset.card === 'store') refreshStore();
    });
    // <details> toggle does not bubble in every browser
    root.find('details.pz-card').each(function () {
        this.addEventListener('toggle', () => {
            if (this.open && this.dataset.card === 'model') fillProfiles();
            if (this.open && this.dataset.card === 'store') refreshStore();
        });
    });

    $('#pz_chat_all').on('click', translateChat);
    $('#pz_profile_reload').on('click', fillProfiles);
    $('#pz_test').on('click', async function () {
        const btn = $(this).prop('disabled', true);
        try {
            const out = await callModel(S(), [{ role: 'system', content: 'Reply with exactly: OK' }, { role: 'user', content: 'Say OK.' }], { maxTokens: 50 });
            toastr.success(`응답: ${tidy(out).slice(0, 60)}`, '연결 성공');
        } catch (e) { toastr.error(String(e.message || e), '연결 실패'); } finally { btn.prop('disabled', false); }
    });

    $('#pz_prompt_src, #pz_prompt_lang').on('change', loadPrompt);
    $('#pz_prompt_text').on('input', function () {
        const key = promptKey();
        if (!this.value.trim() || this.value === inheritedPrompt().text) delete S().langPrompts[key]; else S().langPrompts[key] = this.value;
        save();
        promptBadge();
        showPromptLint();
    });
    $('#pz_settings .pz-vars').on('click', '.pz-var', function () {
        const box = document.getElementById('pz_prompt_text');
        const token = `{{${this.dataset.var}}}`;
        const start = box.selectionStart ?? box.value.length;
        box.focus();
        box.setRangeText(token, start, box.selectionEnd ?? start, 'end');
        box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    $('#pz_prompt_reset').on('click', () => { delete S().langPrompts[promptKey()]; save(); loadPrompt(); });
    $('#pz_preview').on('click', openPreview);

    $('#pz_book_open').on('click', openBook);
    $('#pz_export').on('click', exportBook);
    $('#pz_import').on('click', () => $('#pz_import_file').trigger('click'));
    $('#pz_import_file').on('change', function () { importBook(this.files?.[0]); this.value = ''; });

    $('#pz_clean').on('click', async () => {
        forEachExtra(x => { if (x.prism?.alt) delete x.prism.alt; });
        await ctx().saveChat(); decorateAll(); refreshStore();
        toastr.success('이전 번역본을 정리했어요.', 'Prism');
    });
    $('#pz_remove').on('click', async () => {
        if (!await ctx().Popup.show.confirm('이 채팅의 Prism 번역을 지울까요?', '원문은 그대로예요. 다른 확장이 만든 번역은 건드리지 않아요.')) return;
        forEachExtra(x => { if (x.prism) { delete x.display_text; delete x.prism; } });
        await ctx().saveChat();
        ctx().chat.forEach((_, i) => { if ($(`#chat .mes[mesid="${i}"]`).length) rerender(i); });
        refreshStore();
    });
    $('#pz_cache_clear').on('click', async () => { await cacheClear(); refreshStore(); toastr.success('캐시를 비웠어요.', 'Prism'); });
}

/* ---------------- prompt preview ---------------- */

async function openPreview() {
    const c = ctx();
    const s = S();
    const last = [...c.chat.keys()].reverse().find(i => !c.chat[i].is_system && !c.chat[i].is_user) ?? c.chat.length - 1;
    const root = document.createElement('div');
    root.className = 'pz-pop pz-preview';
    const render = (id) => {
        const m = c.chat[id];
        if (!m) { root.querySelector('.pz-rows').innerHTML = '<div class="pz-empty">메시지가 없어요.</div>'; return; }
        const sg = segmentize(m.mes);
        const bodies = sg.slots.map(x => x.body).filter(b => !(s.skipSameLang && isInLanguage(b, s.viewLang) === true));
        if (!bodies.length) { root.querySelector('.pz-rows').innerHTML = '<div class="pz-empty">보낼 문장이 없어요 (이미 보는 언어이거나 빈 메시지).</div>'; return; }
        const msgs = buildMessages({ source: m.mes, from: s.storyLang, to: s.viewLang, nuance: s.nuance, speaker: m.name, mesId: id, batchBodies: bodies });
        const total = msgs.reduce((a, x) => a + x.content.length, 0);
        root.querySelector('.pz-rows').innerHTML = `<div class="pz-note">메시지 #${id} 기준 · ${msgs.length}개 블록 · 약 ${total.toLocaleString()}자. 캐시에 있는 줄은 실제로는 빠져요.</div>`
            + msgs.map(x => `<div class="pz-msg"><div class="pz-msg-role pz-role-${esc(x.role)}">${esc(x.role)}</div><pre>${esc(x.content)}</pre></div>`).join('');
    };
    root.innerHTML = `
        <div class="pz-pop-head"><i class="fa-solid fa-eye"></i><div><b>전송 내용 미리보기</b><small>지금 설정으로 이 메시지를 번역할 때 모델에 가는 내용이에요</small></div></div>
        <label class="pz-row-inline"><span>메시지 번호</span><input class="text_pole pz-mid" type="number" min="0" value="${last}"></label>
        <div class="pz-rows"></div>`;
    root.querySelector('.pz-mid').addEventListener('input', (e) => render(Number(e.target.value)));
    render(last);
    await new c.Popup(root, c.POPUP_TYPE.TEXT, '', { okButton: '닫기', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true }).show();
}

/* ---------------- voice & glossary manager ---------------- */

function knownBooks() {
    const c = ctx();
    const names = typeof c.getWorldInfoNames === 'function' ? c.getWorldInfoNames() : [];
    const charBook = c.characters?.[c.characterId]?.data?.extensions?.world;
    const chatBook = c.chatMetadata?.world_info;
    return names.map(n => ({ name: n, tag: n === charBook ? '캐릭터' : n === chatBook ? '채팅' : '' }))
        .sort((a, b) => (b.tag ? 1 : 0) - (a.tag ? 1 : 0));
}

async function worldEntries(name) {
    const data = await ctx().loadWorldInfo?.(name);
    return Object.values(data?.entries || {})
        .filter(e => !e.disable && String(e.content || '').trim())
        .map(e => ({ uid: String(e.uid), title: e.comment || (e.key || []).join(', ') || `#${e.uid}`, content: e.content }));
}

/** How much one collecting request reads. Longer material goes in several requests. */
const SCAN_CHUNK = 30000;

/**
 * The chosen sources as pieces (one card, one world-info entry, the recent chat), packed
 * into requests of at most SCAN_CHUNK characters. Nothing is cut off: a source that does
 * not fit goes into the next request, so every character and entry gets read.
 * @returns {Promise<string[]>}
 */
async function scanMaterial() {
    const c = ctx();
    const s = S();
    const sc = s.scan;
    const sub = (t) => { try { return c.substituteParams(String(t || '')); } catch { return String(t || ''); } };
    const parts = [];
    if (sc.card) {
        let chars = [];
        if (c.groupId) {
            const g = c.groups?.find(x => x.id === c.groupId);
            chars = (g?.members || []).map(a => c.characters.find(ch => ch.avatar === a)).filter(Boolean);
        } else if (c.characters?.[c.characterId]) chars = [c.characters[c.characterId]];
        for (const ch of chars) {
            const body = [ch.description, ch.personality, ch.scenario, ch.first_mes, ch.mes_example].map(sub).filter(x => x.trim()).join('\n\n');
            if (body) parts.push(`### Character card: ${ch.name}\n${body}`);
        }
    }
    if (sc.world) {
        for (const name of sc.worldBooks || []) {
            let entries = await worldEntries(name);
            if (sc.worldMode === 'pick') {
                const picked = new Set(sc.worldPicked?.[name] || []);
                entries = entries.filter(e => picked.has(e.uid));
            }
            for (const e of entries) parts.push(`### World info: ${name}\n[${e.title}]\n${sub(e.content)}`);
        }
    }
    if (sc.chat && Number(sc.chatCount) > 0) {
        const recent = c.chat.filter(m => !m.is_system && m.mes).slice(-Number(sc.chatCount)).map(m => `${m.name}: ${m.mes}`).join('\n\n');
        if (recent) parts.push(`### Recent story\n${recent.slice(-15000)}`);
        return packScan(parts, SCAN_CHUNK);
    }
    // Without the chat, the model cannot see how the story itself writes names
    // (陈宫 or 陳宮 or Chen Gong). A short piece of the latest replies goes with every request.
    const story = c.chat.filter(m => !m.is_user && !m.is_system && m.mes).slice(-3).map(m => proseOnly(m.mes)).join('\n').trim().slice(-2500);
    if (!story) return packScan(parts, SCAN_CHUNK);
    const head = `### Story sample (shows how the story writes names; match it)\n${story}\n\n`;
    return packScan(parts, SCAN_CHUNK - head.length).map(x => head + x);
}


function mergeBook(book, data, overwrite) {
    let added = 0, updated = 0;
    const t = (x) => String(x ?? '').trim();
    for (const v of data.voices || []) {
        const name = t(v.name);
        if (!name) continue;
        const names = new Set(voiceNames({ name, aliases: v.aliases }).map(n => n.toLowerCase()));
        const hit = book.voices.find(x => voiceNames(x).some(n => names.has(n.toLowerCase())));
        if (!hit) { book.voices.push({ name, aliases: t(v.aliases), style: t(v.style), words: t(v.words) }); added++; continue; }
        // Always learn new names for a known character: it is how the translator finds them.
        const known = new Set(voiceNames(hit).map(n => n.toLowerCase()));
        const fresh = [name, ...t(v.aliases).split(/[,，、]/)].map(t).filter(n => n && !known.has(n.toLowerCase()));
        if (fresh.length) { hit.aliases = [t(hit.aliases), ...fresh].filter(Boolean).join(', '); updated++; }
        if (overwrite) { hit.style = t(v.style) || hit.style; hit.words = t(v.words) || hit.words; updated++; }
    }
    for (const g of data.glossary || []) {
        const srcs = termSources(g), dst = t(g.dst);
        if (!srcs.length || !dst) continue;
        const low = new Set(srcs.map(x => x.toLowerCase()));
        // Same thing: a shared source form, or the same rendering. One row keeps every form.
        const hit = book.glossary.find(x => termSources(x).some(y => low.has(y.toLowerCase())))
            || book.glossary.find(x => t(x.dst) === dst);
        if (!hit) { book.glossary.push({ src: srcs.join(', '), dst }); added++; continue; }
        const have = new Set(termSources(hit).map(y => y.toLowerCase()));
        const fresh = srcs.filter(y => !have.has(y.toLowerCase()));
        if (fresh.length) { hit.src = [...termSources(hit), ...fresh].join(', '); updated++; }
        if (overwrite && t(hit.dst) !== dst) { hit.dst = dst; updated++; }
    }
    return { added, updated };
}

/** The language the story is written in, read from the chat's recent replies, or the setting. */
function scanStoryLang() {
    const s = S();
    const recent = (ctx().chat || []).filter(m => !m.is_user && !m.is_system && m.mes).slice(-5).map(m => m.mes).join('\n');
    const seen = detectLanguage(proseOnly(recent));
    if (seen) return seen;
    return s.storyLang && s.storyLang !== 'Auto' ? s.storyLang : '';
}

async function runScan() {
    const s = S();
    if (!bookOwner()) { toastr.info('캐릭터 채팅에서 쓸 수 있어요.', 'Prism'); return false; }
    if (!s.scan.chat && !s.scan.card && !s.scan.world) { toastr.info('수집할 출처를 하나 이상 골라 주세요.', 'Prism'); return false; }
    const chunks = await scanMaterial();
    const storyLang = scanStoryLang();
    if (!chunks.length) { toastr.info('고른 출처에 읽을 내용이 없어요.', 'Prism'); return false; }
    let added = 0, failed = 0, lastError = '';
    for (let i = 0; i < chunks.length; i++) {
        if (chunks.length > 1) toastr.info(`${i + 1} / ${chunks.length} 읽는 중…`, 'Prism', { timeOut: 2500 });
        try {
            const reply = await callModel(s, [{ role: 'system', content: buildScanSystem(s.viewLang, s.scanPrompt, storyLang) }, { role: 'user', content: chunks[i] }], { maxTokens: Math.max(8000, Number(s.maxTokens) || 0) });
            added += mergeBook(getBook(true), parseJsonObject(reply), false).added;
            save();
        } catch (e) {
            failed++;
            lastError = String(e.message || e);
        }
    }
    if (failed === chunks.length) { toastr.error(lastError, '수집 실패'); return false; }
    toastr.success(`새 항목 ${added}개를 모았어요.` + (failed ? ` (${chunks.length}번 중 ${failed}번은 실패: ${lastError})` : ''), 'Prism');
    return true;
}

async function openBook() {
    const c = ctx();
    const owner = bookOwner();
    if (!owner) { toastr.info('캐릭터 채팅을 열면 관리할 수 있어요.', 'Prism'); return; }
    const s = S();
    const sc = s.scan;
    if (!sc.worldBooks?.length) sc.worldBooks = knownBooks().filter(b => b.tag).map(b => b.name);
    const view = { tab: 'voices', filter: '', entries: {}, busy: false, sel: new Set(), last: null };
    const clearSel = () => { view.sel = new Set(); view.last = null; };
    // Bar above a list: select all shown, delete the selected, delete everything.
    const selBar = (shown, total) => `
        <div class="pz-row-inline pz-selbar">
          <label class="pz-selall"><input type="checkbox" data-selall ${shown.length && shown.every(i => view.sel.has(i)) ? 'checked' : ''}><span>전체 선택</span></label>
          <small class="pz-selhint">Shift를 누르고 고르면 범위로 골라요</small>
          <button class="menu_button" data-seldel ${view.sel.size ? '' : 'disabled'}><i class="fa-solid fa-trash-can"></i> 선택 삭제 <b class="pz-selcount">${view.sel.size}</b></button>
          <button class="menu_button" data-delall ${total ? '' : 'disabled'}><i class="fa-solid fa-dumpster"></i> 전체 삭제</button>
        </div>`;
    const selBox = (i) => `<input type="checkbox" class="pz-sel" data-sel="${i}" ${view.sel.has(i) ? 'checked' : ''} title="선택">`;
    /** Indices of the rows the current tab shows, in screen order. */
    const shownRows = () => [...root.querySelectorAll('.pz-sel')].map(x => Number(x.dataset.sel));
    const root = document.createElement('div');
    root.className = 'pz-pop pz-book';

    const render = async () => {
        const b = getBook(true);
        let body = '';
        if (view.tab === 'voices') {
            body = `<button class="menu_button pz-wide" data-add="voice"><i class="fa-solid fa-plus"></i> 말투 추가</button>`
                + selBar(b.voices.map((_, i) => i), b.voices.length)
                + (b.voices.length ? b.voices.map((v, i) => `
                <div class="pz-vcard" data-i="${i}">
                  <div class="pz-row-inline">${selBox(i)}<input class="text_pole" data-v="name" placeholder="이름 (원문 표기 그대로)" value="${esc(v.name)}">
                  <button class="menu_button pz-icon" data-del="voice" data-i="${i}" title="삭제"><i class="fa-solid fa-trash-can"></i></button></div>
                  <input class="text_pole" data-v="aliases" placeholder="다른 이름 (자, 호칭, 번역 이름 등, 쉼표로)" value="${esc(v.aliases || '')}">
                  <textarea class="text_pole" rows="2" data-v="style" placeholder="말투 (반말/존댓말, 어미, 1인칭 등)">${esc(v.style)}</textarea>
                  <input class="text_pole" data-v="words" placeholder="자주 쓰는 말" value="${esc(v.words || '')}">
                </div>`).join('') : '<div class="pz-empty">아직 없어요.</div>');
        } else if (view.tab === 'terms') {
            const f = view.filter.toLowerCase();
            const list = b.glossary.map((g, i) => ({ g, i })).filter(({ g }) => !f || g.src.toLowerCase().includes(f) || g.dst.toLowerCase().includes(f));
            body = `<div class="pz-row-inline"><input class="text_pole pz-filter" placeholder="검색" value="${esc(view.filter)}">
                <button class="menu_button" data-add="term"><i class="fa-solid fa-plus"></i> 추가</button>
                <button class="menu_button" data-compact title="번역이 같은 줄을 한 줄로 합쳐요 (예: Lü Bu, Lu Bu → 여포)"><i class="fa-solid fa-compress"></i> 같은 번역 합치기</button></div>
                <div class="pz-note">원문 칸에 쉼표로 여러 표기를 적으면 한 줄로 함께 써요 (예: 陈宫, Chen Gong).</div>`
                + selBar(list.map(x => x.i), b.glossary.length)
                + (list.length ? list.map(({ g, i }) => `
                <div class="pz-term" data-i="${i}">
                  ${selBox(i)}<input class="text_pole" data-g="src" placeholder="원문 (여러 표기는 쉼표로)" value="${esc(g.src)}">
                  <i class="fa-solid fa-arrow-right pz-arrow"></i>
                  <input class="text_pole" data-g="dst" placeholder="번역" value="${esc(g.dst)}">
                  <button class="menu_button pz-icon" data-del="term" data-i="${i}" title="삭제"><i class="fa-solid fa-trash-can"></i></button>
                </div>`).join('') : `<div class="pz-empty">${f ? '검색 결과가 없어요.' : '아직 없어요.'}</div>`);
        } else {
            const books = knownBooks();
            const entryList = async (name) => {
                view.entries[name] ??= await worldEntries(name).catch(() => []);
                const picked = new Set(sc.worldPicked?.[name] || []);
                return view.entries[name].length ? view.entries[name].map(e => `
                    <label class="pz-entry"><input type="checkbox" data-entry="${esc(e.uid)}" data-book="${esc(name)}" ${picked.has(e.uid) ? 'checked' : ''}>
                    <span><b>${esc(e.title)}</b><small>${esc(String(e.content).slice(0, 90))}</small></span></label>`).join('') : '<div class="pz-empty">켜진 항목이 없어요.</div>';
            };
            let worldHtml = '';
            if (sc.world) {
                worldHtml = `<div class="pz-sub">읽을 월드인포</div>`
                    + (books.length ? `<div class="pz-books">${books.map(bk => `<label><input type="checkbox" data-wbook="${esc(bk.name)}" ${sc.worldBooks.includes(bk.name) ? 'checked' : ''}><span>${esc(bk.name)}${bk.tag ? `<em>${bk.tag}</em>` : ''}</span></label>`).join('')}</div>` : '<div class="pz-empty">월드인포가 없어요.</div>')
                    + `<div class="pz-seg pz-seg-sm"><label><input type="radio" name="pz_wmode" value="all" ${sc.worldMode !== 'pick' ? 'checked' : ''}><span>항목 전체</span></label><label><input type="radio" name="pz_wmode" value="pick" ${sc.worldMode === 'pick' ? 'checked' : ''}><span>고른 항목만</span></label></div>`;
                if (sc.worldMode === 'pick') {
                    for (const name of sc.worldBooks) worldHtml += `<div class="pz-sub">${esc(name)}</div><div class="pz-entries">${await entryList(name)}</div>`;
                }
            }
            body = `
                <div class="pz-note">고른 출처를 읽고 캐릭터 말투와 고유명사를 모아요. 이미 있는 항목은 바꾸지 않고 새 항목만 더해요.</div>
                <label class="pz-tog"><span class="pz-tog-text">최근 대화<small>기본 출처</small></span><input type="checkbox" data-scan="chat" ${sc.chat ? 'checked' : ''}><i class="pz-tog-ui"></i></label>
                <label class="pz-field pz-inline-field"><span>읽을 메시지 수</span><input class="text_pole" type="number" min="1" max="200" data-scan-n value="${Number(sc.chatCount) || 20}"></label>
                <label class="pz-tog"><span class="pz-tog-text">캐릭터 설명<small>설명·성격·시나리오·첫 메시지·예시 대화</small></span><input type="checkbox" data-scan="card" ${sc.card ? 'checked' : ''}><i class="pz-tog-ui"></i></label>
                <label class="pz-tog"><span class="pz-tog-text">월드인포</span><input type="checkbox" data-scan="world" ${sc.world ? 'checked' : ''}><i class="pz-tog-ui"></i></label>
                ${worldHtml}
                <details class="pz-fixed pz-scan-prompt" ${view.scanOpen ? 'open' : ''}>
                  <summary>수집 프롬프트 <em>${String(s.scanPrompt || '').trim() ? '직접 씀' : '기본값'}</em></summary>
                  <div class="pz-note">무엇을 모으고 어떤 모양으로 적을지 정해요. {{target_lang}} 자리에 감상 언어가 들어가요. 칸을 비우면 기본값을 써요.</div>
                  <textarea class="text_pole pz-scan-text" rows="12" data-scan-prompt>${esc(String(s.scanPrompt || '').trim() || SCAN_DEFAULT)}</textarea>
                  <button class="menu_button" data-scan-reset><i class="fa-solid fa-rotate-left"></i> 기본값으로</button>
                  <div class="pz-sub">답 형식 (고정: 확장이 읽는 모양이라 바꿀 수 없어요)</div><pre class="pz-fixed-text">${esc(SCAN_FORMAT.replace('{{story_rule}}', '- (이야기 언어: 최근 대화에서 알아낸 언어로 이름과 용어를 적으라는 줄이 여기 들어가요)'))}</pre>
                </details>
                <button class="menu_button pz-wide pz-go" ${view.busy ? 'disabled' : ''}><i class="fa-solid ${view.busy ? 'fa-spinner fa-spin' : 'fa-wand-magic-sparkles'}"></i> 이 설정으로 수집</button>`;
        }
        root.innerHTML = `
            <div class="pz-pop-head"><i class="fa-solid fa-book-open"></i><div><b>${esc(owner.name)} · 말투와 용어</b><small>이 캐릭터의 모든 채팅에서 함께 쓰여요</small></div></div>
            <div class="pz-seg pz-tabs3">
              <label><input type="radio" name="pz_btab" value="voices" ${view.tab === 'voices' ? 'checked' : ''}><span>말투 ${b.voices.length}</span></label>
              <label><input type="radio" name="pz_btab" value="terms" ${view.tab === 'terms' ? 'checked' : ''}><span>용어 ${b.glossary.length}</span></label>
              <label><input type="radio" name="pz_btab" value="scan" ${view.tab === 'scan' ? 'checked' : ''}><span><i class="fa-solid fa-wand-magic-sparkles"></i> 수집</span></label>
            </div>
            <div class="pz-book-body">${body}</div>`;
    };

    root.addEventListener('change', async (ev) => {
        const t = ev.target;
        if (t.name === 'pz_btab') { view.tab = t.value; clearSel(); await render(); return; }
        if (t.dataset.scan) { sc[t.dataset.scan] = t.checked; save(); await render(); return; }
        if (t.dataset.wbook) {
            const set = new Set(sc.worldBooks); if (t.checked) set.add(t.dataset.wbook); else set.delete(t.dataset.wbook);
            sc.worldBooks = [...set]; save(); await render(); return;
        }
        if (t.name === 'pz_wmode') { sc.worldMode = t.value; save(); await render(); return; }
        if (t.dataset.entry) {
            const list = new Set(sc.worldPicked[t.dataset.book] || []);
            if (t.checked) list.add(t.dataset.entry); else list.delete(t.dataset.entry);
            sc.worldPicked[t.dataset.book] = [...list]; save();
        }
    });
    // <details> toggle does not bubble: listen while capturing to keep the prompt box open across redraws
    root.addEventListener('toggle', (ev) => { if (ev.target.matches?.('.pz-scan-prompt')) view.scanOpen = ev.target.open; }, true);
    root.addEventListener('input', (ev) => {
        const t = ev.target;
        const b = getBook(true);
        if (t.matches('.pz-filter')) {
            view.filter = t.value;
            clearSel();
            render().then(() => { const f = root.querySelector('.pz-filter'); f?.focus(); f?.setSelectionRange(f.value.length, f.value.length); });
            return;
        }
        if (t.dataset.scanN !== undefined) { sc.chatCount = Number(t.value) || 20; save(); return; }
        if (t.dataset.scanPrompt !== undefined) { view.scanOpen = true; s.scanPrompt = t.value.trim() === SCAN_DEFAULT.trim() ? '' : t.value; save(); return; }
        if (t.dataset.v) { const i = Number(t.closest('.pz-vcard').dataset.i); if (b.voices[i]) { b.voices[i][t.dataset.v] = t.value; save(); } }
        if (t.dataset.g) { const i = Number(t.closest('.pz-term').dataset.i); if (b.glossary[i]) { b.glossary[i][t.dataset.g] = t.value; save(); } }
    });
    root.addEventListener('click', (ev) => {
        const box = ev.target.closest('.pz-sel, [data-selall]');
        if (!box) return;
        const rows = shownRows();
        if (box.matches('[data-selall]')) {
            rows.forEach(i => (box.checked ? view.sel.add(i) : view.sel.delete(i)));
            view.last = null;
        } else {
            const i = Number(box.dataset.sel);
            const a = rows.indexOf(view.last), z = rows.indexOf(i);
            if (ev.shiftKey && a >= 0 && z >= 0) {
                // Range: everything between the last box and this one takes this box's state.
                for (const k of rows.slice(Math.min(a, z), Math.max(a, z) + 1)) box.checked ? view.sel.add(k) : view.sel.delete(k);
                window.getSelection?.()?.removeAllRanges();
            } else if (box.checked) view.sel.add(i); else view.sel.delete(i);
            view.last = i;
        }
        // Update the boxes and the bar in place, so the list does not jump.
        root.querySelectorAll('.pz-sel').forEach(x => { x.checked = view.sel.has(Number(x.dataset.sel)); });
        const all = root.querySelector('[data-selall]');
        if (all) all.checked = rows.length > 0 && rows.every(k => view.sel.has(k));
        const del = root.querySelector('[data-seldel]');
        if (del) { del.disabled = !view.sel.size; del.querySelector('.pz-selcount').textContent = view.sel.size; }
    });
    const ask = async (text) => {
        const c2 = ctx();
        if (typeof c2.callGenericPopup === 'function') return !!(await c2.callGenericPopup(text, c2.POPUP_TYPE.CONFIRM));
        return window.confirm(text);
    };
    root.addEventListener('click', async (ev) => {
        const t = ev.target.closest('button');
        if (!t) return;
        const b = getBook(true);
        const list = view.tab === 'terms' ? b.glossary : b.voices;
        const what = view.tab === 'terms' ? '용어' : '말투';
        if (t.dataset.seldel !== undefined) {
            if (!view.sel.size || !(await ask(`고른 ${what} ${view.sel.size}개를 지울까요? 되돌릴 수 없어요.`))) return;
            const keep = list.filter((_, i) => !view.sel.has(i));
            if (view.tab === 'terms') b.glossary = keep; else b.voices = keep;
            clearSel(); save(); await render(); return;
        }
        if (t.dataset.delall !== undefined) {
            if (!list.length || !(await ask(`${what} ${list.length}개를 모두 지울까요? 되돌릴 수 없어요.`))) return;
            if (view.tab === 'terms') b.glossary = []; else b.voices = [];
            clearSel(); save(); await render(); return;
        }
        // Adding, deleting one row or merging moves the rows: start the selection over.
        if (t.dataset.add || t.dataset.del || t.dataset.compact !== undefined) clearSel();
        if (t.dataset.add === 'voice') b.voices.unshift({ name: '', aliases: '', style: '', words: '' });
        else if (t.dataset.add === 'term') { view.filter = ''; b.glossary.unshift({ src: '', dst: '' }); }
        else if (t.dataset.del === 'voice') b.voices.splice(Number(t.dataset.i), 1);
        else if (t.dataset.del === 'term') b.glossary.splice(Number(t.dataset.i), 1);
        else if (t.dataset.scanReset !== undefined) { s.scanPrompt = ''; view.scanOpen = true; }
        else if (t.dataset.compact !== undefined) {
            const { glossary, merged } = compactGlossary(b.glossary);
            b.glossary = glossary;
            toastr.info(merged ? `${merged}줄을 합쳤어요.` : '합칠 줄이 없어요.', 'Prism');
        }
        else if (t.matches('.pz-go')) {
            view.busy = true; await render();
            const ok = await runScan();
            view.busy = false;
            if (ok) view.tab = 'voices';
        } else return;
        save();
        await render();
    });

    await render();
    await new c.Popup(root, c.POPUP_TYPE.TEXT, '', { okButton: '닫기', wide: true, large: true, allowVerticalScrolling: true, leftAlign: true }).show();
    const b = getBook();
    if (b) {
        b.voices = b.voices.filter(v => v.name.trim() || v.style.trim());
        b.glossary = b.glossary.filter(g => g.src.trim() || g.dst.trim());
        save();
    }
    refreshPanel();
}

function exportBook() {
    const book = getBook();
    if (!book || (!book.voices.length && !book.glossary.length)) { toastr.info('내보낼 항목이 없어요.', 'Prism'); return; }
    const data = {
        format: 'prism-book', version: 1, name: book.name, exportedAt: new Date().toISOString(),
        voices: book.voices.filter(v => v.name?.trim()).map(v => ({ name: v.name.trim(), aliases: v.aliases || '', style: v.style || '', words: v.words || '' })),
        glossary: book.glossary.filter(g => g.src?.trim() && g.dst?.trim()).map(g => ({ src: g.src.trim(), dst: g.dst.trim() })),
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `prism-book-${(book.name || 'book').replace(/[\\/:*?"<>|]+/g, '_')}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function parseBookFile(text) {
    const d = JSON.parse(String(text).replace(/^﻿/, ''));
    const str = (x, max = 4000) => (typeof x === 'string' ? x.slice(0, max) : '');
    let voices, glossary;
    if (d?.format === 'prism-book') { voices = d.voices; glossary = d.glossary; }
    else if (d?.format === 'interpres-book') { voices = (d.voiceCards || []).map(v => ({ name: v.name, style: v.style })); glossary = d.glossary; }
    else throw new Error('Prism(또는 Interpres) 말투·용어 파일이 아니에요.');
    if (!Array.isArray(voices ?? []) || !Array.isArray(glossary ?? [])) throw new Error('파일 형식이 잘못되었어요.');
    return {
        voices: (voices || []).slice(0, 2000).map(v => ({ name: str(v?.name, 200), aliases: str(v?.aliases, 1000), style: str(v?.style), words: str(v?.words, 1000) })),
        glossary: (glossary || []).slice(0, 20000).map(g => ({ src: str(g?.src, 500), dst: str(g?.dst, 500) })),
    };
}

async function importBook(file) {
    if (!file) return;
    if (!bookOwner()) { toastr.info('캐릭터 채팅에서 가져올 수 있어요.', 'Prism'); return; }
    if (file.size > 5 * 1024 * 1024) { toastr.error('5MB 이하 파일만 가져올 수 있어요.', 'Prism'); return; }
    try {
        const data = parseBookFile(await file.text());
        const c = ctx();
        const r = await c.Popup.show.confirm('같은 항목이 이미 있으면?', '파일 내용으로 <b>갱신</b>할까요?<br><small>“새 항목만”을 누르면 기존 항목은 그대로 둬요.</small>', { okButton: '갱신', cancelButton: '새 항목만' });
        if (r === null || r === undefined) return;
        const { added, updated } = mergeBook(getBook(true), data, r === c.POPUP_RESULT.AFFIRMATIVE);
        save();
        refreshPanel();
        toastr.success(`추가 ${added}개 · 갱신 ${updated}개`, '가져오기 완료');
    } catch (e) {
        toastr.error(String(e.message || e), '가져오기 실패');
    }
}
