// Settings drawer and the prompt preview. The voice & glossary manager is in book.js.

import { LANGS, LANG_LABEL, NUANCE, PROMPT_VARS, lintPrompt, TASK_RULES, formatRules, NOTES_RULES, CLASSIC_RULES, buildUser, pairKey, promptSource } from '../lib/prompt.js';
import { segmentize, tidy } from '../lib/segment.js';
import { isInLanguage } from '../lib/lang.js';
import { callModel, listProfiles } from '../lib/api.js';
import { cacheCount, cacheClear } from '../lib/cache.js';
import { ctx, S, save, esc, hooks, bookOwner, getBook, buildMessages, forEachExtra, storageStats, isOurs, chatAuto, setChatAuto, inChat, autoOn } from './core.js';
import { refreshButtons, decorateAll, rerender, translateChat } from './chat.js';
import { openBook, exportBook, importBook } from './book.js';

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
        ${tog('autoTranslate', 'AI 응답 자동 번역', '모든 채팅방의 기본값이에요')}
        <div class="pz-chat-auto" id="pz_chat_auto">
          <div class="pz-sub">이 채팅방</div>
          <div class="pz-seg">${[['', '기본값 따르기'], ['on', '자동 번역'], ['off', '자동 번역 안 함']].map(([v, label]) => `
            <label><input type="radio" name="pz_chat_auto" value="${v}" data-chat-auto><span>${label}</span></label>`).join('')}</div>
          <div class="pz-note" id="pz_chat_auto_note"></div>
        </div>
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
        ${tog('polish', '다듬기 단계 <em class="pz-exp">실험</em>', '번역 뒤 원문과 초벌을 한 번 더 보내서 번역투나 어색한 줄만 고쳐요. 요청이 두 번이라 느리고 토큰이 더 들어요. 초벌은 이전 번역본으로 남아서 번역본 모아보기에서 비교하고 문단마다 고를 수 있어요')}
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
        ${tog('learnEdits', '손수정한 줄을 예시로 모아 함께 보내기', '내가 직접 고친 줄만 모아요. 번역할 때 이번 메시지와 비슷한 예시를 몇 줄 골라 보내서 내 말투 취향을 따르게 해요')}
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
        <div class="pz-sub">AI가 골라 합칠 때 기준</div>
        ${seg('mergePrefer', 'pz_mprefer', [['', '정하지 않음'], ['natural', '자연스러운 쪽'], ['literal', '원문에 가까운 쪽']])}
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
        lang: `${story} → ${view} · ${autoOn() ? '자동' : '수동'}${chatAuto() !== null ? ' (이 채팅방)' : ''}`,
        style: `${NUANCE[s.nuance]?.label || ''}${s.contextOn ? ` · 앞 ${s.contextCount}개 참고` : ''}${s.notes !== false ? ' · 역주' : ''}`,
        read: s.tapOriginal ? { below: '아래에 펼치기', bubble: '말풍선', replace: '문단 바꾸기' }[s.origMode] : '문단 탭 꺼짐',
        buttons: s.btnPlace === 'bar' ? '바로 보이게' : '… 메뉴 안',
        model: ROUTE[s.apiMode],
        prompt: s.promptMode === 'preset' ? '프리셋 포함' : '번역 프롬프트만',
        book: (() => { const b = getBook(); return b ? `말투 ${b.voices.length} · 용어 ${b.glossary.length} · 예시 ${b.examples.length}` : '캐릭터 채팅에서 사용'; })(),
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

/** Show this chat's own auto-translation choice. */
function syncChatAuto() {
    const own = chatAuto();
    const open = inChat();
    const v = own === true ? 'on' : own === false ? 'off' : '';
    $('#pz_chat_auto input[data-chat-auto]').each(function () { this.checked = this.value === v; this.disabled = !open; });
    $('#pz_chat_auto').toggleClass('pz-disabled', !open);
    $('#pz_chat_auto_note').text(!open ? '채팅방을 열면 고를 수 있어요.'
        : own === false ? '이 채팅방에서는 새 메시지도, 수정한 메시지도 저절로 번역하지 않아요. 번역 버튼으로는 번역돼요.'
            : own === true ? '이 채팅방에서는 기본값과 상관없이 AI 응답을 자동 번역해요.'
                : `지금은 기본값을 따라 ${S().autoTranslate ? '자동 번역해요' : '자동 번역하지 않아요'}. 이 채팅방에만 따로 정할 수 있어요.`);
}

export function refreshPanel() {
    syncChatAuto();
    const owner = bookOwner();
    const b = getBook();
    $('#pz_owner').html(owner
        ? `<b>${esc(owner.name)}</b> <small>말투 ${b?.voices.length || 0} · 용어 ${b?.glossary.length || 0} · 예시 ${b?.examples.length || 0} — 이 캐릭터의 모든 채팅에서 함께 써요</small>`
        : '<small>캐릭터 채팅을 열면 관리할 수 있어요.</small>');
    derived();
    // The storage numbers read the line cache from the browser's database: only when shown.
    if ($('#pz_settings details.pz-card[data-card="store"]').prop('open')) refreshStore();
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
        if (k === 'autoTranslate') syncChatAuto();
        if (k === 'notePlace') ctx().chat.forEach((m, i) => { if (isOurs(m) && $(`#chat .mes[mesid="${i}"]`).length) rerender(i); });
    });
    root.on('change', 'input[data-chat-auto]', function () {
        if (!this.checked) return;
        setChatAuto(this.value === 'on' ? true : this.value === 'off' ? false : null);
        syncChatAuto();
        derived();
    });
    hooks.onChatAuto = () => { syncChatAuto(); derived(); };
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

    $('#pz_book_open').on('click', () => openBook(refreshPanel));
    $('#pz_export').on('click', exportBook);
    $('#pz_import').on('click', () => $('#pz_import_file').trigger('click'));
    $('#pz_import_file').on('change', function () { importBook(this.files?.[0], refreshPanel); this.value = ''; });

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
