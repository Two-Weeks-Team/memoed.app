/** Question language and UI language for the Chrome surfaces (extension side
 * panel and the cloud page). The run locale comes from the question text, never
 * from Chrome's UI language: an English question on a Korean Chrome still takes
 * the on-device route, and a Korean question on an English Chrome is a Korean
 * run. The UI language only picks the strings below. */
export type Language = 'en' | 'ko';

// Rule: any Hangul character (Jamo, Compatibility Jamo, Jamo Extended-A/B, Syllables) makes a Korean
// question; everything else is English. Chrome's Prompt API takes English only here, so a Korean question
// runs on the device through Chrome's Translator (translate-goal.ts) or, with consent, in the cloud.
const HANGUL = /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-힯ힰ-퟿]/u;

export function questionLocale(question: string): Language {
  return HANGUL.test(question) ? 'ko' : 'en';
}

export function uiLanguage(tag: string | undefined): Language {
  return typeof tag === 'string' && tag.toLowerCase().startsWith('ko') ? 'ko' : 'en';
}

type Text = { en: string; ko: string };
const t = (en: string, ko: string): Text => ({ en, ko });

export const uiText = {
  // Side panel: library.
  panelTitle: t('Memoed · Saved reading', 'Memoed · 저장한 읽기 자료'),
  libraryHeading: t('Saved reading', '저장한 읽기 자료'),
  readingDistinction: t('Reading references are kept separately from confirmed visits.', '읽기 참고 자료는 확인된 방문 기록과 따로 보관됩니다.'),
  saveSelection: t('Save selection', '선택 영역 저장'),
  empty: t('Select a passage and choose Save to Memoed.', '구절을 선택한 뒤 Memoed에 저장을 누르세요.'),
  openWorkspace: t('Open in workspace', '워크스페이스에서 열기'),
  workspace_opened: t('Saved reading opened in Memoed workspace.', '저장한 읽기 자료를 Memoed 워크스페이스에서 열었어요.'),
  openOriginal: t('Open original', '원문 열기'),
  locatePassage: t('Locate passage', '구절 위치 찾기'),
  askAboutPassage: t('Ask about passage', '이 구절에 대해 묻기'),
  remove: t('Remove', '삭제'),
  // Side panel: question.
  questionHeading: t('Ask about your reading', '읽은 자료에 대해 묻기'),
  currentPage: t('Current page', '현재 페이지'),
  useCurrentPage: t('Use current page', '현재 페이지 사용'),
  questionLabel: t('Question or keywords', '질문 또는 키워드'),
  findEvidence: t('Find evidence', '근거 찾기'),
  findingEvidence: t('Finding evidence…', '근거를 찾는 중…'),
  matchingEvidence: t('Matching reading evidence', '일치하는 읽기 근거'),
  noExactMatch: t('No exact reading match.', '정확히 일치하는 읽기 자료가 없습니다.'),
  readingReference: t('Reading reference', '읽기 참고 자료'),
  reviewForCompanion: t('Review the reading for Companion', '보낼 읽기 자료 확인'),
  openCompanion: t('Open companion for an on-device answer', '기기 내 답변을 위해 Companion 열기'),
  koreanLocalNote: t('On-device answers support English in this submission. For a Korean question, choose the cloud option and review its consent first.',
    '이번 출품판의 기기 내 답변은 영어를 지원합니다. 한국어 질문은 클라우드 옵션을 선택하고 전송 동의를 먼저 확인하세요.'),
  translationUnavailable: t('On-device translation for Korean is not available in this Chrome yet.', '이 Chrome에서는 아직 한국어 기기 내 번역을 쓸 수 없습니다.'),
  askCloud: t('Ask Gemini in the cloud instead…', '대신 클라우드의 Gemini에 묻기…'),
  cloudConsentBody: t('With consent, Firebase AI Logic may send this question and reading to the cloud once to count tokens, even when the answer is generated on this device. If needed, it may also send them to Google\'s Gemini to generate an answer. Memoed\'s server permits each step without receiving the text. Only continue with material you can share.',
    '동의하면 기기에서 답하더라도 Firebase AI Logic이 토큰 측정을 위해 질문과 읽기 자료를 클라우드로 한 번 보낼 수 있습니다. 답변 생성이 필요하면 클라우드의 Gemini에도 보낼 수 있습니다. Memoed 서버는 각 단계를 허가하지만 본문은 받지 않습니다. 공유해도 되는 자료만 사용하세요.'),
  cloudAgree: t('Send this question and reading to the cloud', '이 질문과 읽기 자료를 클라우드로 보내기'),
  cloudContinue: t('Continue to the cloud page', '클라우드 페이지로 계속'),
  cloudDecline: t('Not now', '지금은 안 함'),
  stopQuestion: t('Stop question', '질문 중지'),
  // Side panel: statuses.
  saved: t('Saved to Memoed.', 'Memoed에 저장했습니다.'),
  already_saved: t('Already saved in Memoed.', '이미 Memoed에 저장되어 있습니다.'),
  no_selection: t('Select a short passage within one paragraph.', '한 문단 안의 짧은 구절을 선택하세요.'),
  permission: t('Click the Memoed toolbar button on an ordinary web page to grant access.', '일반 웹 페이지에서 Memoed 도구 모음 버튼을 눌러 접근을 허용하세요.'),
  changed: t('The page changed. Select the passage or ask again.', '페이지가 바뀌었습니다. 구절을 다시 선택하거나 다시 질문하세요.'),
  no_page_text: t('No readable article text was available on this page.', '이 페이지에는 읽을 수 있는 본문이 없습니다.'),
  invalid_question: t('Enter a shorter question.', '더 짧은 질문을 입력하세요.'),
  reading_missing: t('This saved reading is no longer available.', '이 저장 자료를 더 이상 사용할 수 없습니다.'),
  removed: t('Reading removed.', '자료를 삭제했습니다.'),
  found: t('Original passage highlighted.', '원문 구절을 강조했습니다.'),
  opened: t('Original page opened. Click the Memoed toolbar button, then Locate passage.', '원문 페이지를 열었습니다. Memoed 도구 모음 버튼을 누른 뒤 구절 위치 찾기를 누르세요.'),
  wrong_page: t('Open the saved URL before locating the passage.', '구절 위치를 찾기 전에 저장한 URL을 여세요.'),
  missing: t('The saved passage or its context changed. Your saved copy is still available.', '저장한 구절이나 주변 내용이 바뀌었습니다. 저장한 사본은 그대로 있습니다.'),
  ambiguous: t('Multiple passages match. Memoed left the page unhighlighted.', '일치하는 구절이 여러 개라 강조하지 않았습니다.'),
  failed: t('Memoed could not finish this action.', 'Memoed가 이 작업을 끝내지 못했습니다.'),
  // Side panel: answers.
  waitingCompanion: t('Waiting for you to continue in the companion…', 'Companion에서 계속하기를 기다리는 중…'),
  questionStopped: t('Question stopped.', '질문을 중지했습니다.'),
  companionClosed: t('Companion closed. Your reading evidence is still here.', 'Companion이 닫혔습니다. 읽기 근거는 그대로 있습니다.'),
  companionTimeout: t('Companion did not finish in time.', 'Companion이 제한 시간 안에 끝나지 않았습니다.'),
  languageUnavailable: t('On-device answering is unavailable for this language.', '이 언어에서는 기기 내 답변을 쓸 수 없습니다.'),
  readinessUnavailable: t('Chrome’s on-device model is still unavailable.', 'Chrome의 기기 내 모델을 아직 쓸 수 없습니다.'),
  localUnavailable: t('On-device answer unavailable. Your reading evidence is still here.', '기기 내 답변을 받을 수 없습니다. 읽기 근거는 그대로 있습니다.'),
  companionOpenFailed: t('Chrome could not open the companion. Your reading evidence is still here.', 'Chrome이 Companion을 열지 못했습니다. 읽기 근거는 그대로 있습니다.'),
  cloudDeclined: t('Nothing was sent to the cloud. Your reading evidence is still here.', '클라우드로 아무것도 보내지 않았습니다. 읽기 근거는 그대로 있습니다.'),
  cloudWaiting: t('Review and send the question on the cloud page…', '클라우드 페이지에서 질문을 확인하고 보내세요…'),
  cloudWithdrawnPanel: t('Cloud consent withdrawn. Your reading evidence is still here.', '클라우드 동의를 철회했습니다. 읽기 근거는 그대로 있습니다.'),
  cloudClosed: t('Cloud page closed. Your reading evidence is still here.', '클라우드 페이지가 닫혔습니다. 읽기 근거는 그대로 있습니다.'),
  cloudTimeout: t('The cloud page did not finish in time.', '클라우드 페이지가 제한 시간 안에 끝나지 않았습니다.'),
  cloudDeniedPanel: t('Memoed did not permit this cloud question. Your reading evidence is still here.', 'Memoed가 이 클라우드 질문을 허가하지 않았습니다. 읽기 근거는 그대로 있습니다.'),
  cloudUnavailablePanel: t('Cloud answer unavailable. Your reading evidence is still here.', '클라우드 답변을 받을 수 없습니다. 읽기 근거는 그대로 있습니다.'),
  cloudOpenFailed: t('Chrome could not open the cloud page. Your reading evidence is still here.', 'Chrome이 클라우드 페이지를 열지 못했습니다. 읽기 근거는 그대로 있습니다.'),
  // Cloud page.
  cloudTitle: t('Memoed cloud question', 'Memoed 클라우드 질문'),
  cloudHeading: t('Ask Gemini in the cloud', '클라우드의 Gemini에 묻기'),
  checkingBrowser: t('Checking this browser.', '이 브라우저를 확인하는 중입니다.'),
  extensionRequired: t('Install Memoed in this Chrome profile to continue.', '계속하려면 이 Chrome 프로필에 Memoed를 설치하세요.'),
  quota_unavailable: t('Cloud capacity is unavailable. Try again later.', '클라우드 사용 한도를 사용할 수 없습니다. 나중에 다시 시도하세요.'),
  extension_required: t('Install Memoed in this Chrome profile to continue.', '계속하려면 이 Chrome 프로필에 Memoed를 설치하세요.'),
  deviceModelPrepare: t('Prepare English on-device model', '영어 기기 내 모델 준비'),
  deviceModelPreparing: t('Preparing the on-device model…', '기기 내 모델을 준비하는 중…'),
  deviceModelReady: t('The English on-device model is ready.', '영어 기기 내 모델이 준비되었습니다.'),
  deviceModelUnavailable: t('The on-device model could not be prepared in this browser. No question was sent.',
    '이 브라우저에서 기기 내 모델을 준비하지 못했습니다. 질문은 보내지 않았습니다.'),
  cloudConsentText: t('With your consent, Firebase AI Logic may send this question and reading to the cloud once to count tokens, even when the answer is generated on this device. It may also send them to Gemini in the cloud to generate the answer. Memoed\'s server records the permit, not the text. Only use readings you are allowed to share.',
    '동의하면 기기에서 답하더라도 Firebase AI Logic이 토큰 측정을 위해 질문과 읽기 자료를 클라우드로 한 번 보낼 수 있습니다. 답변 생성이 필요하면 클라우드의 Gemini에도 보낼 수 있습니다. Memoed 서버는 허가 기록만 남기고 본문은 남기지 않습니다. 공유해도 되는 자료만 사용하세요.'),
  cloudConsentLabel: t('I agree to send this question and reading to the cloud.', '이 질문과 읽기 자료를 클라우드로 보내는 데 동의합니다.'),
  cloudSend: t('Sign in and send to Gemini', '로그인하고 Gemini로 보내기'),
  // Cloud page: hybrid route (D-21).
  hybridLabel: t('Answer on this device first (Gemini Nano), and use the cloud only if it is not ready',
    '먼저 이 기기(Gemini Nano)에서 답하고, 준비되지 않았을 때만 클라우드 사용'),
  hybridText: t('With this on, Firebase AI Logic answers with Chrome\'s on-device model when it is available and with Gemini in the cloud when it is not. The question and reading are still sent to Firebase once to count tokens, so this also needs the consent above.',
    '이 옵션을 켜면 Firebase AI Logic이 Chrome의 기기 내 모델을 쓸 수 있을 때는 그 모델로, 쓸 수 없을 때는 클라우드의 Gemini로 답합니다. 토큰 수를 세기 위해 질문과 읽기 자료를 Firebase로 한 번 보내므로 위의 동의가 필요합니다.'),
  answeredOnDevice: t('Answered on this device (Gemini Nano via Firebase AI Logic).', '이 기기에서 답했습니다(Firebase AI Logic의 Gemini Nano).'),
  answeredInCloud: t('Answered in the cloud (Gemini via Firebase AI Logic).', '클라우드에서 답했습니다(Firebase AI Logic의 Gemini).'),
  answeredInCloudNotReady: t('The on-device model was not ready, so Gemini in the cloud answered.', '기기 내 모델이 준비되지 않아 클라우드의 Gemini가 답했습니다.'),
  cloudWithdraw: t('Withdraw consent', '동의 철회'),
  answered: t('Answer returned to Memoed.', '답변을 Memoed로 돌려보냈습니다.'),
  cancelled: t('Question stopped.', '질문을 중지했습니다.'),
  consent_withdrawn: t('Consent withdrawn. Nothing more was sent.', '동의를 철회했습니다. 더 이상 아무것도 보내지 않았습니다.'),
  consent_required: t('Consent is required before anything is sent.', '보내기 전에 동의가 필요합니다.'),
  sign_in_required: t('Sign-in did not finish. Nothing was sent to Gemini.', '로그인이 끝나지 않았습니다. Gemini로 아무것도 보내지 않았습니다.'),
  app_check_unavailable: t('This browser could not be verified. Nothing was sent to Gemini.', '이 브라우저를 확인하지 못했습니다. Gemini로 아무것도 보내지 않았습니다.'),
  enrollment_failed: t('This browser could not be registered with Memoed.', '이 브라우저를 Memoed에 등록하지 못했습니다.'),
  authority_denied: t('Memoed did not permit this cloud question.', 'Memoed가 이 클라우드 질문을 허가하지 않았습니다.'),
  offer_timeout: t('No question arrived from Memoed.', 'Memoed에서 질문이 오지 않았습니다.'),
  notConfigured: t('The cloud route is not configured in this build.', '이 빌드에는 클라우드 경로가 설정되어 있지 않습니다.'),
  waitingMemoed: t('Waiting for Memoed.', 'Memoed를 기다리는 중입니다.'),
  reviewDecide: t('Review what will be sent, then decide.', '보낼 내용을 확인한 뒤 결정하세요.'),
  questionEnded: t('This question ended.', '이 질문은 끝났습니다.'),
  companionChromeGuide: t('Chrome guide', 'Chrome 사용 안내'),
  companionQuestion: t('Question', '질문'),
  companionSavedReading: t('Saved reading', '저장한 읽기 자료'),
  companionAccount: t('Google account', 'Google 계정'),
  cloudUnavailable: t('Cloud answer unavailable.', '클라우드 답변을 받을 수 없습니다.'),
  sending: t('Sending to Gemini…', 'Gemini로 보내는 중…'),
  openFromMemoed: t('Open this page from Memoed in Chrome.', 'Chrome의 Memoed에서 이 페이지를 여세요.'),
  cloudFailed: t('Cloud question failed.', '클라우드 질문에 실패했습니다.'),
  accountIntro: t('You can sign in with Google here ahead of a cloud question. Signing in sends no question or reading.',
    '클라우드 질문 전에 여기서 Google 계정으로 미리 로그인할 수 있습니다. 로그인은 질문이나 읽기 자료를 보내지 않습니다.'),
  accountSignIn: t('Sign in with Google', 'Google 계정으로 로그인'),
  accountSignOut: t('Sign out', '로그아웃'),
  accountSignedIn: t('Signed in. Cloud questions from Memoed will use this account.', '로그인했습니다. Memoed의 클라우드 질문은 이 계정을 사용합니다.'),
  accountSignedOut: t('Not signed in.', '로그인하지 않았습니다.'),
} satisfies Record<string, Text>;

export type TextKey = keyof typeof uiText;

export function text(key: TextKey, language: Language): string {
  return uiText[key][language];
}

/** Sets the text of every `[data-i18n]` element whose key is known. */
export function localizeTree(root: { querySelectorAll(selector: string): Iterable<{ dataset: Record<string, string | undefined>; textContent: string | null }> },
  language: Language) {
  for (const node of root.querySelectorAll('[data-i18n]')) {
    const key = node.dataset.i18n;
    if (key && Object.hasOwn(uiText, key)) node.textContent = uiText[key as TextKey][language];
  }
}
