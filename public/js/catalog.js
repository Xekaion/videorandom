/* Scanned videos and persisted analysis records. Connections are remembered by this PC's server. */
(() => {
  'use strict';

  const PAGE_SIZE = 40;
  const MAX_BATCH = 1000;
  const SORT_STORAGE_KEY = 'video_catalog_sort';
  const catalogSort = window.videoCatalogSort;
  const taskLabel = job => job?.operation === 'translation-only' ? '자막 번역' : job?.source === 'repair' ? '복구' : '분석';
  const verifiedPartialSources = new WeakMap();
  const lineageRecords = new WeakSet();
  const library = { revision: -1, filter: 'all', folders: [], hiddenIds: new Set(), hiddenPaths: new Set(),
    folderByPath: new Map(), trashCount: 0, trashPage: 0, trashRequest: 0, navKey: '', busy: false, action: null };
  const state = {
    scanned: [], records: new Map(), recordLineage: new Map(), selected: new Set(), filtered: [], page: 0, detailLoading: false, transcriptLimit: 200,
    config: null, job: null, jobReceivedAt: 0, jobConnectionError: '', pollTimer: null, starting: false, exporting: false, interruptedJobs: [], jobRecoveryError: '',
    pendingRequest: null, requestFailure: null, jobTargets: { id: '', keys: new Set() }, detailActivityPath: '',
    refreshing: false, detailId: null, detailPath: '', detailRequest: 0, saving: false, subtitleDownloading: false, subtitleFolderSaving: false, hasModePreference: false,
    hostBusy: false, remoteChecking: false, connectionForgetting: false, connection: null, connectionRevision: 0, connectionVersion: 0, connectionCodeOrigin: '',
    autoPick: null, queue: null, queueBusy: false, queuePolling: false, queueLoadError: false, queueUnsupported: false, queueRenderKey: '', queueIssueDetails: new Map(), queueIssuesBusy: false, queueIssueAction: '', queueIssueRevision: 0, queueRevision: 0, autoTimer: null, autoSettingsTimer: null, settingsRevision: 0, noticeRevision: 0, fastSave: null, fastNoticeRevision: null,
    autoPolling: false, autoBusy: false, autoResuming: false, autoResumeError: '', autoTransportError: false, settingsReady: false, settingsTouched: false, settingsFields: new Set(),
    resultsReady: false, autoSavedCount: null, autoResultsLoading: false, autoResultsWanted: null,
    winnerPath: '', winnerRequest: 0, winnerStatus: '', winnerError: '', speechInfo: { jobId: '', fileKey: '', metadata: null }, recoveryChecks: new Set()
  };
  const $ = id => document.getElementById(id);
  const pathKey = path => String(path || '').replace(/\//g, '\\').toLowerCase();
  function savedRemoteOrigin(value) {
    if (typeof value !== 'string') return '';
    const address = value.trim();
    if (address.length > 2048 || /[\r\n]/.test(address)) return '';
    try {
      const parsed = new URL(address);
      const privateAddress = /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)\d/.test(parsed.hostname);
      if (parsed.protocol !== 'http:' || !privateAddress || parsed.username || parsed.password || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname)) return '';
      return parsed.origin;
    } catch (_) { return ''; }
  }
  function rememberedCode() {
    const address = savedRemoteOrigin($('catalogRemoteUrl').value);
    return address && address === state.connection?.remoteUrl ? state.connection.connectionCode : '';
  }
  function currentConnectionCode() {
    const entered = $('catalogConnectionCode').value.trim();
    const origin = savedRemoteOrigin($('catalogRemoteUrl').value);
    if (entered && entered === state.connection?.connectionCode && origin !== state.connection.remoteUrl && (!origin || state.connectionCodeOrigin !== origin)) return '';
    return entered || rememberedCode() || '';
  }
  function applyConnection(value) {
    const remoteUrl = savedRemoteOrigin(value?.remoteUrl);
    const connectionCode = typeof value?.connectionCode === 'string' ? value.connectionCode.trim() : '';
    state.connection = remoteUrl && connectionCode ? { remoteUrl, connectionCode } : null;
    state.connectionVersion++;
    renderConnection();
  }
  function renderConnection() {
    const connection = state.connection;
    const matches = connection && savedRemoteOrigin($('catalogRemoteUrl').value) === connection.remoteUrl
      && (!$('catalogConnectionCode').value.trim() || $('catalogConnectionCode').value.trim() === connection.connectionCode);
    $('catalogConnectionForget').classList.toggle('hidden', !connection);
    $('catalogConnectionForget').disabled = state.connectionForgetting || state.remoteChecking;
    $('catalogConnectionSaved').textContent = connection
      ? matches ? '이 PC에 연결 정보 저장됨 · 프로그램을 업데이트해도 자동으로 다시 사용합니다.' : '다른 연결 정보가 이 PC에 저장되어 있습니다. 연결 확인에 성공하면 현재 입력값으로 바뀝니다.'
      : '연결 확인에 성공하면 이 PC에 저장하여 다음 실행과 업데이트에도 사용합니다.';
  }
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = String(text);
    return element;
  };
  const labels = record => Array.isArray(record?.labels) ? record.labels.map(String) : [];
  const frames = record => Array.isArray(record?.frames) ? record.frames : [];
  const recordFor = file => state.records.get(pathKey(file.path));
  const frameUrl = (record, frame) => `/api/analysis/frames/${encodeURIComponent(record.id)}/${encodeURIComponent(frame.filename)}`;
  const isActive = job => job && ['running', 'cancelling', 'queued'].includes(job.status);
  const speechFileKey = job => String(job?.currentFilePath || job?.currentFile || '');
  function rememberSpeechInfo(job) {
    const fileKey = speechFileKey(job);
    if (state.speechInfo.jobId !== job.id || state.speechInfo.fileKey !== fileKey) state.speechInfo = { jobId: job.id, fileKey, metadata: null };
    const normalize = window.videoAnalysisProgress?.normalizeSpeechMetadata;
    if (!normalize) return;
    let actual = normalize(job.phaseProgress);
    const result = job.results?.find(record => job.currentFilePath && pathKey(record.path) === pathKey(job.currentFilePath))
      || (job.total === 1 ? job.results?.[0] : null);
    if (!isActive(job) && result?.transcriptionQuality) actual = { ...actual, ...normalize(result.transcriptionQuality) };
    if (Object.keys(actual).length) state.speechInfo.metadata = { ...state.speechInfo.metadata, ...actual };
  }
  function phaseTimingText(job) {
    const known = state.speechInfo;
    const metadata = known.jobId === job?.id && known.fileKey === speechFileKey(job) ? known.metadata : null;
    const receivedAge = state.job === job && state.jobReceivedAt ? Math.max(0, Date.now() - state.jobReceivedAt) / 1000 : 0;
    const phase = window.videoAnalysisProgress?.ageProgressDetails?.(job?.phaseProgress, receivedAge) || job?.phaseProgress;
    const details = phase ? { ...phase, ...metadata, ...window.videoAnalysisProgress?.normalizeSpeechMetadata(phase) } : null;
    if (isActive(job) && state.jobConnectionError) return '작업 상태 연결 확인 중';
    const timing = isActive(job) ? window.videoAnalysisProgress?.formatProgressDetails(details) || '' : '';
    if (timing) return timing;
    return metadata ? `음성 인식 사용 기록: ${window.videoAnalysisProgress.formatSpeechMetadata(metadata)}` : '';
  }
  const hasResult = record => record && (record.status !== 'failed' || frames(record).length > 0 || (record.transcriptCount ?? record.transcript?.length ?? 0) > 0);
  const hasSummary = record => !![record?.summary, record?.plot].some(value => typeof value === 'string' && value.trim());
  const transcriptLanguage = value => ['auto', 'ja', 'zh'].includes(value) ? value : 'auto';
  const subtitleQuality = value => ['accurate', 'turbo'].includes(value) ? value : 'fast';
  const healthFor = record => {
    if (record?.health?.code) return record.health;
    if (!record) return { code: 'pending', reason: '아직 분석하지 않았습니다.' };
    const code = record.status === 'failed' ? 'failed' : record.status === 'partial' ? 'partial'
      : hasSummary(record) ? 'ready' : record.analysisMode === 'local' ? 'extraction-only' : 'summary-missing';
    return { code, repairable: true, reason: ({ ready: '저장된 분석 결과를 사용할 수 있습니다.', 'extraction-only': '로컬 추출은 이미지와 원문 자막을 저장합니다. 자동 요약 방식으로 다시 분석하면 줄거리도 생성합니다.', 'summary-missing': '저장된 결과에 줄거리가 없습니다. 분석 설정과 오류 안내를 확인해 다시 분석하세요.', partial: '분석 일부가 완료되지 않았습니다. 아래 안내를 확인해 다시 분석하세요.', failed: record.error || '분석에 실패했습니다. 아래 안내를 확인해 다시 분석하세요.' })[code] };
  };
  const healthLabel = record => {
    const recovery = recoveryFor(record);
    if (recovery && !['complete', 'processing'].includes(recovery.category)) return recovery.label;
    const completion = healthFor(record).completion;
    if (completion?.subtitleSaveFailed) return completion.translationComplete ? '번역 완료 · 자막 파일 저장 실패' : '자막 파일 저장 실패';
    if (processedSubtitleGaps(record)) return subtitleCounts(record).pending > 0
      ? `전체 처리 완료 · 자막 ${subtitleCounts(record).completed.toLocaleString()}/${subtitleCounts(record).total.toLocaleString()} · 확인 필요`
      : '전체 처리 완료 · 최종 번역 검수 확인 필요';
    if (record?.subtitleRepairStatus === 'failed' && subtitleCounts(record)?.complete) return '기존 한국어 자막 완료 · 최근 재번역 실패';
    if (translationNeedsRecovery(record)) return completion?.totalCues > 0
      ? `한국어 번역 ${completion.completedCues.toLocaleString()}/${completion.totalCues.toLocaleString()} · 확인 필요` : '한국어 자막 미번역 · 복구 필요';
    return completedTranslationRepair(record)?.label
      || (completion?.translationComplete && completion.sourceReviewRequired ? '한국어 번역 완료 · 원어 확인 필요' : '')
      || ({ ready: '정리 완료', 'extraction-only': '로컬 추출 · 자동 요약 전', 'summary-missing': '요약 실패 / 누락', partial: '일부 완료 · 복구 필요', failed: '분석 실패 · 복구 필요' })[healthFor(record).code] || '미분석';
  };
  const codexReady = () => !!(state.config?.providers?.codex?.available && state.config.providers.codex.loggedIn && state.config.providers?.speech?.available);
  const codexPolicyLabel = policy => policy && typeof policy.requestedModel === 'string'
    && /^gpt-[a-z0-9][a-z0-9.-]{0,79}$/.test(policy.requestedModel)
    && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(policy.reasoningEffort) && policy.serviceTier === 'standard'
    ? `${policy.requestedModel} · ${policy.reasoningEffort} · Standard` : '';

  function codexUnavailableReason() {
    const providers = state.config?.providers;
    if (!providers) return '분석 환경을 확인하고 있습니다. 결과 불러오기를 눌러 다시 확인할 수 있습니다.';
    if (!providers.codex?.available) return providers.codex?.error || '이 PC에 Codex를 설치해야 자동 요약을 사용할 수 있습니다.';
    if (!providers.codex.loggedIn) return providers.codex.error || '이 PC의 Codex에 ChatGPT 계정으로 로그인해야 자동 요약을 사용할 수 있습니다.';
    if (!providers.speech?.available) return providers.speech?.error || '이 PC의 로컬 음성 인식 도구가 준비되지 않았습니다.';
    return '';
  }

  function time(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return '시간 미상';
    const value = Math.max(0, Math.floor(Number(seconds)));
    const parts = [Math.floor(value / 3600), Math.floor(value % 3600 / 60), value % 60];
    return parts.map(value => String(value).padStart(2, '0')).join(':');
  }

  function subtitleTime(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return '시간 미상';
    const milliseconds = Math.round(Math.max(0, Number(seconds)) * 1000);
    return `${time(milliseconds / 1000)}.${String(milliseconds % 1000).padStart(3, '0')}`;
  }

  function subtitleCounts(record) {
    if (!record) return null;
    const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 50000;
    const completion = healthFor(record).completion;
    const sourceTotal = Array.isArray(record.transcript) ? record.transcript.length : record.transcriptCount;
    const total = validCount(sourceTotal) ? sourceTotal : validCount(completion?.totalCues) ? completion.totalCues : null;
    const matchingCompletion = total !== null && completion?.totalCues === total && validCount(completion.completedCues)
      && completion.completedCues <= total && completion.pendingCues === total - completion.completedCues;
    const compactCounts = record.catalogView === 'summary' && total !== null && validCount(record.subtitleTranslatedCount)
      && record.subtitleTranslatedCount <= total && typeof record.subtitleTranslationSourceFingerprint === 'string'
      && /^[a-f0-9]{64}$/i.test(record.subtitleTranslationSourceFingerprint);
    let completed = matchingCompletion ? completion.completedCues : compactCounts ? record.subtitleTranslatedCount : null;
    if (completed === null && hasTranslatedSubtitles(record)) completed = total;
    if (completed === null && partialTranslatedSubtitles(record).length) completed = record.subtitleTranslationPartial.length;
    const attempted = typeof record.subtitleTranslationAttempted === 'boolean' ? record.subtitleTranslationAttempted
      : Boolean(completion || completed > 0 || record.subtitleLanguage === 'ko' || Array.isArray(record.subtitleTranslation)
        || Array.isArray(record.subtitleTranslationPartial) || record.subtitleTranslationProgress || record.subtitleError || record.subtitleRepairStatus);
    if (completed === null && !attempted && total !== null) completed = 0;
    const explicitComplete = matchingCompletion ? completion.translationComplete
      : typeof record.subtitleTranslationComplete === 'boolean' ? record.subtitleTranslationComplete
        : typeof record.subtitleTranslationProgress?.translationComplete === 'boolean' ? record.subtitleTranslationProgress.translationComplete
          : hasTranslatedSubtitles(record) || !(record.subtitleError || ['failed', 'partial'].includes(record.subtitleRepairStatus));
    const complete = total > 0 && completed === total && explicitComplete === true;
    return { total, completed, attempted, complete, incomplete: attempted && !complete,
      pending: total !== null && completed !== null ? total - completed : null,
      sourceReviewRequired: matchingCompletion && completion.sourceReviewRequired === true,
      subtitleSaveFailed: completion?.subtitleSaveFailed === true || record.subtitleAutoSave?.status === 'failed' };
  }

  function translationNeedsRecovery(record) {
    const counts = subtitleCounts(record);
    if (counts?.complete) return false;
    if (counts?.incomplete && counts.completed !== null) return true;
    if (!record || hasTranslatedSubtitles(record)) return false;
    const total = record.transcript?.length ?? record.transcriptCount ?? 0;
    const progress = record.subtitleTranslationProgress;
    const validProgress = total > 0 && progress?.language === 'ko' && progress.totalCues === total
      && Number.isSafeInteger(progress.completedCues) && progress.completedCues >= 0 && progress.completedCues <= total;
    if (validProgress && progress.translationComplete === true && progress.completedCues === total) return false;
    if (counts?.incomplete) return true;
    return record.subtitleRepairStatus === 'failed' || record.subtitleRepairStatus === 'partial'
      || total > 0 && (!!record.subtitleError || validProgress && progress.completedCues < total);
  }

  function processedSubtitleGaps(record) {
    if (!record || record.status !== 'partial' || record.error || record.summaryError || record.subtitleError
        || record.subtitleRepairStatus === 'failed' || record.subtitleAutoSave?.status === 'failed'
        || record.analysisDiagnostic?.event === 'error' || record.analysisDiagnostic?.level === 'error'
        || record.subtitleDiagnostic?.code !== 'SUBTITLE_CUES_PENDING'
        || record.subtitleDiagnostic.event !== 'partial' || record.subtitleDiagnostic.level !== 'warning') return false;
    const counts = subtitleCounts(record), progress = record.subtitleTranslationProgress;
    if (!counts?.incomplete || counts.pending === null || counts.pending < 0 || counts.subtitleSaveFailed) return false;
    return record.catalogView === 'summary'
      ? record.subtitleProcessingComplete === true && record.subtitleProcessedCues === counts.total
      : progress?.processingComplete === true && progress.processedCues === counts.total
        && progress.totalCues === counts.total && progress.complete === false && progress.translationComplete === false;
  }

  function translationRepairLabel(record, showCount = false) {
    const counts = subtitleCounts(record);
    if (showCount && counts?.incomplete && counts.pending > 0) return `남은 ${counts.pending.toLocaleString()}구간 번역 복구`;
    return translationNeedsRecovery(record) ? '남은 한국어 자막 번역 계속' : '한국어 자막 번역만 복구';
  }

  function translationRepairMode(record) {
    let mode = $('catalogMode').value;
    const codex = state.config?.providers?.codex;
    if (mode === 'local') mode = record?.analysisMode === 'remote' ? 'remote'
      : codex?.available && codex.loggedIn ? 'codex' : state.connection?.remembered ? 'remote' : 'local';
    return mode;
  }

  function translationRepairUnavailable(record) {
    if (!state.config) return true;
    const mode = translationRepairMode(record), codex = state.config.providers?.codex;
    return !['codex', 'remote'].includes(mode) || mode === 'codex' && (!codex?.available || !codex.loggedIn);
  }

  function queuedRepairTarget(record) {
    const key = pathKey(record?.path);
    return key && state.queue?.pending?.find(file => pathKey(file.path) === key);
  }

  function repairUsesQueue() {
    return isActive(state.job) || (state.queue?.pending?.length || 0) > 0;
  }

  function repairTargetBusy(record) {
    if (!record || queuedRepairTarget(record)) return true;
    if (!isActive(state.job)) return false;
    const key = pathKey(record.path), job = state.job;
    return pathKey(job.currentFilePath) === key
      || job.source === 'repair' && pathKey(findRecord(job.repairOf)?.path) === key
      || state.jobTargets.id === job.id && state.jobTargets.keys.has(key)
      || state.queue?.currentBatch?.some(file => pathKey(file.path) === key);
  }

  function repairButtonDisabled(record, translation = false) {
    return state.starting || state.queueBusy || !state.config || repairTargetBusy(record)
      || repairUsesQueue() && state.queueUnsupported || translation && translationRepairUnavailable(record);
  }

  function repairButtonText(record, label, activity = fileActivity(record)) {
    if (activity?.active) return activity.label;
    const queued = queuedRepairTarget(record);
    if (queued) return queued.source === 'repair'
      ? queued.operation === 'translation-only' ? '자막 번역 복구 대기 중' : '복구 대기 중' : '분석 대기 중';
    return repairUsesQueue() ? `${label} · 대기 추가` : label;
  }

  function translationRepairTitle(record) {
    const count = record?.transcript?.length ?? record?.transcriptCount ?? 0;
    const pending = subtitleCounts(record)?.pending;
    const action = pending > 0 ? `검수된 번역을 보관하고 남은 ${pending.toLocaleString()}구간만 번역합니다.` : '한국어 번역만 복구합니다.';
    return `저장된 원문 ${count.toLocaleString()}구간과 시간을 그대로 사용합니다. ${action} 원문 구간 수는 늘어나지 않습니다. 원문 음성이 빠졌으면 원문부터 다시 분석을 선택하세요.`;
  }

  async function enqueueRepair(record, operation, options) {
    if (state.queueBusy || repairTargetBusy(record)) return;
    state.queueBusy = true;
    state.queueRevision++;
    const issueRevision = state.queueIssueRevision;
    render(); renderQueue();
    try {
      const result = await request('/api/analysis/queue/repair', jsonOptions('POST', { recordId: record.id, operation, options }));
      applyQueue(result, issueRevision);
      const label = operation === 'translation-only' ? '한국어 자막 번역 복구' : '영상 복구';
      const message = result.status === 'already-queued'
        ? `${record.name} · 이미 진행 또는 대기 중이어서 중복 추가하지 않았습니다.`
        : `${record.name} · ${label}를 대기열에 추가했습니다.${result.queue?.paused ? ' 대기열은 일시 중지 상태입니다. 대기 분석 재개를 누르면 차례대로 처리합니다.' : ' 앞선 작업이 끝나면 시작합니다.'}`;
      queueNotice(message); notice(message);
    } finally {
      state.queueBusy = false;
      render(); renderQueue();
      await refreshQueue();
    }
  }

  function primaryRecoveryAction(record) {
    if (!record) return null;
    const recovery = recoveryFor(record);
    if (recovery) return recovery.action ? { ...recovery.action, serverPlan: true,
      kind: ({ 'repair-subtitles': 'translation', 'reanalyze-source': 'analysis', 'save-subtitles': 'save' })[recovery.action.kind] || recovery.action.kind } : null;
    if (healthFor(record).repairable === false) return null;
    const counts = subtitleCounts(record);
    if (translationNeedsRecovery(record) && counts?.total > 0) return { kind: 'translation', label: translationRepairLabel(record, true) };
    if (counts?.subtitleSaveFailed && counts.completed > 0) return { kind: 'save', label: '자막 파일 다시 저장' };
    const missingSummary = !hasSummary(record) && record.analysisMode !== 'local';
    const analysisFailed = record.status === 'failed' || Boolean(record.error) && record.operation !== 'translation-only';
    if (missingSummary || analysisFailed || counts?.incomplete && !(counts.total > 0)) return {
      kind: 'analysis', label: counts?.total > 0 ? '줄거리·분석 복구' : '원문·분석 복구' };
    return null;
  }

  function renderDetailRecovery(record, activity) {
    const action = primaryRecoveryAction(record);
    const button = $('catalogDetailPrimaryRepair');
    button.classList.toggle('hidden', !action && !activity?.active);
    button.textContent = state.recoveryChecks.has(record?.id) ? '해결 방법 확인 중…' : action?.serverPlan && !['save', 'analysis', 'translation'].includes(action.kind) ? action.label
      : action?.kind === 'save' ? activity?.active ? activity.label : action.label
      : action ? repairButtonText(record, action.label, activity) : activity?.label || '';
    button.dataset.kind = action?.kind || '';
    button.disabled = state.detailLoading || recoveryActionDisabled(record, action);
  }

  function recoveryFor(record) {
    const plan = record?.recovery;
    if (!plan || plan.version !== 1 || typeof plan.code !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(plan.code)
        || !['category', 'label', 'reason', 'nextStep'].every(key => typeof plan[key] === 'string' && plan[key].length <= 2000)) return null;
    const actions = ['repair-subtitles', 'reanalyze-source', 'save-subtitles', 'check-connection', 'receive-server-result',
      'free-storage', 'open-settings', 'open-diagnostics'];
    const action = actions.includes(plan.action?.kind) && typeof plan.action.label === 'string' && plan.action.label.length <= 100
      ? { kind: plan.action.kind, label: plan.action.label } : null;
    return { version: 1, code: plan.code, category: plan.category, label: plan.label, reason: plan.reason,
      nextStep: plan.nextStep, automatic: plan.automatic === true, action };
  }

  function recoveryActionDisabled(record, action) {
    if (!record || !action || state.recoveryChecks.has(record.id)) return true;
    if (['open-settings', 'open-diagnostics'].includes(action.kind)) return false;
    if (['check-connection', 'receive-server-result', 'free-storage'].includes(action.kind)) return !state.config;
    if (action.kind === 'save') return state.starting || isActive(state.job) || !state.config || state.subtitleFolderSaving || state.subtitleDownloading;
    return repairButtonDisabled(record, action.kind === 'translation');
  }

  function recoveryGuidance(record, { includeReason = true, includeAction = false } = {}) {
    const recovery = recoveryFor(record);
    if (!recovery || ['complete', 'processing'].includes(recovery.category)) return null;
    const panel = make('div', 'catalog-recovery-guidance');
    const badge = make('small', `catalog-recovery-mode${recovery.automatic ? ' catalog-recovery-automatic' : ''}`,
      recovery.automatic ? '자동 복구 대기' : recovery.category === 'refusal' ? '자동 재요청 안 함' : '확인 후 조치');
    panel.append(badge);
    if (includeReason) {
      const reason = make('p', 'catalog-recovery-reason', recovery.reason);
      reason.title = recovery.reason; panel.append(reason);
    }
    const next = make('p', 'catalog-recovery-next', `조치: ${recovery.nextStep}`);
    next.title = recovery.nextStep;
    panel.append(next, make('small', 'catalog-recovery-code', recovery.code));
    if (includeAction) {
      const action = primaryRecoveryAction(record);
      if (action) panel.append(recoveryButton(record, action, 'btn-mini catalog-plan-action'));
    }
    return panel;
  }

  function recoveryButton(record, action, className = 'catalog-detail-link catalog-plan-action') {
    const button = make('button', className, state.recoveryChecks.has(record.id) ? '해결 방법 확인 중…'
      : ['analysis', 'translation'].includes(action.kind) ? repairButtonText(record, action.label) : action.label);
    button.type = 'button'; button.dataset.recoveryRecordId = String(record.id); button.dataset.recoveryKind = action.kind;
    button.disabled = recoveryActionDisabled(record, action);
    button.addEventListener('click', () => runRecoveryAction(record, action));
    return button;
  }

  function openRecoveryPanel(id, record) {
    if ($('catalogDetail').open) $('catalogDetail').close();
    const panel = $(id);
    if (!panel) return;
    panel.open = true;
    if (id === 'diagnosticsPanel') {
      const search = $('diagnosticsSearch');
      if (search) {
        search.value = String(record?.name || '').slice(0, 200);
        if (typeof Event === 'function' && typeof search.dispatchEvent === 'function') search.dispatchEvent(new Event('input', { bubbles: true }));
        search.focus();
      }
    } else panel.querySelector('summary')?.focus();
    panel.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  async function runRecoveryAction(record, action = primaryRecoveryAction(record)) {
    if (recoveryActionDisabled(record, action)) return;
    if (action.kind === 'analysis') return repairResult(record.id);
    if (action.kind === 'translation') return repairTranslation(record.id);
    if (action.kind === 'save') return saveSubtitlesInFolder(record.id);
    if (action.kind === 'open-settings') return openRecoveryPanel('catalogSettings', record);
    if (action.kind === 'open-diagnostics') return openRecoveryPanel('diagnosticsPanel', record);
    if (!['check-connection', 'receive-server-result', 'free-storage'].includes(action.kind)) return;
    state.recoveryChecks.add(record.id); render();
    try {
      const mode = $('catalogMode').value;
      if (!['local', 'codex', 'remote'].includes(mode)) throw new Error('분석 방식을 선택해 주세요.');
      const options = { mode, ...(mode === 'remote' ? remoteOptions() : {}) };
      if (['check-connection', 'receive-server-result'].includes(action.kind) && options.mode !== 'remote') {
        throw new Error('분석 서버로 보내기 방식을 선택하고 기존 서버 주소와 연결 코드를 확인해 주세요.');
      }
      const result = await request(`/api/analysis/results/${encodeURIComponent(record.id)}/recovery/check`, jsonOptions('POST', { options }));
      await refresh();
      if (result.queue) applyQueue(result.queue);
      if (result.job) trackJob(result.job, [record.path]);
      notice(result.message || '보관한 접수 기록과 현재 상태를 확인했습니다.');
      if (state.detailId === record.id && $('catalogDetail').open) $('catalogDetailRepairNote').textContent = result.message || detailRepairNote(findRecord(record.id) || record);
    } catch (error) {
      notice(`복구 상태 확인 실패 · ${error.message}`, true);
      if (state.detailId === record.id && $('catalogDetail').open) $('catalogDetailRepairNote').textContent = `복구 상태 확인 실패 · ${error.message}`;
      if (action.kind !== 'free-storage') openRecoveryPanel('catalogSettings', record);
    } finally { state.recoveryChecks.delete(record.id); render(); }
  }

  function subtitleCountPanel(record, activity) {
    const counts = subtitleCounts(record);
    const panel = make('div', `catalog-subtitle-counts${counts?.incomplete ? ' catalog-subtitle-incomplete' : counts?.complete ? ' catalog-subtitle-complete' : ''}`);
    const label = !record ? '분석 전' : counts.incomplete ? '미완료' : counts.complete ? '번역 완료' : '번역 전';
    panel.append(make('span', 'catalog-subtitle-count-label', `한국어 자막 · ${label}`));
    if (counts?.total > 0 && counts.completed !== null) {
      const amount = `${counts.completed.toLocaleString()} / ${counts.total.toLocaleString()}구간`;
      panel.append(make('strong', 'catalog-subtitle-count-value', amount));
      if (counts.attempted) {
        const progress = make('progress', 'catalog-subtitle-progress');
        progress.max = counts.total; progress.value = counts.completed;
        progress.setAttribute('aria-label', `저장된 한국어 자막 ${amount}`);
        panel.append(progress);
      }
      panel.append(make('span', 'catalog-subtitle-count-note', counts.incomplete
        ? counts.pending > 0 ? `미번역 ${counts.pending.toLocaleString()}구간` : '최종 검수 필요'
        : counts.complete ? '확보한 원문 대사 번역 완료' : '한국어 번역을 시작하지 않았습니다.'));
    } else panel.append(make('span', 'catalog-subtitle-count-note', !record ? '분석 후 구간 수를 표시합니다.'
      : counts.total > 0 ? `완료 개수 확인 필요 · 전체 ${counts.total.toLocaleString()}구간` : '원문 구간 확인 필요'));
    if (counts?.sourceReviewRequired) panel.append(make('span', 'catalog-subtitle-count-note', '원어 인식 확인 필요'));
    if (counts?.subtitleSaveFailed) panel.append(make('span', 'catalog-subtitle-save-error', '자막 파일 저장 실패'));
    if (activity?.active && record) panel.append(make('span', 'catalog-subtitle-count-note', '현재 작업 전 저장된 결과 기준'));
    return panel;
  }

  function completedTranslationRepair(record) {
    const completion = healthFor(record).completion;
    const normalTranslationDone = record?.operation !== 'translation-only' && record?.status === 'partial' && completion?.translationComplete;
    if (!normalTranslationDone && (record?.operation !== 'translation-only' || record.subtitleRepairStatus !== 'completed')) return null;
    const total = record.transcript?.length || 0;
    const translated = completion?.translationComplete || hasTranslatedSubtitles(record) || total > 0 && record.subtitleTranslationProgress?.translationComplete === true
      && partialTranslatedSubtitles(record).length === total;
    if (!translated) return null;
    const analysisNeedsCheck = !hasSummary(record) || ['failed', 'summary-missing'].includes(healthFor(record).code);
    const sourceNeedsCheck = completion ? completion.sourceReviewRequired
      : record.status !== 'completed' || record.transcriptionQuality?.complete === false || record.subtitleTranslationProgress?.sourceComplete === false;
    const remaining = analysisNeedsCheck ? '분석 확인 필요' : sourceNeedsCheck ? '원어 확인 필요' : '';
    return { active: false, tone: remaining ? 'partial' : 'ready',
      label: `한국어 번역 완료${remaining ? ` · ${remaining}` : ''}`,
      detail: `저장된 원문 대사의 한국어 번역은 모두 끝났습니다.${remaining ? ' 원래 분석과 원어 인식의 확인 사항은 별도로 유지됩니다.' : ' 저장된 한국어 자막을 사용할 수 있습니다.'}` };
  }

  function partialSourceIndexes(record) {
    const source = record?.transcript, partial = record?.subtitleTranslationPartial, progress = record?.subtitleTranslationProgress;
    if (!Array.isArray(source) || !Array.isArray(partial) || partial.length > source.length || source.length > 50000) return null;
    if (progress?.version === 1) return partial.map((_, index) => index);
    const indexes = progress?.cueIndexes;
    if (progress?.version !== 2 || !Array.isArray(indexes) || indexes.length !== partial.length
      || progress.translationComplete === true && partial.length !== source.length
      || indexes.some((index, offset) => !Number.isSafeInteger(index) || index < 0 || index >= source.length
        || offset > 0 && index <= indexes[offset - 1])) return null;
    return indexes;
  }

  function partialCuesMatchSource(record, indexes) {
    const source = record.transcript, partial = record.subtitleTranslationPartial;
    return partial.every((cue, offset) => {
      const original = source[indexes[offset]];
      return cue && typeof cue.text === 'string' && cue.text.trim() && cue.text.length <= 10000
        && Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.start >= 0 && cue.end > cue.start
        && cue.start === original?.start && cue.end === original?.end
        && (record.subtitleTranslationProgress.version === 2 ? cue.id === original?.id : cue.id === undefined || cue.id === original?.id);
    });
  }

  function detailRepairNote(record) {
    const recovery = recoveryFor(record);
    if (recovery) return `${recovery.reason}\n조치: ${recovery.nextStep}${recovery.automatic ? '\n자동 복구 대기 · 기존 작업을 보관하고 상태를 확인합니다.' : ''}\n진단 코드: ${recovery.code}`;
    const execution = subtitleExecutionNote(record);
    if (execution) return `${record.subtitleError || '한국어 번역이 중단되었습니다.'}\n${execution}\n저장된 원문과 검수된 번역은 보관합니다.`;
    const refusal = subtitleRefusalNote(record);
    if (refusal) return `${record.subtitleError || '한국어 번역이 중단되었습니다.'}\n${refusal}\n저장된 원문과 검수된 번역은 보관합니다.`;
    return translationNeedsRecovery(record)
      ? `${record.subtitleError || '한국어 번역이 완료되지 않았습니다.'} ‘남은 한국어 자막 번역 계속’으로 저장된 원문과 시간을 사용해 이어서 번역할 수 있습니다.`
      : completedTranslationRepair(record)?.detail || `${healthFor(record).reason} 현재 분석 설정으로 다시 분석하며 기존 결과는 보존합니다.`;
  }

  function subtitleRefusalNote(record) {
    const diagnostic = record?.subtitleDiagnostic;
    if (!diagnostic || !['PROVIDER_REFUSAL', 'SUBTITLE_PROVIDER_REFUSAL', 'SUBTITLE_REFUSAL_TEXT_DETECTED'].includes(diagnostic.code)) return '';
    const sources = Object.assign(Object.create(null), { 'response-field': '응답의 거절 표시', 'subtitle-text': '자막 속 작업 거절 문구 감지',
      'execution-error': '도구 실행 오류의 거절 표시' });
    const source = typeof diagnostic.refusalSource === 'string' && Object.hasOwn(sources, diagnostic.refusalSource) ? diagnostic.refusalSource : undefined;
    const basis = sources[source];
    return `판정 근거: ${basis || '미기록 · 이전 버전에서는 구분해 저장하지 않았습니다.'}${basis ? '.' : ''} 구체적인 거절 사유는 기록되지 않았습니다.${!source || source === 'subtitle-text' ? ' 이 기록만으로 실제 서비스가 요청을 거절했는지는 확정할 수 없습니다.' : ''}`;
  }

  function subtitleExecutionNote(record) {
    const d = record?.subtitleDiagnostic;
    const sources = Object.assign(Object.create(null), { 'local-deadline': '분석 도구가 대기 제한 시간에 도달해 종료됐습니다.',
      'provider-error': '분석 도구에서 오류 응답을 받았습니다.', 'process-exit': '분석 도구가 비정상 종료됐습니다.',
      'process-error': '분석 도구 실행 중 오류가 발생했습니다.', cancelled: '작업이 중지됐습니다.' });
    if (!d || typeof d.executionSource !== 'string' || !Object.hasOwn(sources, d.executionSource)) return '';
    const bounded = (v, max) => Number.isSafeInteger(v) && v >= 0 && v <= max;
    const times = [bounded(d.executionElapsedMs, 604800000) ? `요청 대기 ${Math.round(d.executionElapsedMs / 1000)}초` : '',
      bounded(d.executionDeadlineMs, 604800000) ? `도구 제한 ${Math.round(d.executionDeadlineMs / 1000)}초` : ''].filter(Boolean);
    const signals = [bounded(d.providerHttpStatus, 599) && d.providerHttpStatus >= 100 ? `HTTP ${d.providerHttpStatus}` : '',
      bounded(d.providerReconnectAttempt, 1000) ? `도구 재연결 ${d.providerReconnectAttempt}${bounded(d.providerReconnectLimit, 1000) ? `/${d.providerReconnectLimit}` : ''}` : ''].filter(Boolean);
    return [sources[d.executionSource], times.join(' · '), signals.length ? `대기 중 관측한 기술 신호: ${signals.join(' · ')}`
      : '세부 연결 원인은 기록되지 않았습니다.'].filter(Boolean).join('\n');
  }

  function translationInProgress(record) {
    const job = state.job;
    return ['running', 'cancelling'].includes(job?.status) && fileActivity(record)?.active === true
      && (job.operation === 'translation-only' || ['translation', 'translation_review'].includes(job.stageKey)
        || /^한국어 자막 (?:번역|검수)/.test(job.stage || ''));
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `요청 실패 (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  const jsonOptions = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  function notice(message = '', error = false) {
    state.noticeRevision++;
    $('catalogNotice').textContent = message;
    $('catalogNotice').classList.toggle('hidden', !message);
    $('catalogNotice').classList.toggle('catalog-error', error);
  }

  function autoNotice(message = '', error = false) {
    $('catalogAutoNotice').textContent = message;
    $('catalogAutoNotice').classList.toggle('hidden', !message);
    $('catalogAutoNotice').classList.toggle('catalog-error', error);
  }

  function winnerCanResume() {
    const queue = state.autoPick, key = pathKey(state.winnerPath);
    return !!state.winnerPath && queue?.enabled !== false && queue?.paused === true
      && (queue.pending || []).some(file => pathKey(file.path) === key)
      && pathKey(queue.activeAutoPath) !== key && state.records.get(key)?.status !== 'completed'
      && state.winnerStatus !== 'already-completed';
  }

  function renderWinnerAnalysis() {
    const element = $('winnerAnalysisStatus');
    const resume = $('winnerAutoResume');
    const canResume = winnerCanResume();
    if (resume) {
      resume.classList.toggle('hidden', !canResume);
      resume.disabled = !canResume || state.autoBusy || !state.settingsReady;
      resume.textContent = state.autoResuming ? '자동 분석 재개 중…' : '자동 분석 재개';
    }
    $('winnerAnalysisControls')?.classList.toggle('hidden', !state.winnerPath);
    if (!state.winnerPath || !element) return;
    const key = pathKey(state.winnerPath);
    const record = state.records.get(key);
    const queue = state.autoPick;
    const pending = (queue?.pending || []).some(file => pathKey(file.path) === key);
    const active = pathKey(queue?.activeAutoPath) === key;
    if (pending || active || record?.status === 'completed') state.winnerError = '';
    let message;
    if (state.winnerError) message = `자동 분석 대기 등록 실패 · ${state.winnerError}`;
    else if (record?.status === 'completed' || state.winnerStatus === 'already-completed') message = '기존 분석 결과 사용 · 이 PC에 저장되어 있습니다.';
    else if (active) message = '자동 분석 중 · 완료되면 이 PC에 저장됩니다.';
    else if (queue?.enabled === false || state.winnerStatus === 'disabled') message = '뽑은 영상 자동 분석이 꺼져 있습니다.';
    else if (pending) message = queue.paused
      ? `자동 분석 대기 · 일시 중지됨${typeof queue.waitingReason === 'string' && queue.waitingReason.trim() ? ` · ${queue.waitingReason.trim()}` : ''}${state.autoResuming ? ' · 자동 분석 재개 중…' : state.autoResumeError ? ` · 재개 실패: ${state.autoResumeError}` : ''}`
      : `자동 분석 대기${queue.waitingReason ? ` · ${queue.waitingReason}` : ' · 차례가 되면 시작됩니다.'}`;
    else if (record?.status === 'failed' || record?.status === 'partial') message = '자동 분석이 완료되지 않았습니다. 영상 분석에서 결과와 안내를 확인하세요.';
    else message = '자동 분석 대기 등록 중…';
    element.textContent = message;
    element.classList.remove('hidden');
    element.classList.toggle('catalog-error', !!state.winnerError || canResume && !!state.autoResumeError);
  }

  function renderAutoPick() {
    const queue = state.autoPick;
    if (!queue) return;
    $('catalogAutoEnabled').checked = queue.enabled !== false;
    $('catalogAutoEnabled').disabled = state.autoBusy;
    const pending = Number(queue.pendingCount) || 0;
    const count = `대기 ${pending.toLocaleString()}개`;
    const message = queue.enabled === false ? `자동 분석 꺼짐 · ${count}`
      : queue.paused ? `자동 분석 일시 중지 · ${count}${queue.waitingReason ? ` · ${queue.waitingReason}` : ''}`
      : queue.activeAutoPath ? `뽑은 영상 자동 분석 중 · ${count}${queue.activeJob?.currentFile ? ` · ${queue.activeJob.currentFile}` : ''}`
      : pending ? `자동 분석 ${count}${queue.waitingReason ? ` · ${queue.waitingReason}` : isActive(queue.activeJob) ? ' · 현재 분석이 끝나면 시작됩니다.' : ' · 차례대로 시작됩니다.'}`
      : queue.configured ? '준비 완료 · 영상을 뽑으면 자동으로 분석합니다.' : '분석 설정을 확인한 뒤 영상을 뽑으면 자동으로 분석합니다.';
    $('catalogAutoStatus').textContent = message;
    const resume = queue.enabled !== false && pending > 0 && (queue.paused || queue.waitingReason);
    $('catalogAutoResume').classList.toggle('hidden', !resume);
    $('catalogAutoResume').disabled = state.autoBusy || !state.settingsReady;
    renderWinnerAnalysis();
  }

  function queueNotice(message = '', error = false) {
    $('catalogQueueNotice').textContent = message;
    $('catalogQueueNotice').classList.toggle('hidden', !message);
    $('catalogQueueNotice').classList.toggle('catalog-error', error);
  }

  async function readQueue() {
    const revision = state.queueRevision;
    try {
      const queue = await request('/api/analysis/queue?view=summary');
      if (revision === state.queueRevision) {
        if (state.queueUnsupported) queueNotice();
        state.queueUnsupported = false;
      }
      return queue;
    } catch (error) {
      if (error.status !== 404) throw error;
      if (revision === state.queueRevision) {
        state.queueUnsupported = true;
        queueNotice('대기열 관리는 이 PC 프로그램을 1.9.5로 다시 실행하면 사용할 수 있습니다. 현재 작업과 대기 목록은 계속 확인합니다.');
      }
      return request('/api/analysis/auto-pick?view=summary');
    }
  }

  function applyQueue(value, issueRevision = state.queueIssueRevision) {
    const queue = value?.queue || value;
    if (!queue || !Array.isArray(queue.pending)) return;
    // A response sent before history deletion may still contain the old list.
    // Preserve only that list, while accepting unrelated queue/job updates.
    state.queue = issueRevision !== state.queueIssueRevision || state.queueIssuesBusy
      ? { ...queue, fileIssues: state.queue?.fileIssues } : queue;
    applyAutoPick(queue);
    renderQueue();
  }

  function queueRecoveryStatus(queue) {
    const seen = new Set();
    const entries = Array.isArray(queue.remoteResults) ? queue.remoteResults.slice(0, 100).filter(item => item
      && typeof item.recordId === 'string' && /^[a-f0-9]{16,64}$/.test(item.recordId)
      && ['accepted', 'waiting', 'blocked'].includes(item.state) && !seen.has(item.recordId) && seen.add(item.recordId)) : [];
    const waiting = entries.filter(item => item.state !== 'blocked'), blocked = entries.filter(item => item.state === 'blocked');
    const fileName = item => typeof item.name === 'string' ? item.name.replace(/\\/g, '/').split('/').at(-1).replace(/[\x00-\x1f]/g, '').slice(0, 180) || '영상 이름 미상' : '영상 이름 미상';
    const code = item => typeof item.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(item.code) ? ` (${item.code})` : '';
    const status = [waiting.length ? `서버 결과 수신 대기 ${waiting.length}개` : '', blocked.length ? `서버 결과 확인 필요 ${blocked.length}개` : ''].filter(Boolean);
    const reasons = [];
    if (waiting.length) reasons.push(`서버 결과 확인 대기: ${fileName(waiting[0])}${waiting.length > 1 ? ` 외 ${waiting.length - 1}개` : ''}`);
    if (blocked.length) reasons.push(`서버 결과 수신 확인 필요: ${blocked.slice(0, 2).map(item => fileName(item) + code(item)).join(' · ')}${blocked.length > 2 ? ` 외 ${blocked.length - 2}개` : ''}`);
    if (typeof queue.remoteResultError === 'string' && queue.remoteResultError.trim()) reasons.push(queue.remoteResultError.trim().slice(0, 500));
    const space = queue.storageWait;
    const storageWaiting = space && ['local', 'remote'].includes(space.location);
    if (storageWaiting) {
      const bytes = value => Number.isSafeInteger(value) && value >= 0;
      const size = value => value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(2)} GB`
        : value >= 1024 ** 2 ? `${(value / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(value / 1024).toLocaleString()} KB`;
      const required = bytes(space.requiredBytes) ? Math.min(Number.MAX_SAFE_INTEGER, space.requiredBytes + (bytes(space.reserveBytes) ? space.reserveBytes : 0)) : null;
      reasons.unshift(`${space.location === 'remote' ? '분석 서버 PC' : '이 PC'} 저장 공간 대기 · ${bytes(space.availableBytes) ? `여유 ${size(space.availableBytes)}` : '여유 공간 확인 중'} / ${required !== null ? `필요 ${size(required)}${bytes(space.reserveBytes) && space.reserveBytes > 0 ? ' (안전 여유 포함)' : ''}` : '필요 용량 확인 중'} · 공간이 확보되면 다시 확인합니다.`);
    }
    return { status, reasons, waiting: waiting.length, blocked: blocked.length, storageWaiting };
  }

  function renderQueue() {
    const queue = state.queue;
    if (!queue) return;
    renderQueueIssues(queue.fileIssues);
    const pending = queue.pending || [];
    const batch = Array.isArray(queue.currentBatch) ? queue.currentBatch : [];
    const nextBatch = batch.filter(file => file.status === 'scheduled');
    $('catalogQueueCount').textContent = `${pending.length + nextBatch.length}`;
    $('catalogQueuePause').disabled = state.queueBusy || state.queueUnsupported;
    $('catalogQueuePause').textContent = queue.paused ? '대기 분석 재개' : '다음 분석 일시 중지';
    $('catalogQueuePause').setAttribute('aria-pressed', String(queue.paused === true));
    $('catalogQueuePause').title = '이미 시작된 작업에 포함된 영상은 계속 처리하고, 추가 대기열의 다음 작업부터 일시 중지합니다.';
    $('catalogQueueClear').disabled = state.queueBusy || state.queueUnsupported || !pending.length;
    $('catalogQueueRefresh').disabled = state.queuePolling || state.queueBusy;
    const recovery = queueRecoveryStatus(queue);
    const status = recovery.storageWaiting ? `저장 공간 확보 대기 · 대기 ${pending.length}개 보관 중`
      : queue.paused ? `일시 중지됨 · 대기 ${pending.length}개 보관 중`
      : nextBatch.length ? `현재 작업 안에 다음 영상 ${nextBatch.length}개 · 추가 대기 ${pending.length}개`
      : pending.length ? `다음 영상 ${pending.length}개 대기 중` : recovery.waiting ? '서버 작업 결과 확인 중' : recovery.blocked ? '서버 작업 결과 확인 필요' : '대기 중인 영상이 없습니다.';
    $('catalogQueueStatus').textContent = [status, ...recovery.status].join(' · ');
    const reason = [queue.waitingReason || (queue.paused && !recovery.storageWaiting ? '대기열이 일시 중지되어 있습니다. 재개하면 다음 영상을 처리합니다. 현재 진행 중인 작업은 계속됩니다.' : ''), ...recovery.reasons].filter(Boolean).join('\n');
    $('catalogQueueReason').textContent = reason;
    $('catalogQueueReason').classList.toggle('hidden', !reason);
    const renderKey = JSON.stringify([state.queueBusy, state.queueUnsupported, nextBatch, pending]);
    if (renderKey === state.queueRenderKey) return;
    state.queueRenderKey = renderKey;
    const focusedPath = document.activeElement?.dataset?.queuePath;
    const focusedAction = document.activeElement?.dataset?.queueAction;
    const fragment = document.createDocumentFragment();
    const newButtons = [];
    const appendRow = (file, index, locked) => {
      const row = make('li', `catalog-queue-item${locked ? ' catalog-queue-locked' : ''}`);
      row.append(make('span', 'catalog-queue-position', String(index + 1)));
      const body = make('div', 'catalog-queue-file');
      const operation = file.source === 'repair' || file.repairOf
        ? file.operation === 'translation-only' ? '한국어 자막 번역 복구' : '영상 전체 복구' : '';
      body.append(make('strong', '', file.name || file.path), make('span', '', locked ? `현재 작업에 포함 · 앞선 영상이 끝나면 시작${operation ? ` · ${operation}` : ''}`
        : operation || (file.status === 'disabled' ? '자동 분석 꺼짐 · 뽑은 영상 대기 보관' : file.source === 'manual' ? '직접 추가한 영상' : '뽑은 영상 자동 분석')));
      body.title = file.path;
      row.append(body);
      const controls = make('div', 'catalog-queue-item-actions');
      if (locked) controls.append(make('span', 'catalog-queue-locked-label', '작업 포함'));
      else {
        const addAction = (text, label, disabled, handler) => {
          const button = make('button', 'btn-mini', text);
          button.type = 'button'; button.disabled = state.queueBusy || state.queueUnsupported || disabled;
          button.dataset.queuePath = file.path; button.dataset.queueAction = label;
          button.setAttribute('aria-label', `${file.name || '영상'} ${label}`);
          button.title = label;
          button.addEventListener('click', handler);
          controls.append(button);
          newButtons.push(button);
        };
        const position = Number(file.position) || pending.indexOf(file) + 1;
        addAction('↑', '대기 순서 위로', position <= 1, () => mutateQueue('/move', 'POST', { filePath: file.path, position: position - 1 }));
        addAction('↓', '대기 순서 아래로', position >= pending.length, () => mutateQueue('/move', 'POST', { filePath: file.path, position: position + 1 }));
        addAction('제거', '대기열에서 제거', false, () => mutateQueue('/pending', 'DELETE', { filePath: file.path }));
      }
      row.append(controls); fragment.append(row);
    };
    nextBatch.forEach((file, index) => appendRow(file, index, true));
    pending.forEach((file, index) => appendRow(file, nextBatch.length + index, false));
    if (!nextBatch.length && !pending.length) {
      const empty = make('li', 'catalog-queue-empty', '분석할 다음 영상을 추가해 보세요.');
      fragment.append(empty);
    }
    $('catalogQueueItems').replaceChildren(fragment);
    if (focusedPath) newButtons.find(button => !button.disabled && button.dataset.queuePath === focusedPath && button.dataset.queueAction === focusedAction)?.focus();
  }

  function renderQueueIssues(value) {
    const panel = $('catalogQueueIssues');
    const error = typeof value?.error === 'string' ? value.error.slice(0, 1000) : '';
    const issues = value && Number.isSafeInteger(value.total) && value.total > 0 && Array.isArray(value.items)
      ? value.items.slice(0, 20).filter(item => item && typeof item.recordId === 'string' && /^[a-f0-9]{16,64}$/.test(item.recordId)
        && typeof item.name === 'string' && typeof item.path === 'string' && typeof item.reason === 'string') : [];
    panel.classList.toggle('hidden', !issues.length && !error);
    $('catalogQueueIssuesTitle').textContent = issues.length ? `다음 분석으로 넘긴 영상 · 저장 기록 ${value.total.toLocaleString()}건` : error ? '다음 분석으로 넘긴 영상 · 저장 기록' : '';
    $('catalogQueueIssuesNote').textContent = issues.length
      ? `목록에서 삭제해도 분석 결과·자막 파일·오류 기록은 보관됩니다.${value.total > issues.length ? ` 최근 ${issues.length}건을 표시합니다.` : ''}` : '';
    const clear = $('catalogQueueIssuesClear');
    clear.disabled = state.queueIssuesBusy || !issues.length || Boolean(error);
    clear.textContent = state.queueIssuesBusy && state.queueIssueAction === 'all' ? '기록 비우는 중…' : '기록 비우기';
    panel.setAttribute('aria-busy', String(state.queueIssuesBusy));
    $('catalogQueueIssuesError').textContent = error;
    $('catalogQueueIssuesError').classList.toggle('hidden', !error);
    const renderKey = JSON.stringify([issues, state.queueIssuesBusy, state.queueIssueAction, error]);
    if (panel.dataset.renderKey === renderKey) return;
    panel.dataset.renderKey = renderKey;
    const list = make('ul', 'catalog-job-failure-list');
    for (const issue of issues) {
      const item = make('li', 'catalog-job-failure-item');
      item.append(make('strong', 'catalog-job-failure-name', issue.name), make('span', 'catalog-job-failure-path', issue.path));
      if (Number.isSafeInteger(issue.totalCues) && issue.totalCues >= 0 && Number.isSafeInteger(issue.completedCues)
        && issue.completedCues >= 0 && issue.completedCues <= issue.totalCues) {
        item.append(make('span', 'catalog-job-failure-count', `저장된 한국어 자막 ${issue.completedCues.toLocaleString()} / ${issue.totalCues.toLocaleString()}구간`));
      }
      const recordedAt = Date.parse(issue.recordedAt);
      if (Number.isFinite(recordedAt)) item.append(make('span', 'catalog-job-failure-stage',
        new Date(recordedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })));
      item.append(make('p', 'catalog-job-failure-reason', issue.reason));
      const detail = make('button', 'btn-mini', '저장된 결과·오류 보기');
      detail.type = 'button'; detail.dataset.queueIssueId = issue.recordId;
      detail.addEventListener('click', async () => {
        if (detail.disabled) return;
        detail.disabled = true;
        try {
          if (!findRecord(issue.recordId)) {
            while (state.queueIssueDetails.size >= 20) state.queueIssueDetails.delete(state.queueIssueDetails.keys().next().value);
            state.queueIssueDetails.set(issue.recordId, { id: issue.recordId, name: issue.name, path: issue.path,
              status: 'failed', catalogView: 'summary' });
          }
          await openDetail(issue.recordId);
        } finally { detail.disabled = false; }
      });
      const remove = make('button', 'btn-mini', state.queueIssuesBusy && state.queueIssueAction === issue.recordId ? '삭제 중…' : '목록에서 삭제');
      remove.type = 'button'; remove.dataset.queueIssueDeleteId = issue.recordId;
      remove.disabled = state.queueIssuesBusy || Boolean(error);
      remove.setAttribute('aria-label', `${issue.name} 저장 기록을 목록에서 삭제`);
      remove.title = '분석 결과와 자막 파일을 보관하고 이 목록의 기록만 삭제합니다.';
      remove.addEventListener('click', () => deleteQueueIssues({ recordId: issue.recordId, recordedAt: issue.recordedAt, code: issue.code }));
      const actions = make('div', 'catalog-queue-issue-actions');
      actions.append(detail, remove);
      item.append(actions); list.append(item);
    }
    $('catalogQueueIssueItems').replaceChildren(list);
  }

  async function deleteQueueIssues(body) {
    if (state.queueIssuesBusy || state.queue?.fileIssues?.error) return;
    state.queueIssuesBusy = true;
    state.queueIssueAction = body.clearAll === true ? 'all' : body.recordId;
    state.queueIssueRevision++;
    const focused = document.activeElement?.dataset?.queueIssueDeleteId
      || document.activeElement === $('catalogQueueIssuesClear');
    renderQueueIssues(state.queue?.fileIssues);
    try {
      const result = await request('/api/analysis/queue/issues', jsonOptions('DELETE', body));
      const updated = result.fileIssues || result.queue?.fileIssues;
      if (!updated || !Number.isSafeInteger(updated.total) || updated.total < 0 || !Array.isArray(updated.items)) {
        throw new Error('저장 기록 응답을 확인하지 못했습니다. 목록을 새로고침해 주세요.');
      }
      if (state.queue) state.queue = { ...state.queue, fileIssues: updated };
      const count = Number.isSafeInteger(result.removedCount) && result.removedCount >= 0 ? result.removedCount : 0;
      queueNotice(count > 0 ? `저장 기록 ${count.toLocaleString()}건을 목록에서 삭제했습니다. 분석 결과와 자막 파일은 보관됩니다.`
        : '이미 삭제되었거나 새 기록으로 바뀌었습니다. 현재 목록을 확인해 주세요.');
    } catch (error) {
      const stale = error.status === 404 && error.message === '목록에서 기록을 찾을 수 없습니다. 목록을 새로 불러와 주세요.';
      if (stale) {
        queueNotice(error.message, true);
        try {
          const fresh = await request('/api/analysis/queue?view=summary');
          const updated = (fresh.queue || fresh).fileIssues;
          if (state.queue && Number.isSafeInteger(updated?.total) && updated.total >= 0 && Array.isArray(updated.items)) {
            state.queue = { ...state.queue, fileIssues: updated };
            queueNotice('해당 기록이 이미 삭제되었거나 변경되었습니다. 목록을 새로 불러왔습니다.');
          }
        } catch (_) { /* Retain the saved list and explicit refresh guidance. */ }
      } else queueNotice(error.status === 404 ? '기록 삭제를 사용하려면 이 PC 프로그램을 최신 버전으로 다시 실행하세요.'
        : `기록 삭제 실패 · ${error.message}`, true);
    } finally {
      state.queueIssuesBusy = false;
      state.queueIssueAction = '';
      state.queueIssueRevision++;
      renderQueueIssues(state.queue?.fileIssues);
      if (focused) (state.queue?.fileIssues?.items?.length ? $('catalogQueueIssuesClear') : $('catalogQueueRefresh')).focus();
    }
  }

  async function refreshQueue() {
    if (state.queuePolling || state.queueBusy || state.autoPolling) return;
    state.queuePolling = true;
    const revision = state.queueRevision;
    const issueRevision = state.queueIssueRevision;
    renderQueue();
    try {
      const result = await readQueue();
      if (revision === state.queueRevision) {
        applyQueue(result, issueRevision);
        if (state.queueLoadError && !state.queueUnsupported) queueNotice();
        state.queueLoadError = false;
      }
    } catch (error) { state.queueLoadError = true; queueNotice(`대기열 확인 실패 · ${error.message}`, true); }
    finally { state.queuePolling = false; renderQueue(); updateSelectionUI(); }
  }

  async function mutateQueue(suffix, method, body) {
    if (state.queueBusy || state.queueUnsupported) return;
    state.queueBusy = true;
    state.queueRevision++;
    const issueRevision = state.queueIssueRevision;
    renderQueue(); updateSelectionUI();
    try {
      const result = await request(`/api/analysis/queue${suffix}`, jsonOptions(method, body));
      applyQueue(result, issueRevision);
      queueNotice(suffix === '/pending' ? '대기 목록을 갱신했습니다.' : suffix === '/move' ? '분석 순서를 바꿨습니다.'
        : (result.queue || result).paused ? '다음 분석을 일시 중지했습니다. 현재 작업은 계속됩니다.' : '대기 분석을 재개했습니다.');
    } catch (error) {
      queueNotice(`대기열 변경 실패 · ${error.message}`, true);
    } finally {
      state.queueBusy = false; renderQueue(); updateSelectionUI();
      await refreshQueue();
    }
  }

  async function enqueueSelected() {
    const files = allFiles().filter(file => state.selected.has(pathKey(file.path))).map(file => file.path);
    return enqueueFiles(files);
  }

  async function enqueueFiles(files) {
    if (state.queueBusy || state.queueUnsupported || !state.settingsReady) return;
    if (!files.length) return;
    if (files.length > MAX_BATCH) { queueNotice(`한 번에 최대 ${MAX_BATCH.toLocaleString()}개를 추가할 수 있습니다.`, true); return; }
    let options;
    try { options = analysisOptions(); }
    catch (error) { queueNotice(error.message, true); $('catalogSettings').open = true; return; }
    state.queueBusy = true;
    state.queueRevision++;
    const issueRevision = state.queueIssueRevision;
    renderQueue(); updateSelectionUI();
    try {
      const result = await request('/api/analysis/queue', jsonOptions('POST', { files, options }));
      applyQueue(result, issueRevision);
      queueNotice(`${Number(result.addedCount) || 0}개 영상을 대기열에 추가했습니다.${result.skippedCount ? ` 이미 대기·진행 중인 ${result.skippedCount}개는 중복 추가하지 않았습니다.` : ''}`);
    } catch (error) { queueNotice(`대기 추가 실패 · ${error.message}`, true); }
    finally { state.queueBusy = false; renderQueue(); updateSelectionUI(); await refreshQueue(); }
  }

  function scheduleAutoPoll(delay = 3000) {
    clearTimeout(state.autoTimer);
    const queue = state.autoPick;
    if (queue && ((Number(queue.pendingCount) || 0) > 0 || isActive(queue.activeJob))) {
      state.autoTimer = setTimeout(refreshAutoPick, delay);
    }
  }

  function applyAutoPick(value) {
    const queue = value?.queue || value;
    if (!queue || typeof queue.enabled !== 'boolean') return;
    state.autoPick = queue;
    renderAutoPick();
    refreshAutoResults(queue.savedCount);
    if (isActive(queue.activeJob) && state.job?.id !== queue.activeJob.id) {
      const previous = state.job;
      const previousTime = Date.parse(previous?.startedAt || '');
      const nextTime = Date.parse(queue.activeJob.startedAt || '');
      if (!isActive(previous) || !Number.isFinite(previousTime) || !Number.isFinite(nextTime) || nextTime >= previousTime) {
        if (previous?.id && isActive(previous)) recoverPreviousJob(previous.id);
        trackJob(queue.activeJob);
      }
    }
    scheduleAutoPoll();
  }

  async function refreshAutoResults(savedCount) {
    if (!state.resultsReady || !Number.isInteger(savedCount) || savedCount < 0) return;
    state.autoResultsWanted = savedCount;
    if (savedCount === state.autoSavedCount || state.autoResultsLoading) return;
    state.autoResultsLoading = true;
    let loaded = false;
    try {
      applySavedResults(await request('/api/analysis/results?view=summary'));
      state.autoSavedCount = savedCount;
      loaded = true;
      render();
    } catch (error) { autoNotice(`저장된 자동 분석 결과 연결 재시도 중 · ${error.message}`, true); }
    finally {
      state.autoResultsLoading = false;
      if (loaded && state.autoResultsWanted !== state.autoSavedCount) refreshAutoResults(state.autoResultsWanted);
    }
  }

  async function recoverPreviousJob(id) {
    try {
      const data = await request(`/api/analysis/jobs/${encodeURIComponent(id)}?view=summary`);
      mergeRecords((data.job || data).results);
    } catch (error) {
      if (error.status !== 404) {
        autoNotice(`이전 분석 결과 확인 재시도 필요 · ${error.message}`, true);
        return;
      }
      try { mergeRecords((await request('/api/analysis/results?view=summary')).results); }
      catch (failure) { autoNotice(`저장된 결과 확인 실패 · ${failure.message}`, true); }
    }
    render();
  }

  async function refreshAutoPick() {
    if (state.autoPolling || state.queueBusy) { scheduleAutoPoll(1000); return; }
    if (state.queuePolling) { scheduleAutoPoll(1000); return; }
    state.autoPolling = true;
    const revision = state.queueRevision;
    const issueRevision = state.queueIssueRevision;
    try {
      const result = await readQueue();
      if (revision !== state.queueRevision) return;
      if (state.autoTransportError) autoNotice();
      state.autoTransportError = false;
      applyQueue(result, issueRevision);
    }
    catch (error) {
      state.autoTransportError = true;
      autoNotice(`자동 분석 상태 연결 재시도 중 · ${error.message}`, true);
      clearTimeout(state.autoTimer);
      state.autoTimer = setTimeout(refreshAutoPick, 5000);
    } finally { state.autoPolling = false; updateSelectionUI(); }
  }

  // Incomplete connection settings are valid here: the server preserves the pick
  // and explains why it is waiting instead of discarding it before registration.
  function autoOptions() {
    const mode = $('catalogMode').value;
    const count = Number($('catalogFrameCount').value);
    return {
      mode, frameCount: Number.isInteger(count) && count >= 1 && count <= 20 ? count : 10,
      transcribeAudio: mode !== 'local' && $('catalogTranscribe').checked,
      transcriptLanguage: transcriptLanguage($('catalogTranscriptLanguage').value),
      subtitleLanguage: mode !== 'local' && $('catalogTranslateSubtitles').checked ? 'ko' : 'original',
      subtitleQuality: mode === 'local' ? 'fast' : subtitleQuality($('catalogSubtitleQuality').value),
      ...(mode === 'remote' ? { remoteUrl: $('catalogRemoteUrl').value.trim(), connectionCode: currentConnectionCode() } : {})
    };
  }

  async function syncAutoPick(extra = {}) {
    if (!state.settingsReady) return;
    clearTimeout(state.autoSettingsTimer);
    const revision = state.settingsRevision;
    const fastSave = state.fastSave;
    try {
      const result = await request('/api/analysis/auto-pick', jsonOptions('PUT', { options: autoOptions(), ...extra }));
      if (revision === state.settingsRevision) {
        autoNotice();
        applyAutoPick(result);
      }
      if (fastSave && state.fastSave === fastSave && revision === fastSave.settingsRevision && state.settingsRevision === revision) {
        if (state.noticeRevision === fastSave.noticeRevision) {
          notice('속도 우선 설정을 이 PC에 저장했습니다. 이 PC에서 요청하는 다음 분석부터 기존 자막을 먼저 사용하며, 자막이 없으면 기본 small 모델로 음성을 인식합니다. 이미 진행 중인 작업과 다른 PC의 설정은 바뀌지 않습니다.');
          state.fastNoticeRevision = state.noticeRevision;
        }
        state.fastSave = null;
      }
      return result;
    } catch (error) {
      if (fastSave && state.fastSave === fastSave && revision === fastSave.settingsRevision && state.settingsRevision === revision) {
        if (state.noticeRevision === fastSave.noticeRevision) {
          notice(`속도 우선 설정을 이 PC에 저장하지 못했습니다. 다시 선택해 주세요. ${error.message}`, true);
          state.fastNoticeRevision = state.noticeRevision;
        }
        state.fastSave = null;
      }
      throw error;
    }
  }

  function scheduleAutoSettings(field) {
    state.settingsRevision++;
    state.fastSave = null;
    if (state.fastNoticeRevision === state.noticeRevision) notice();
    state.fastNoticeRevision = null;
    state.settingsTouched = true;
    if (field) state.settingsFields.add(field);
    if (!state.settingsReady) return state.settingsRevision;
    clearTimeout(state.autoSettingsTimer);
    const revision = state.settingsRevision;
    state.autoSettingsTimer = setTimeout(() => syncAutoPick().catch(error => {
      if (revision === state.settingsRevision) autoNotice(`자동 분석 설정 저장 실패 · ${error.message}`, true);
    }), 450);
    return state.settingsRevision;
  }

  async function changeAutoPick(extra) {
    if (state.autoBusy || !state.settingsReady) return;
    state.autoBusy = true;
    state.autoResuming = extra.resume === true;
    state.autoResumeError = '';
    renderAutoPick();
    try { await syncAutoPick(extra); }
    catch (error) {
      if (state.autoResuming) state.autoResumeError = error.message;
      autoNotice(`${state.autoResuming ? '자동 분석 재개 실패' : '자동 분석 설정 적용 실패'} · ${error.message}`, true);
    }
    finally { state.autoBusy = false; state.autoResuming = false; renderAutoPick(); }
  }

  function resumeWinnerAnalysis() {
    if (!winnerCanResume()) return;
    return changeAutoPick({ resume: true });
  }

  async function onPick(winner) {
    if (!winner?.path) return;
    const requestId = ++state.winnerRequest;
    state.winnerPath = winner.path;
    state.winnerStatus = '';
    state.winnerError = '';
    state.autoResumeError = '';
    renderWinnerAnalysis();
    try {
      const result = await request('/api/analysis/auto-pick', jsonOptions('POST', {
        filePath: winner.path, ...(state.settingsReady ? { options: autoOptions() } : {})
      }));
      if (state.winnerRequest === requestId) state.winnerStatus = result.status || 'queued';
      applyAutoPick(result);
      if (result.status === 'already-completed' && !state.records.get(pathKey(winner.path))) {
        const saved = await request('/api/analysis/results?view=summary');
        mergeRecords(saved.results);
        render();
      }
      if (result.status !== 'disabled') autoNotice();
      renderWinnerAnalysis();
    } catch (error) {
      if (state.winnerRequest === requestId) state.winnerError = error.message;
      autoNotice(`뽑은 영상의 자동 분석 대기 등록 실패 · ${error.message}`, true);
      renderWinnerAnalysis();
    }
  }

  function mergeRecords(records) {
    if (Array.isArray(records)) records = records.filter(record => !library.hiddenIds.has(record?.id)).map(record => {
      const key = pathKey(record?.path);
      return library.folderByPath.has(key) && (record?.folderId || '') !== library.folderByPath.get(key)
        ? { ...record, folderId: library.folderByPath.get(key) } : record;
    });
    if (!Array.isArray(records)) return;
    const related = new Map();
    const sourceCount = record => record?.transcript?.length ?? record?.transcriptCount ?? 0;
    const translatedCount = record => {
      if (lineageRecords.has(record)) return record.translatedCount;
      const total = sourceCount(record);
      if (Number.isSafeInteger(record?.subtitleTranslatedCount) && record.subtitleTranslatedCount >= 0
        && record.subtitleTranslatedCount <= total && typeof record.subtitleTranslationSourceFingerprint === 'string'
        && /^[a-f0-9]{64}$/i.test(record.subtitleTranslationSourceFingerprint)) return record.subtitleTranslatedCount;
      if (record?.catalogView === 'summary') return null;
      if (hasTranslatedSubtitles(record) && record.subtitleTranslation.every((cue, index) => cue.id === undefined || cue.id === record.transcript[index]?.id)) return total;
      const partial = record?.subtitleTranslationPartial, source = record?.transcript, progress = record?.subtitleTranslationProgress;
      const indexes = partialSourceIndexes(record);
      if (!Array.isArray(partial) || !Array.isArray(source) || !indexes || progress.language !== 'ko'
        || progress.complete !== false || progress.totalCues !== total || progress.completedCues !== partial.length
        || typeof progress.sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/i.test(progress.sourceFingerprint)) return 0;
      return partialCuesMatchSource(record, indexes) ? partial.length : 0;
    };
    const savedTime = result => {
      const values = [result?.savedAt, result?.analyzedAt, result?.editedAt].map(value => Date.parse(value || '')).filter(Number.isFinite);
      return values.length ? Math.max(...values) : 0;
    };
    const incompleteSourceProcessing = record => record?.sourceProcessingIncomplete === true;
    for (const record of [...state.recordLineage.values(), ...state.records.values(), ...records]) if (record?.id) {
      const previous = related.get(record.id);
      if (!previous || savedTime(record) > savedTime(previous)
        || savedTime(record) === savedTime(previous) && (!Array.isArray(previous.transcript) || Array.isArray(record.transcript))) related.set(record.id, record);
    }
    const sourceHash = record => record?.subtitleTranslationSourceFingerprint || record?.subtitleTranslationProgress?.sourceFingerprint;
    const validSource = record => {
      if (lineageRecords.has(record)) return record.validSource;
      const count = sourceCount(record);
      if (!Number.isSafeInteger(count) || count < 1 || count > 50000) return false;
      if (!Array.isArray(record.transcript)) return record.catalogView === 'summary'
        && typeof sourceHash(record) === 'string' && /^[a-f0-9]{64}$/i.test(sourceHash(record));
      let lastStart = -1;
      return record.transcript.every(cue => {
        if (!cue || !Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.start < 0
          || cue.start < lastStart || cue.end <= cue.start || typeof cue.text !== 'string' || !cue.text.trim()) return false;
        lastStart = cue.start;
        return true;
      });
    };
    const sameSource = (left, right) => {
      if (!sourceCount(left) || sourceCount(left) !== sourceCount(right)) return false;
      if (Array.isArray(left.transcript) && Array.isArray(right.transcript)) return JSON.stringify(left.transcript.map(cue => [cue.id ?? null, cue.start, cue.end, cue.text]))
        === JSON.stringify(right.transcript.map(cue => [cue.id ?? null, cue.start, cue.end, cue.text]));
      const leftHash = sourceHash(left), rightHash = sourceHash(right);
      return typeof leftHash === 'string' && /^[a-f0-9]{64}$/i.test(leftHash) && typeof rightHash === 'string'
        && leftHash.toLowerCase() === rightHash.toLowerCase();
    };
    const directTranslationUpdate = (next, previous) => {
      if (next?.operation !== 'translation-only' || next.repairOf !== previous?.id || savedTime(next) < savedTime(previous)
        || !sameSource(next, previous) || ['summary', 'plot'].some(key => (next[key] || '') !== (previous[key] || ''))) return false;
      const count = translatedCount(next), retained = translatedCount(previous);
      return count !== null && retained !== null && (next.subtitleRepairStatus === 'completed' ? count >= retained
        : ['failed', 'partial'].includes(next.subtitleRepairStatus) && count > retained);
    };
    const retainedTranslationUpdate = (next, previous) => {
      const visited = new Set();
      while (next && !visited.has(next.id)) {
        visited.add(next.id);
        if (next.repairOf === previous?.id) return directTranslationUpdate(next, previous);
        const parent = related.get(next.repairOf);
        if (!parent || !directTranslationUpdate(next, parent)) return false;
        next = parent;
      }
      return false;
    };
    const sourceReanalysisBase = (record, allowIncomplete = false) => {
      const visited = new Set();
      while (record && !visited.has(record.id)) {
        visited.add(record.id);
        if (record.operation !== 'translation-only') return record.sourceReanalysis === true && validSource(record)
          && (allowIncomplete || !incompleteSourceProcessing(record)) ? record : null;
        const parent = related.get(record.repairOf);
        if (!parent || pathKey(parent.path) !== pathKey(record.path) || !directTranslationUpdate(record, parent)) return null;
        record = parent;
      }
      return null;
    };
    const ancestry = record => {
      const ancestors = new Set();
      while (record?.repairOf && !ancestors.has(record.repairOf)) {
        const parent = related.get(record.repairOf);
        if (!parent || pathKey(parent.path) !== pathKey(record.path) || savedTime(parent) > savedTime(record)) break;
        ancestors.add(parent.id);
        record = parent;
      }
      return ancestors;
    };
    const sourceReanalysisSupersedes = (next, previous) => {
      if (!next || !previous || next.id === previous.id || pathKey(next.path) !== pathKey(previous.path)
        || savedTime(next) <= savedTime(previous)) return false;
      const base = sourceReanalysisBase(next);
      if (!base || !base.repairOf) return false;
      const ancestors = ancestry(base);
      if (ancestors.has(previous.id)) return true;
      const previousBase = sourceReanalysisBase(previous);
      if (!previousBase || savedTime(base) < savedTime(previousBase)) return false;
      return [...ancestry(previousBase)].some(id => ancestors.has(id));
    };
    const interruptedSourceWouldReplace = (attempt, previous) => {
      if (!attempt || !previous || attempt.id === previous.id || pathKey(attempt.path) !== pathKey(previous.path)
          || !validSource(previous) || incompleteSourceProcessing(previous)) return false;
      const base = sourceReanalysisBase(attempt, true);
      if (!base?.repairOf || !incompleteSourceProcessing(base)
          || incompleteSourceProcessing(sourceReanalysisBase(previous, true))) return false;
      const ancestors = ancestry(base);
      return ancestors.has(previous.id) || [...ancestry(previous)].some(id => ancestors.has(id));
    };
    // Retain relationship/count and summary-comparison metadata between polls.
    // Full source/translation arrays are not duplicated in this history.
    for (const record of records) if (record?.id && record.path) {
      const previous = state.recordLineage.get(record.id);
      if (previous && savedTime(previous) > savedTime(record)) continue;
      const metadata = { id: record.id, path: record.path, repairOf: record.repairOf,
        sourceReanalysis: record.sourceReanalysis === true, operation: record.operation,
        sourceProcessingIncomplete: incompleteSourceProcessing(record),
        subtitleRepairStatus: record.subtitleRepairStatus, summary: record.summary, plot: record.plot,
        savedAt: record.savedAt, analyzedAt: record.analyzedAt, editedAt: record.editedAt,
        transcriptCount: sourceCount(record), subtitleTranslationSourceFingerprint: sourceHash(record),
        translatedCount: translatedCount(record), validSource: validSource(record) };
      lineageRecords.add(metadata);
      state.recordLineage.set(record.id, metadata);
    }
    while (state.recordLineage.size > 50000) state.recordLineage.delete(state.recordLineage.keys().next().value);
    records.forEach(record => {
      if (!record || !record.id || !record.path) return;
      const key = pathKey(record.path);
      const previous = state.records.get(key);
      // Keep a prior usable summary when a retry fails, while allowing a newer
      // partial summary to repair an older result that only claimed completion.
      const priority = result => hasSummary(result) ? result.status === 'completed' ? 4 : 3
        : healthFor(result).code === 'extraction-only' && result.status === 'completed' ? 2
        : result.status === 'completed' || result.status === 'partial' ? 1 : 0;
      if (previous?.id === record.id && savedTime(record) < savedTime(previous)) return;
      const matchingSource = previous && sameSource(record, previous);
      const count = translatedCount(record), retained = translatedCount(previous);
      const countsKnown = count !== null && retained !== null;
      if (matchingSource && countsKnown && savedTime(record) <= savedTime(previous) && count < retained) return;
      const previousHash = sourceHash(previous), nextHash = sourceHash(record);
      const explicitSourceChange = sourceCount(record) !== sourceCount(previous)
        || typeof previousHash === 'string' && /^[a-f0-9]{64}$/i.test(previousHash)
          && typeof nextHash === 'string' && /^[a-f0-9]{64}$/i.test(nextHash) && previousHash.toLowerCase() !== nextHash.toLowerCase();
      if (record.catalogView === 'summary' && previous?.catalogView !== 'summary' && previous?.id === record.id
          && previous.savedAt === record.savedAt && previous.editedAt === record.editedAt
          && !explicitSourceChange && countsKnown && count === retained) {
        // An unchanged saved revision can acquire newly derived list health
        // without losing the loaded dialogue needed by the player/exporter.
        const metadata = { ...record };
        delete metadata.catalogView; delete metadata.frames;
        // Keep the verified-partial WeakMap identity as well as its full cues.
        Object.assign(previous, metadata);
        state.records.set(key, previous);
        return;
      }
      const newerSubtitleProgress = matchingSource && countsKnown && hasSummary(record)
        && savedTime(record) > savedTime(previous) && count > retained;
      const directLink = (next, parent) => !!parent?.id && next?.operation === 'translation-only' && next.repairOf === parent.id
        && savedTime(next) >= savedTime(parent);
      // A translation-only attempt cannot displace a completed/longer Korean
      // subtitle, even when both analyses have the same partial status rank.
      if (directLink(record, previous) && !directTranslationUpdate(record, previous)) return;
      if (directLink(previous, record) && !directTranslationUpdate(previous, record)) {
        state.records.set(key, record);
        return;
      }
      if (retainedTranslationUpdate(previous, record)) return;
      const translatedRepair = retainedTranslationUpdate(record, previous);
      // A valid prefix can still be from a stopped recognition pass. Keep
      // usable related source data selected, including across translation-only
      // descendants. Only currently saved records are selection candidates.
      if (interruptedSourceWouldReplace(record, previous)) return;
      if (interruptedSourceWouldReplace(previous, record)) { state.records.set(key, record); return; }
      if (previous && record.sourceReanalysis === true && !validSource(record) && validSource(previous)
          && ancestry(record).has(previous.id)) return;
      if (previous?.sourceReanalysis === true && !validSource(previous) && validSource(record)
          && ancestry(previous).has(record.id)) { state.records.set(key, record); return; }
      if (sourceReanalysisSupersedes(previous, record)) return;
      const freshSource = sourceReanalysisSupersedes(record, previous);
      if (!previous || previous.id === record.id || freshSource || translatedRepair || newerSubtitleProgress || priority(record) > priority(previous)
          || (priority(record) === priority(previous) && savedTime(record) > savedTime(previous))) {
        state.records.set(key, record);
      }
    });
  }

  function renderStorage() {
    const storage = state.config?.storage;
    if (storage?.directory) $('catalogStoragePath').textContent = storage.directory;
    $('catalogStorageCopy').disabled = !storage?.directory;
    const completed = [...state.records.values()].filter(record => record.status === 'completed').length;
    $('catalogStorageCount').textContent = `이 PC에 저장된 영상 ${state.records.size.toLocaleString()}개 · 분석 완료 ${completed.toLocaleString()}개 · 줄거리·대사는 results, 대표 이미지는 frames 폴더에 보관됩니다.`;
  }

  function allFiles() {
    const files = new Map(state.scanned.map(file => [pathKey(file.path), file]));
    for (const key of library.hiddenPaths) if (!state.records.has(key)) files.delete(key);
    if ($('catalogShowSaved').checked) {
      state.records.forEach((record, key) => {
        if (!files.has(key)) files.set(key, record);
      });
    }
    return [...files.values()];
  }

  function filteredFiles() {
    const query = $('catalogSearch').value.trim().toLowerCase();
    const status = $('catalogStatusFilter').value;
    return allFiles().filter(file => {
      const record = recordFor(file);
      if (library.filter !== 'all' && (!record || (record.folderId || 'unfiled') !== library.filter)) return false;
      if (status === 'analyzed' && !hasResult(record)) return false;
      if (status === 'completed' && record?.status !== 'completed') return false;
      if (status === 'pending' && record) return false;
      if (status === 'failed' && record?.status !== 'failed') return false;
      if (status === 'subtitle-incomplete' && !translationNeedsRecovery(record)) return false;
      return !query || [file.name, file.path, record?.summary, record?.plot, record?.dialogueSummary, ...labels(record)].join(' ').toLowerCase().includes(query);
    });
  }

  function applyLibrary(snapshot) {
    if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < library.revision
      || !Array.isArray(snapshot.folders) || !Array.isArray(snapshot.hiddenIds) || !Array.isArray(snapshot.hiddenPaths)) return false;
    library.revision = snapshot.revision;
    library.folders = [...snapshot.folders].sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    library.trashCount = snapshot.trashCount;
    library.error = snapshot.error || '';
    library.hiddenIds = new Set(snapshot.hiddenIds);
    library.hiddenPaths = new Set(snapshot.hiddenPaths.map(pathKey));
    if (!['all', 'unfiled'].includes(library.filter) && !library.folders.some(folder => folder.id === library.filter)) library.filter = 'all';
    for (const [key, record] of state.records) if (library.hiddenIds.has(record.id)) {
      state.records.delete(key);
      state.selected.delete(key);
    }
    for (const id of library.hiddenIds) state.recordLineage.delete(id);
    if (library.hiddenIds.has(state.detailId) && $('catalogDetail').open) $('catalogDetail').close();
    return true;
  }

  function applySavedResults(data, replace = false) {
    const revision = library.revision;
    if (data.organization && !applyLibrary(data.organization)) return false;
    const results = Array.isArray(data.results) ? data.results : [];
    if (replace || revision >= 0 && library.revision > revision) {
      const ids = new Set(results.map(record => record.id));
      for (const [key, record] of state.records) if (!ids.has(record.id)) state.records.delete(key);
    }
    if (data.organization) {
      library.folderByPath = new Map(results.map(record => [pathKey(record.path), record.folderId || '']));
      for (const [key, record] of state.records) if (library.folderByPath.has(key)) record.folderId = library.folderByPath.get(key);
    }
    mergeRecords(results);
    return true;
  }

  function selectedLibraryResults(completedOnly = false) {
    return state.filtered.filter(file => state.selected.has(pathKey(file.path))).map(recordFor)
      .filter(record => record && (!completedOnly || record.status === 'completed'));
  }

  function renderLibraryControls() {
    const tabs = $('catalogFolderTabs');
    if (!tabs) return;
    const enabled = library.revision >= 0 && !library.error;
    const current = library.folders.find(folder => folder.id === library.filter);
    const navKey = JSON.stringify([library.folders, library.filter]);
    if (library.navKey !== navKey) {
      library.navKey = navKey;
      const activeTab = document.activeElement?.dataset?.libraryFolder;
      const buttons = [{ id: 'all', name: '전체' }, { id: 'unfiled', name: '미분류' }, ...library.folders].map(folder => {
        const button = make('button', 'btn btn-secondary', folder.name);
        button.type = 'button';
        button.dataset.libraryFolder = folder.id;
        button.setAttribute('aria-pressed', String(folder.id === library.filter));
        button.addEventListener('click', () => {
          if (library.filter === folder.id) return;
          library.filter = folder.id;
          if (folder.id !== 'all') $('catalogShowSaved').checked = true;
          state.selected.clear();
          state.page = 0;
          render();
        });
        return button;
      });
      tabs.replaceChildren(...buttons);
      if (activeTab) buttons.find(button => button.dataset.libraryFolder === activeTab)?.focus();
      const destination = $('catalogFolderDestination');
      const previous = destination.value;
      destination.replaceChildren(...[{ id: '', name: '미분류' }, ...library.folders].map(folder => {
        const option = make('option', '', folder.name);
        option.value = folder.id;
        return option;
      }));
      destination.value = library.folders.some(folder => folder.id === previous) ? previous : '';
    }
    const locked = !enabled || library.busy;
    $('catalogFolderNew').disabled = locked;
    $('catalogTrashOpen').disabled = locked;
    $('catalogTrashOpen').textContent = library.trashCount ? `휴지통 (${library.trashCount})` : '휴지통';
    for (const id of ['catalogFolderRename', 'catalogFolderRemove']) {
      $(id).classList.toggle('hidden', !current);
      $(id).disabled = locked || !current;
    }
    const moveCount = selectedLibraryResults().length;
    const trashCount = selectedLibraryResults(true).length;
    $('catalogFolderDestination').disabled = locked || !moveCount;
    $('catalogFolderMove').disabled = locked || !moveCount;
    $('catalogFolderMove').textContent = moveCount ? `폴더로 이동 (${moveCount})` : '폴더로 이동';
    $('catalogTrashSelected').disabled = locked || !trashCount;
    $('catalogTrashSelected').textContent = trashCount ? `선택한 완료 결과 삭제 (${trashCount})` : '선택한 완료 결과 삭제';
    $('catalogLibraryError').textContent = library.error || '';
    $('catalogLibraryError').classList.toggle('hidden', !library.error);
  }

  async function changeLibrary(endpoint, options, message, target = 'catalogNotice') {
    if (library.busy) return false;
    library.busy = true;
    renderLibraryControls();
    $('catalogManageConfirm').disabled = true;
    $('catalogManageError').classList.add('hidden');
    let applied = false;
    const setMessage = (value, error) => {
      if (target === 'catalogNotice') notice(value, error);
      else {
        $(target).textContent = value;
        $(target).classList.toggle('hidden', !value);
      }
    };
    try {
      const result = await request('/api/analysis/library' + endpoint, options);
      applyLibrary(result.organization);
      applied = result;
      const saved = await request('/api/analysis/results?view=summary');
      if (applySavedResults(saved, true)) state.autoSavedCount = saved.results.length;
      notice(message);
    } catch (error) {
      setMessage(applied ? `변경을 저장했습니다. 목록을 새로 고쳐 주세요. ${error.message}` : error.message, true);
    } finally {
      library.busy = false;
      $('catalogManageConfirm').disabled = false;
      render();
    }
    return applied;
  }

  function openLibraryAction(kind, trigger) {
    if (library.busy || library.revision < 0 || library.error) return;
    const folder = library.folders.find(item => item.id === library.filter);
    const ids = kind === 'trash' ? selectedLibraryResults(true).map(record => record.id) : [];
    if (kind === 'trash' ? !ids.length : kind !== 'create' && !folder) return;
    const hasName = kind === 'create' || kind === 'rename';
    const title = { create: '새 폴더', rename: '폴더 이름 바꾸기', remove: '폴더 삭제', trash: '분석 결과 삭제' };
    library.action = { kind, folder, ids, trigger };
    $('catalogManageTitle').textContent = title[kind];
    $('catalogManageText').textContent = kind === 'trash'
      ? `선택한 영상 ${ids.length}개의 분석 결과를 이전 분석본과 함께 휴지통으로 옮깁니다. 원본 영상과 영상 폴더에 저장된 자막은 그대로 유지됩니다.`
      : kind === 'remove' ? `‘${folder.name}’ 폴더를 삭제합니다. 폴더에 있던 분석 결과는 미분류로 이동합니다.` : '';
    $('catalogManageNameField').classList.toggle('hidden', !hasName);
    $('catalogManageName').disabled = !hasName;
    $('catalogManageName').required = hasName;
    $('catalogManageName').value = kind === 'rename' ? folder.name : '';
    $('catalogManageError').classList.add('hidden');
    $('catalogManageConfirm').textContent = kind === 'trash' ? '휴지통으로 이동' : kind === 'remove' ? '폴더 삭제' : '저장';
    $('catalogManageDialog').showModal();
    (hasName ? $('catalogManageName') : $('catalogManageCancel')).focus();
  }

  async function showTrash(page) {
    const revision = ++library.trashRequest;
    const list = $('catalogTrashItems');
    $('catalogTrashStatus').textContent = '휴지통을 불러오는 중…';
    $('catalogTrashStatus').classList.remove('catalog-error');
    try {
      const data = await request(`/api/analysis/library/trash?page=${page}`);
      if (revision !== library.trashRequest) return;
      const rows = data.entries.map(entry => {
        const item = make('li');
        const name = make('span', '', entry.name);
        name.append(make('small', '', `${new Date(entry.deletedAt).toLocaleString()} · 결과 ${entry.resultCount}개`));
        const restore = make('button', 'btn btn-secondary', '복원');
        restore.type = 'button';
        restore.setAttribute('aria-label', `${entry.name} 분석 결과 복원`);
        restore.addEventListener('click', async () => {
          restore.disabled = true;
          const restored = await changeLibrary(`/trash/${encodeURIComponent(entry.id)}/restore`, jsonOptions('POST', {}),
            '선택한 분석 결과를 복원했습니다.', 'catalogTrashStatus');
          if (restored && $('catalogTrashDialog').open) await showTrash(library.trashPage);
          else restore.disabled = false;
        });
        item.append(name, restore);
        return item;
      });
      library.trashPage = data.page;
      list.replaceChildren(...rows);
      $('catalogTrashStatus').textContent = data.total ? `영상 ${data.total}개의 결과가 보관되어 있습니다.` : '휴지통이 비어 있습니다.';
      $('catalogTrashPrev').disabled = data.page === 0;
      $('catalogTrashNext').disabled = (data.page + 1) * data.limit >= data.total;
      $('catalogTrashPage').textContent = data.total ? `${data.page + 1} / ${Math.ceil(data.total / data.limit)}` : '';
    } catch (error) {
      if (revision !== library.trashRequest) return;
      $('catalogTrashStatus').classList.add('catalog-error');
      $('catalogTrashStatus').textContent = error.message;
    }
  }

  function exportRecords() {
    const files = state.selected.size
      ? catalogSort.sortFiles(allFiles().filter(file => state.selected.has(pathKey(file.path))), recordFor, $('catalogSort').value)
      : state.filtered;
    return files.map(recordFor).filter(hasResult);
  }

  function fileActivity(file) {
    const key = pathKey(file.path);
    const pending = state.pendingRequest;
    if (pending?.keys.has(key)) return { active: true, label: `${taskLabel(pending)} 요청 중…`, detail: '서버 응답을 기다리고 있습니다.', percent: null, tone: 'active' };
    const job = state.job;
    const repairPath = job?.source === 'repair' ? findRecord(job.repairOf)?.path : '';
    const knownTarget = state.jobTargets.id === job?.id && state.jobTargets.keys.has(key);
    const attempt = job?.results?.find(record => pathKey(record.path) === key);
    if (isActive(job) && !attempt) {
      let currentPath = job.currentFilePath || repairPath || (job.source === 'auto-pick' && state.autoPick?.activeJob?.id === job.id ? state.autoPick.activeAutoPath : '');
      // Older servers only supplied a name. Use it only when it identifies
      // exactly one file; duplicate names must never mark the wrong row busy.
      if (!currentPath && job.currentFile) {
        const matches = allFiles().filter(candidate => candidate.name === job.currentFile);
        if (matches.length === 1) currentPath = matches[0].path;
      }
      const current = currentPath && pathKey(currentPath) === key;
      if (current || knownTarget) {
        const repair = job.source === 'repair';
        const action = taskLabel(job);
        const waiting = job.status === 'queued' || (!current && !!currentPath);
        const cancelling = job.status === 'cancelling';
        const percent = !waiting && Number.isFinite(job.percent) ? Math.max(0, Math.min(100, Math.round(job.percent))) : null;
        return { active: true, tone: 'active', percent,
          label: cancelling ? `${action} 중지 중…` : waiting ? `${action} 대기 중` : `${action} 중…`,
          detail: cancelling ? '현재 작업을 안전하게 중지하고 있습니다.' : waiting ? '앞선 작업이 끝나면 시작합니다.' : [job.stage || '분석을 준비하고 있습니다.', phaseTimingText(job)].filter(Boolean).join(' · ') };
      }
    }
    const queued = state.queue?.pending?.find(file => pathKey(file.path) === key);
    if (queued) return { active: false, tone: 'queued', label: state.queue.paused ? '대기 · 일시 중지됨'
      : queued.source === 'repair' ? queued.operation === 'translation-only' ? '자막 번역 복구 대기' : '영상 복구 대기' : '분석 대기',
      detail: `대기 순서 ${queued.position || state.queue.pending.indexOf(queued) + 1}번${queued.status === 'disabled' ? ' · 뽑은 영상 자동 분석 꺼짐' : ''}` };
    if (state.requestFailure?.keys.has(key)) return { active: false, tone: 'failed',
      label: `${taskLabel(state.requestFailure)} 요청 실패`, detail: state.requestFailure.message };
    const repair = job?.source === 'repair';
    if (job && !isActive(job) && (knownTarget || (repairPath && pathKey(repairPath) === key) || attempt)) {
      const current = recordFor(file);
      if (current && attempt) {
        const savedTime = record => Math.max(0, ...[record.savedAt, record.analyzedAt, record.editedAt]
          .map(value => Date.parse(value || '')).filter(Number.isFinite));
        const sourceCount = record => record.transcript?.length ?? record.transcriptCount ?? 0;
        const sourceHash = record => record.subtitleTranslationSourceFingerprint || record.subtitleTranslationProgress?.sourceFingerprint;
        const sameSource = sourceCount(current) > 0 && sourceCount(current) === sourceCount(attempt)
          && (Array.isArray(current.transcript) && Array.isArray(attempt.transcript)
            ? JSON.stringify(current.transcript.map(cue => [cue.id ?? null, cue.start, cue.end, cue.text]))
              === JSON.stringify(attempt.transcript.map(cue => [cue.id ?? null, cue.start, cue.end, cue.text]))
            : typeof sourceHash(current) === 'string' && /^[a-f0-9]{64}$/i.test(sourceHash(current))
              && typeof sourceHash(attempt) === 'string' && sourceHash(current).toLowerCase() === sourceHash(attempt).toLowerCase());
        const translatedCount = record => {
          const total = sourceCount(record);
          if (Number.isSafeInteger(record.subtitleTranslatedCount) && record.subtitleTranslatedCount >= 0
            && record.subtitleTranslatedCount <= total && typeof record.subtitleTranslationSourceFingerprint === 'string'
            && /^[a-f0-9]{64}$/i.test(record.subtitleTranslationSourceFingerprint)) return record.subtitleTranslatedCount;
          if (record.catalogView === 'summary') return null;
          if (hasTranslatedSubtitles(record) && record.subtitleTranslation.every((cue, index) => cue.id === undefined || cue.id === record.transcript[index]?.id)) return total;
          const partial = record.subtitleTranslationPartial, progress = record.subtitleTranslationProgress;
          const indexes = partialSourceIndexes(record);
          return Array.isArray(partial) && indexes && progress.language === 'ko' && progress.complete === false
            && progress.totalCues === total && progress.completedCues === partial.length
            && typeof progress.sourceFingerprint === 'string' && /^[a-f0-9]{64}$/i.test(progress.sourceFingerprint)
            && partialCuesMatchSource(record, indexes) ? partial.length : null;
        };
        const retained = translatedCount(current), attempted = translatedCount(attempt);
        if (savedTime(current) > savedTime(attempt) || sameSource && retained !== null && attempted !== null && retained > attempted) {
          return completedTranslationRepair(current);
        }
      }
      if (attempt && healthFor(attempt).completion?.subtitleSaveFailed) return { active: false, tone: 'partial',
        label: healthLabel(attempt), detail: healthFor(attempt).reason };
      if (attempt?.subtitleRepairStatus === 'failed' && subtitleCounts(attempt)?.complete) return { active: false, tone: 'partial',
        label: '기존 한국어 자막 완료 · 최근 재번역 실패', detail: attempt.subtitleError || '기존 완성 자막은 보관되어 있습니다. 최근 재번역 요청은 실패했습니다.' };
      if (processedSubtitleGaps(attempt)) return { active: false, tone: 'partial',
        label: subtitleCounts(attempt).pending > 0 ? `전체 구간 처리 완료 · ${subtitleCounts(attempt).pending.toLocaleString()}구간 확인 필요`
          : '전체 구간 처리 완료 · 최종 번역 검수 확인 필요', detail: healthFor(attempt).reason };
      if (attempt && (translationNeedsRecovery(attempt) || attempt.subtitleRepairStatus === 'failed')) return { active: false, tone: 'partial',
        label: attempt.subtitleError || job.status === 'cancelled' ? '한국어 자막 번역 중단 · 복구 필요' : '한국어 자막 미번역 · 복구 필요',
        detail: attempt.subtitleError || detailRepairNote(attempt) };
      if (attempt && job.operation !== 'translation-only' && completedTranslationRepair(attempt)) return completedTranslationRepair(attempt);
      if (job.operation === 'translation-only' && attempt?.subtitleRepairStatus === 'completed') return { active: false,
        tone: attempt.status === 'completed' ? 'ready' : 'partial', label: completedTranslationRepair(attempt)?.label || '한국어 자막 번역 복구 완료',
        detail: completedTranslationRepair(attempt)?.detail || '저장된 원문 대사의 번역을 마쳤습니다. 원문 음성의 누락·신뢰도 경고는 별도로 유지됩니다.' };
      if (attempt && ['ready', 'extraction-only'].includes(healthFor(attempt).code)) return null;
      if (job.status === 'failed' || job.status === 'cancelled') return { active: false, tone: job.status === 'failed' ? 'failed' : 'partial',
        label: `${repair ? '복구' : '분석'} ${job.status === 'failed' ? '실패' : '중지됨'}`, detail: job.error || '기존에 저장한 결과는 보관됩니다.' };
      if (attempt && ['failed', 'partial', 'summary-missing'].includes(healthFor(attempt).code)) return { active: false,
        tone: healthFor(attempt).code === 'failed' ? 'failed' : 'partial', label: `${repair ? '복구' : '분석'} ${healthFor(attempt).code === 'failed' ? '실패' : '일부 완료'}`,
        detail: attempt.error || healthFor(attempt).reason };
    }
    return completedTranslationRepair(recordFor(file) || file);
  }

  function activityText(activity) {
    return `${activity.detail}${Number.isFinite(activity.percent) ? ` · ${activity.percent}%` : ''}`;
  }

  function setActivityProgress(progress, activity) {
    progress.max = 100;
    if (Number.isFinite(activity.percent)) progress.value = activity.percent;
    else progress.removeAttribute('value');
  }

  function renderDetailActivity() {
    if (state.detailLoading) return;
    if (!$('catalogDetail').open) return;
    const record = findRecord(state.detailId);
    if (!record) {
      const latest = state.records.get(pathKey(state.detailPath));
      if (latest) openDetail(latest.id);
      return;
    }
    if (record.catalogView === 'summary') { openDetail(record.id); return; }
    const activity = fileActivity(record);
    renderDetailRecovery(record, activity);
    $('catalogDetailRepair').textContent = repairButtonText(record, '원문부터 다시 분석', activity);
    $('catalogDetailRepair').title = '저장된 원문을 재사용하지 않고 영상 전체의 음성 인식과 구간 산정부터 다시 시작합니다. 기존 결과는 보관합니다.';
    $('catalogSubtitleRepair').textContent = repairButtonText(record, translationRepairLabel(record), activity);
    $('catalogSubtitleRepair').title = translationRepairTitle(record);
    $('catalogDetailHealth').classList.toggle('catalog-activity-health', activity?.active === true);
    $('catalogDetailProgress').classList.toggle('hidden', !activity?.active);
    if (activity) {
      $('catalogDetailHealth').textContent = activity.label;
      $('catalogDetailRepairNote').textContent = `${activityText(activity)} 기존 결과와 이미지는 보관됩니다.`;
      if (activity.active) setActivityProgress($('catalogDetailProgress'), activity);
      state.detailActivityPath = pathKey(record.path);
    } else if (state.detailActivityPath === pathKey(record.path)) {
      $('catalogDetailHealth').textContent = healthLabel(record);
      $('catalogDetailRepairNote').textContent = detailRepairNote(record);
      state.detailActivityPath = '';
    }
    if ($('catalogTranscript').dataset.translationActive !== String(translationInProgress(record))) renderTranscript(record);
  }

  function updateSelectionUI() {
    renderLibraryControls();
    const selectedVisible = state.filtered.filter(file => state.selected.has(pathKey(file.path))).length;
    const selectAll = $('catalogSelectAll');
    selectAll.checked = state.filtered.length > 0 && selectedVisible === state.filtered.length;
    selectAll.indeterminate = selectedVisible > 0 && selectedVisible < state.filtered.length;
    selectAll.disabled = state.filtered.length === 0;
    const analyzed = allFiles().filter(file => hasResult(recordFor(file))).length;
    $('catalogCounts').textContent = `목록 ${allFiles().length.toLocaleString()}개 · 결과 ${analyzed.toLocaleString()}개 · 선택 ${state.selected.size.toLocaleString()}개`;
    const incompleteCount = [...state.records.values()].filter(translationNeedsRecovery).length;
    $('catalogSubtitleIncomplete').textContent = `자막 미완료 ${incompleteCount.toLocaleString()}개`;
    $('catalogSubtitleIncomplete').disabled = !incompleteCount && $('catalogStatusFilter').value !== 'subtitle-incomplete';
    $('catalogSubtitleIncomplete').setAttribute('aria-pressed', String($('catalogStatusFilter').value === 'subtitle-incomplete'));
    $('catalogClearSelection').disabled = !state.selected.size;
    const modeUnavailable = $('catalogMode').value === 'codex' && !codexReady();
    $('catalogAnalyze').disabled = !state.selected.size || isActive(state.job) || state.starting || !state.config || state.config.tools?.available === false || modeUnavailable;
    $('catalogAnalyze').title = state.config?.tools?.available === false ? 'FFmpeg와 FFprobe를 설치해야 분석할 수 있습니다.' : modeUnavailable ? codexUnavailableReason() : '';
    $('catalogQueueAdd').disabled = !state.selected.size || state.queueBusy || state.queueUnsupported || !state.settingsReady || !state.config || state.config.tools?.available === false || modeUnavailable;
    $('catalogQueueAdd').textContent = state.queueBusy ? '대기열 저장 중…' : `＋ 선택 영상 대기 추가${state.selected.size ? ` (${state.selected.size})` : ''}`;
    $('catalogQueueAdd').title = isActive(state.job) ? '현재 분석을 계속하면서 선택한 영상을 다음 대기열에 추가합니다.' : '현재 설정으로 선택 영상을 차례대로 분석합니다.';
    const exportCount = exportRecords().length;
    $('catalogExport').disabled = !exportCount || state.exporting || isActive(state.job);
    $('catalogExport').title = isActive(state.job) ? '분석이 끝나면 엑셀로 저장할 수 있습니다.' : '';
    $('catalogExport').textContent = state.exporting ? '엑셀 생성 중…' : `${state.selected.size ? '선택 결과' : '검색 결과'} 엑셀 저장${exportCount ? ` (${exportCount})` : ''}`;
    $('catalogSave').disabled = state.saving || isActive(state.job);
    $('catalogDetailRepair').disabled = repairButtonDisabled(findRecord(state.detailId));
    document.querySelectorAll('.catalog-repair-button').forEach(button => {
      const id = button.dataset.translationRepairId || button.dataset.repairRecordId;
      button.disabled = repairButtonDisabled(findRecord(id), Boolean(button.dataset.translationRepairId));
    });
    document.querySelectorAll('.catalog-save-retry').forEach(button => { button.disabled = state.starting || isActive(state.job)
      || state.subtitleFolderSaving || state.subtitleDownloading || !state.config; });
    document.querySelectorAll('.catalog-plan-action').forEach(button => {
      const record = findRecord(button.dataset.recoveryRecordId), action = primaryRecoveryAction(record);
      button.disabled = recoveryActionDisabled(record, action);
      if (state.recoveryChecks.has(record?.id)) button.textContent = '해결 방법 확인 중…';
    });
    document.querySelectorAll('.catalog-enqueue-button').forEach(button => { button.disabled = state.queueBusy || state.queueUnsupported || !state.settingsReady || !state.config || state.config.tools?.available === false || modeUnavailable; });
    renderDetailActivity();
    const detail = findRecord(state.detailId);
    $('catalogSubtitleRepair').disabled = repairButtonDisabled(detail, true)
      || !(Array.isArray(detail?.transcript) && detail.transcript.length || detail?.transcriptCount > 0);
    $('catalogSubtitleSaveFolder').disabled = state.subtitleFolderSaving || state.subtitleDownloading || state.starting || isActive(state.job)
      || !detail || !(hasTranslatedSubtitles(detail) || partialTranslatedSubtitles(detail).length);
    if (state.detailLoading) {
      for (const key of ['catalogSave', 'catalogDetailRepair', 'catalogDetailPrimaryRepair', 'catalogSubtitleRepair', 'catalogSubtitleSrt', 'catalogSubtitleVtt', 'catalogSubtitleSaveFolder']) $(key).disabled = true;
    }
  }

  function render() {
    renderInterruptedJobs();
    state.filtered = catalogSort.sortFiles(filteredFiles(), recordFor, $('catalogSort').value);
    const pageCount = Math.max(1, Math.ceil(state.filtered.length / PAGE_SIZE));
    state.page = Math.min(state.page, pageCount - 1);
    const start = state.page * PAGE_SIZE;
    const visible = state.filtered.slice(start, start + PAGE_SIZE);
    const fragment = document.createDocumentFragment();

    if (!visible.length) {
      const row = make('tr');
      const cell = make('td', 'catalog-empty');
      cell.colSpan = 7;
      cell.append(make('strong', '', allFiles().length ? '검색 결과가 없습니다.' : '영상 목록을 만들어 보세요.'), make('p', '', allFiles().length ? '검색어나 상태 필터를 바꾸면 다른 영상을 볼 수 있습니다.' : '위에서 폴더를 스캔한 뒤 영상을 선택해 분석하세요. 저장된 분석 결과는 다시 열어도 남아 있습니다.'));
      row.append(cell);
      fragment.append(row);
    }

    visible.forEach(file => {
      const record = recordFor(file);
      const activity = fileActivity(file);
      const key = pathKey(file.path);
      const row = make('tr');
      row.setAttribute('aria-busy', String(activity?.active === true));
      if (activity?.active) row.classList.add('catalog-row-active');
      if (state.selected.has(key)) row.classList.add('catalog-row-selected');
      const selectCell = make('td', 'catalog-select-cell');
      const checkbox = make('input');
      checkbox.type = 'checkbox';
      checkbox.checked = state.selected.has(key);
      checkbox.setAttribute('aria-label', `${file.name} 선택`);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) state.selected.add(key); else state.selected.delete(key);
        row.classList.toggle('catalog-row-selected', checkbox.checked);
        updateSelectionUI();
      });
      selectCell.append(checkbox);

      const nameCell = make('td', 'catalog-name-cell');
      const name = make(record ? 'button' : 'strong', 'catalog-file-name', file.name || file.path);
      if (record) {
        name.type = 'button';
        name.dataset.recordId = String(record.id);
        name.title = '상세 내용과 이미지 보기';
        name.addEventListener('click', () => openDetail(record.id));
      }
      const path = make('span', 'catalog-file-path', file.path);
      path.title = file.path;
      nameCell.append(name, path);
      const folder = library.folders.find(folder => folder.id === record?.folderId);
      if (folder && library.filter === 'all') nameCell.append(make('span', 'catalog-folder-label', folder.name));
      if (record?.duration != null) nameCell.append(make('span', 'catalog-file-duration', time(record.duration)));
      const actions = make('div', 'catalog-file-actions');
      const play = make('button', 'btn-mini play catalog-play-button', '▶ 재생');
      play.type = 'button';
      play.title = '이 PC의 기본 동영상 플레이어로 재생';
      play.setAttribute('aria-label', `${file.name || '영상'} 재생`);
      play.disabled = !file.path;
      play.addEventListener('click', async () => {
        if (play.disabled) return;
        play.disabled = true;
        try { await playVideo(file.path); }
        finally { play.disabled = !file.path; }
      });
      actions.append(play);
      const enqueue = make('button', 'btn-mini catalog-enqueue-button', '＋ 대기');
      enqueue.type = 'button';
      enqueue.setAttribute('aria-label', `${file.name || '영상'} 분석 대기열에 추가`);
      enqueue.addEventListener('click', () => enqueueFiles([file.path]));
      actions.append(enqueue);
      if (record) {
        const details = make('button', 'catalog-detail-link', '상세 보기 →');
        details.type = 'button';
        details.setAttribute('aria-label', `${file.name} 상세 보기`);
        details.addEventListener('click', () => openDetail(record.id));
        actions.append(details);
      }
      nameCell.append(actions);

      const summaryCell = make('td');
      summaryCell.append(make('p', 'catalog-text-clamp', record?.summary || record?.plot || (record ? healthFor(record).reason : '분석 대기')));
      const labelsCell = make('td');
      const tags = make('div', 'catalog-labels');
      labels(record).forEach(label => tags.append(make('span', 'catalog-label', label)));
      if (!tags.childNodes.length) tags.append(make('span', 'catalog-muted', '—'));
      labelsCell.append(tags);
      const dialogueCell = make('td');
      const subtitlePanel = subtitleCountPanel(record, activity);
      dialogueCell.append(subtitlePanel);
      dialogueCell.append(make('p', 'catalog-text-clamp', record?.dialogueSummary || ((record?.transcriptCount ?? record?.transcript?.length) ? `대사 / 자막 ${(record.transcriptCount ?? record.transcript.length).toLocaleString()}구간 · 상세에서 확인` : '—')));

      const framesCell = make('td');
      const strip = make('div', 'catalog-frame-strip');
      frames(record).slice(0, 3).forEach(frame => {
        const button = make('button', 'catalog-frame-thumb');
        button.type = 'button';
        button.setAttribute('aria-label', `${file.name} ${time(frame.timestamp)} 장면 확대`);
        const image = make('img');
        image.src = frameUrl(record, frame);
        image.alt = frame.caption || `${time(frame.timestamp)} 장면`;
        image.loading = 'lazy';
        image.addEventListener('error', () => { image.replaceWith(make('span', 'catalog-image-error', '이미지 없음')); }, { once: true });
        button.append(image, make('span', '', time(frame.timestamp)));
        button.addEventListener('click', () => openZoom(record, frame));
        strip.append(button);
      });
      if (frames(record).length > 3) {
        const more = make('button', 'catalog-more-frames', `+${frames(record).length - 3}장`);
        more.type = 'button';
        more.setAttribute('aria-label', `${file.name} 대표 이미지 ${frames(record).length}장 모두 보기`);
        more.addEventListener('click', () => openDetail(record.id));
        strip.append(more);
      }
      if (!frames(record).length) strip.append(make('span', 'catalog-muted', '—'));
      framesCell.append(strip);

      const statusCell = make('td');
      [[selectCell, 'catalogColumnSelect'], [nameCell, 'catalogColumnFile', '영상 파일'],
        [summaryCell, 'catalogColumnSummary', '줄거리 / 요약'], [labelsCell, 'catalogColumnLabels', '라벨'],
        [dialogueCell, 'catalogColumnDialogue', '한국어 자막 / 대사 요약'], [framesCell, 'catalogColumnFrames', '대표 이미지'],
        [statusCell, 'catalogColumnStatus', '상태']].forEach(([cell, header, label]) => {
        cell.setAttribute('headers', header);
        if (label) cell.setAttribute('data-label', label);
      });
      const statusText = activity?.label || healthLabel(record);
      const healthCode = healthFor(record).code;
      const statusTone = activity?.tone || (healthCode === 'failed' ? 'failed'
        : translationNeedsRecovery(record) || ['partial', 'summary-missing'].includes(healthCode) ? 'partial' : record?.status || 'pending');
      statusCell.append(make('span', `catalog-status catalog-status-${statusTone}`, statusText));
      if (activity) {
        const stage = make('small', 'catalog-row-stage', activityText(activity));
        stage.setAttribute('role', 'status');
        statusCell.append(stage);
        if (activity.active) {
          const progress = make('progress', 'catalog-row-progress');
          progress.setAttribute('aria-label', `${file.name || '영상'} 분석 진행률`);
          setActivityProgress(progress, activity);
          statusCell.append(progress);
        }
        if (record) statusCell.append(make('small', 'catalog-row-previous', `이전 결과: ${healthLabel(record)}`));
      }
      if (record?.savedAt && hasResult(record)) statusCell.append(make('small', 'catalog-saved-badge', '이 PC에 저장됨'));
      if (record?.warnings?.length) {
        const warning = make('small', 'catalog-row-warning', `확인 ${record.warnings.length}건`);
        warning.title = record.warnings.join('\n');
        statusCell.append(warning);
      }
      if (record?.error) statusCell.title = record.error;
      const recovery = recoveryFor(record);
      const guidance = recoveryGuidance(record);
      if (guidance) statusCell.append(guidance);
      if (record && (recovery || healthFor(record).repairable !== false)) {
        const extra = make('details', 'catalog-extra-actions');
        extra.append(make('summary', '', '추가 작업'));
        const action = primaryRecoveryAction(record);
        const repair = make('button', 'catalog-detail-link catalog-repair-button', repairButtonText(record, '원문부터 다시 분석', activity));
        repair.type = 'button';
        repair.dataset.repairRecordId = String(record.id);
        repair.title = '저장된 원문을 재사용하지 않고 영상 전체의 음성 인식과 구간 산정부터 다시 시작합니다. 기존 결과는 보관합니다.';
        repair.setAttribute('aria-label', `${file.name} 원문부터 다시 분석`);
        repair.disabled = repairButtonDisabled(record);
        repair.addEventListener('click', () => repairResult(record.id));
        extra.append(repair);
        if (action?.serverPlan) statusCell.append(recoveryButton(record, action));
        if (!action?.serverPlan && action?.kind === 'analysis') {
          const primary = make('button', 'catalog-detail-link catalog-repair-button catalog-analysis-recovery', repairButtonText(record, action.label, activity));
          primary.type = 'button'; primary.dataset.repairRecordId = String(record.id); primary.disabled = repairButtonDisabled(record);
          primary.addEventListener('click', () => repairResult(record.id));
          statusCell.append(primary);
        }
        const counts = subtitleCounts(record);
        if (!recovery && counts?.subtitleSaveFailed && counts.completed > 0) {
          const save = make('button', 'catalog-detail-link catalog-save-retry', '자막 파일 다시 저장');
          save.type = 'button'; save.dataset.recordId = String(record.id);
          save.title = '저장된 한국어 자막을 영상 폴더에 다시 저장합니다. 음성 인식이나 번역을 요청하지 않습니다.';
          save.disabled = state.starting || isActive(state.job) || state.subtitleFolderSaving || state.subtitleDownloading || !state.config;
          save.addEventListener('click', () => saveSubtitlesInFolder(record.id));
          statusCell.append(save);
        }
        if (record.transcript?.length || record.transcriptCount > 0) {
          const translate = make('button', 'catalog-detail-link catalog-repair-button', repairButtonText(record, translationRepairLabel(record, true), activity));
          translate.type = 'button'; translate.title = translationRepairTitle(record);
          translate.dataset.translationRepairId = String(record.id);
          translate.disabled = repairButtonDisabled(record, true);
          translate.addEventListener('click', () => repairTranslation(record.id));
          if (!recovery && translationNeedsRecovery(record)) {
            translate.classList.add('catalog-subtitle-repair');
            subtitlePanel.append(translate);
          } else {
            translate.textContent = repairButtonText(record, '한국어 자막 다시 번역', activity);
            extra.append(translate);
          }
        }
        statusCell.append(extra);
      }
      row.append(selectCell, nameCell, summaryCell, labelsCell, dialogueCell, framesCell, statusCell);
      fragment.append(row);
    });

    $('catalogRows').replaceChildren(fragment);
    $('catalogPageInfo').textContent = state.filtered.length ? `${(start + 1).toLocaleString()}–${Math.min(start + PAGE_SIZE, state.filtered.length).toLocaleString()} / ${state.filtered.length.toLocaleString()}개 · ${state.page + 1}/${pageCount}페이지` : '';
    $('catalogPrevPage').disabled = state.page === 0;
    $('catalogNextPage').disabled = state.page >= pageCount - 1;
    renderStorage();
    updateSelectionUI();
    renderWinnerAnalysis();
  }

  function settingsChanged(persist = true) {
    const mode = $('catalogMode').value;
    document.querySelectorAll('.catalog-summary-field').forEach(element => element.classList.toggle('hidden', mode === 'local'));
    document.querySelectorAll('.catalog-remote-field').forEach(element => element.classList.toggle('hidden', mode !== 'remote'));
    const notes = {
      local: '로컬 추출은 이미지와 원문 시간 자막을 정리합니다. 자동 줄거리와 한국어 번역 자막은 이 PC에서 분석 또는 분석 서버 방식을 선택하세요.',
      codex: '음성은 로컬에서 인식하고 대표 이미지와 대사를 로그인된 Codex로 요약합니다. 이미지와 대사는 ChatGPT 서비스로 전송됩니다. Codex 사용량 한도가 적용되며 이 채팅창과 별도 분석 작업입니다. 표본 이미지와 인식된 대사에 따라 요약의 정확도가 달라질 수 있습니다.',
      remote: '이 프로그램이 대표 이미지, 자막과 필요한 음성을 분석 서버 PC로 전송합니다. 서버 PC의 로그인된 Codex가 이미지와 대사를 ChatGPT 서비스로 보내 요약하며 서버 계정의 Codex 사용량 한도가 적용됩니다. 새 분석 중에는 분석 서버 PC와 프로그램이 켜져 있어야 합니다. 완료된 줄거리·전체 대사·이미지는 이 PC에 저장되어 서버 연결 없이 다시 볼 수 있습니다.'
    };
    $('catalogModeNote').textContent = notes[mode] || notes.local;
    $('catalogFrameCount').disabled = false;
    const qualityLabel = { accurate: '정확도 우선', fast: '속도 우선', turbo: '초고속 · 추가 검수 생략' }[subtitleQuality($('catalogSubtitleQuality').value)];
    $('catalogSettingsSummary').textContent = `${{ local: '로컬 추출', codex: '이 PC에서 자동 요약', remote: '분석 서버로 전송' }[mode] || '로컬 추출'}${mode === 'local' ? '' : ` · ${qualityLabel}`} · 영상 길이에 맞춰 자동 ${$('catalogFrameCount').value || 10}장`;
    $('catalogRemoteCheck').disabled = state.remoteChecking || state.connectionForgetting || !$('catalogRemoteUrl').value.trim() || !currentConnectionCode();
    renderConnection();
    if (persist) {
      state.hasModePreference = true;
      try {
        localStorage.setItem('video_catalog_settings', JSON.stringify({ mode, frameCount: $('catalogFrameCount').value, remoteUrl: savedRemoteOrigin($('catalogRemoteUrl').value), transcribeAudio: $('catalogTranscribe').checked, transcriptLanguage: transcriptLanguage($('catalogTranscriptLanguage').value), subtitleLanguage: $('catalogTranslateSubtitles').checked ? 'ko' : 'original', subtitleQuality: subtitleQuality($('catalogSubtitleQuality').value) }));
      } catch (_) { /* Preferences are optional when browser storage is unavailable. */ }
    }
    updateSelectionUI();
  }

  function restoreSettings() {
    $('catalogShowSaved').checked = true;
    $('catalogStatusFilter').value = 'all';
    $('catalogSearch').value = '';
    $('catalogConnectionCode').value = '';
    $('catalogSort').value = catalogSort.DEFAULT_ORDER;
    $('catalogTranscriptLanguage').value = 'auto';
    $('catalogTranslateSubtitles').checked = true;
    $('catalogSubtitleQuality').value = 'fast';
    try {
      $('catalogSort').value = catalogSort.normalizeOrder(localStorage.getItem(SORT_STORAGE_KEY));
    } catch (_) { /* Use completed-first ordering when browser storage is unavailable. */ }
    try {
      const saved = JSON.parse(localStorage.getItem('video_catalog_settings') || '{}');
      state.hasModePreference = ['local', 'codex', 'remote'].includes(saved.mode);
      $('catalogMode').value = state.hasModePreference ? saved.mode : 'local';
      $('catalogFrameCount').value = Number(saved.frameCount) >= 1 && Number(saved.frameCount) <= 20 ? saved.frameCount : 10;
      $('catalogRemoteUrl').value = savedRemoteOrigin(saved.remoteUrl);
      $('catalogTranscribe').checked = saved.transcribeAudio === true;
      $('catalogTranscriptLanguage').value = transcriptLanguage(saved.transcriptLanguage);
      $('catalogTranslateSubtitles').checked = saved.subtitleLanguage !== 'original';
      $('catalogSubtitleQuality').value = subtitleQuality(saved.subtitleQuality);
      // Remove an unsafe address saved by an older version without changing
      // the chosen mode or the raw address being edited during this session.
      if (typeof saved.remoteUrl === 'string' && saved.remoteUrl !== $('catalogRemoteUrl').value) {
        localStorage.setItem('video_catalog_settings', JSON.stringify({ mode: $('catalogMode').value, frameCount: $('catalogFrameCount').value, remoteUrl: $('catalogRemoteUrl').value, transcribeAudio: $('catalogTranscribe').checked, transcriptLanguage: transcriptLanguage($('catalogTranscriptLanguage').value), subtitleLanguage: $('catalogTranslateSubtitles').checked ? 'ko' : 'original', subtitleQuality: subtitleQuality($('catalogSubtitleQuality').value) }));
      }
    } catch (_) { /* Malformed preferences do not prevent use of the catalog. */ }
    settingsChanged(false);
  }

  function renderToolStatus() {
    const mode = $('catalogMode').value;
    $('catalogProviderStatus').textContent = mode === 'remote'
      ? '음성 인식과 자동 요약은 연결한 서버 PC에서 실행합니다. 이 PC에는 Codex나 음성 인식 환경을 설치하지 않아도 됩니다.'
      : mode === 'local' ? '로컬 추출에는 Codex 로그인이나 음성 인식 환경이 필요하지 않습니다.'
        : codexReady() ? `이 PC의 Codex 로그인과 로컬 음성 인식 준비 완료${codexPolicyLabel(state.config?.providers?.codex?.modelPolicy) ? ` · 요청 모델 ${codexPolicyLabel(state.config.providers.codex.modelPolicy)}` : ''}` : `이 PC 자동 요약: ${codexUnavailableReason()}`;
    $('catalogProviderStatus').classList.toggle('catalog-error', mode === 'codex' && !codexReady());
    if (state.config?.tools?.available === false) {
      $('catalogToolStatus').textContent = '분석 도구가 없습니다. FFmpeg와 FFprobe를 설치한 뒤 결과 불러오기를 눌러 주세요.';
      $('catalogToolStatus').classList.add('catalog-error');
      return;
    }
    const unavailable = mode === 'codex' && !codexReady();
    $('catalogToolStatus').textContent = unavailable ? codexUnavailableReason() : mode === 'remote'
      ? '이 PC는 영상 자료를 추출해 서버로 보내고 분석이 끝나면 결과와 이미지를 이 PC에 자동 저장합니다. 이 PC의 Codex 로그인이나 음성 인식 도구는 필요하지 않습니다.'
      : `FFmpeg / FFprobe 준비 완료${mode === 'codex' ? ' · Codex 로그인 / 로컬 음성 인식 준비 완료' : ''} · 분석 결과는 이 컴퓨터에 저장됩니다.`;
    $('catalogToolStatus').classList.toggle('catalog-error', unavailable);
  }

  async function copyText(value, message) {
    try {
      if (!value) throw new Error('복사할 값이 없습니다.');
      await navigator.clipboard.writeText(value);
      notice(message);
    } catch (_) { notice('자동 복사를 사용할 수 없습니다. 표시된 주소나 코드를 직접 선택해 복사하세요.', true); }
  }

  function renderHost(host = state.config?.host) {
    const running = !!host?.running;
    const ready = !!state.config && state.config.tools?.available !== false && codexReady();
    $('catalogHostStart').disabled = state.hostBusy || running || !ready;
    $('catalogHostStart').title = !ready ? codexUnavailableReason() : '';
    $('catalogHostStop').disabled = state.hostBusy || !running;
    $('catalogHostStart').textContent = state.hostBusy && !running ? '서버 시작 중…' : '분석 서버 시작';
    $('catalogHostStop').textContent = state.hostBusy && running ? '서버 중지 중…' : '서버 중지';
    const queueCount = Array.isArray(host?.queued) ? host.queued.length : Number(host?.queued) || 0;
    const activeCount = Array.isArray(host?.active) ? host.active.length : Number(host?.active) || (host?.active ? 1 : 0);
    const status = running ? `서버 실행 중 · 처리 ${activeCount}건 · 대기 ${queueCount}건${host?.error ? ` · ${host.error}` : ''}` : host?.error || (!ready ? codexUnavailableReason() : '서버 중지됨');
    $('catalogHostSummary').textContent = running ? '실행 중' : '중지됨';
    $('catalogHostStatus').textContent = status;
    $('catalogHostStatus').classList.toggle('catalog-error', !!host?.error || !ready);
    $('catalogHostConnection').classList.toggle('hidden', !running);
    const addresses = document.createDocumentFragment();
    (Array.isArray(host?.addresses) ? host.addresses : []).forEach(address => {
      const row = make('div', 'catalog-copy-row');
      const input = make('input');
      input.type = 'text';
      input.readOnly = true;
      input.value = String(address);
      input.setAttribute('aria-label', '다른 PC에 입력할 분석 서버 주소');
      const copy = make('button', 'btn btn-secondary', '주소 복사');
      copy.type = 'button';
      copy.addEventListener('click', () => copyText(input.value, '서버 주소를 복사했습니다. 다른 PC의 분석 설정에 입력하세요.'));
      row.append(input, copy);
      addresses.append(row);
    });
    if (!addresses.childNodes.length) addresses.append(make('span', 'catalog-muted', '공유기에 연결된 네트워크 주소를 찾지 못했습니다. PC의 네트워크 연결을 확인하세요.'));
    $('catalogHostAddresses').replaceChildren(addresses);
    $('catalogHostCode').value = running ? String(host?.connectionCode || '') : '';
    $('catalogHostCodeCopy').disabled = !$('catalogHostCode').value;
    if (!running) {
      $('catalogHostCode').type = 'password';
      $('catalogHostCodeReveal').textContent = '보기';
      $('catalogHostCodeReveal').setAttribute('aria-pressed', 'false');
    }
  }

  async function changeHost(action) {
    if (state.hostBusy) return;
    state.hostBusy = true;
    renderHost();
    try {
      const result = await request(`/api/analysis/host/${action}`, jsonOptions('POST', {}));
      if (state.config) state.config.host = result.host || result;
      notice(action === 'start' ? '분석 서버를 시작했습니다. 다른 PC에 아래 서버 주소와 연결 코드를 입력하세요.' : '분석 서버를 중지했습니다.');
    } catch (error) { notice(`서버 ${action === 'start' ? '시작' : '중지'} 실패 · ${error.message}`, true); }
    finally { state.hostBusy = false; renderHost(); }
  }

  function remoteOptions() {
    const remoteUrl = $('catalogRemoteUrl').value.trim();
    const connectionCode = currentConnectionCode();
    let parsed;
    try { parsed = new URL(remoteUrl); } catch (_) { throw new Error('서버 PC에 표시된 주소를 입력하세요. 예: http://192.168.0.10:3001'); }
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname)) throw new Error('서버 주소는 같은 공유기의 http:// 내부 IP 주소와 포트로 입력하세요.');
    if (!connectionCode) throw new Error('서버 PC에 표시된 연결 코드를 입력하세요.');
    return { remoteUrl: parsed.origin, connectionCode };
  }

  async function checkRemote() {
    if (state.remoteChecking || state.connectionForgetting) return;
    try {
      const options = remoteOptions();
      const revision = state.connectionRevision;
      state.remoteChecking = true;
      $('catalogRemoteStatus').textContent = '서버 연결 확인 중…';
      $('catalogRemoteStatus').classList.remove('catalog-error');
      settingsChanged(false);
      const result = await request('/api/analysis/remote/check', jsonOptions('POST', options));
      if (!result.ready) throw new Error(result.error || '서버의 분석 환경이 준비되지 않았습니다. 서버 PC에서 상태를 확인하세요.');
      if (!result.connection) {
        $('catalogRemoteStatus').textContent = '연결 확인 중 저장 설정이 바뀌었습니다. 연결 확인을 다시 눌러 주세요.';
        return;
      }
      // The backend stores only a successfully verified pair. Input edited while
      // the check was in flight stays untouched and is not resumed automatically.
      applyConnection(result.connection);
      if (state.connectionRevision === revision) {
        if (subtitleQuality($('catalogSubtitleQuality').value) === 'turbo' && !result.capabilities?.includes('turbo-subtitles-v1')) {
          $('catalogRemoteStatus').textContent = '연결 정보는 저장했습니다. 초고속 모드를 사용하려면 분석 서버 PC도 1.9.11 이상으로 업데이트하고 새 버전을 실행해 주세요.';
          $('catalogRemoteStatus').classList.add('catalog-error');
          return;
        }
        if (subtitleQuality($('catalogSubtitleQuality').value) === 'accurate' && !result.capabilities?.includes('subtitle-quality-v3')) {
          $('catalogRemoteStatus').textContent = '연결 정보는 저장했습니다. 긴 영상 재검수 개선을 사용하려면 분석 서버 PC도 1.6.6 이상으로 업데이트하고 새 버전을 실행해 주세요.';
          $('catalogRemoteStatus').classList.add('catalog-error');
          return;
        }
        const serverVersion = typeof result.appVersion === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(result.appVersion)
          ? `분석 서버 실행 v${result.appVersion} (연결 확인 시점)` : '분석 서버 실행 버전 미확인';
        $('catalogRemoteStatus').textContent = `연결 완료 · ${serverVersion} · 연결 정보를 이 PC에 저장했습니다. 다음 실행과 업데이트에도 자동으로 연결합니다.`;
        await syncAutoPick({ resume: true });
      } else $('catalogRemoteStatus').textContent = '확인한 연결을 저장했습니다. 새로 입력한 연결은 연결 확인을 눌러 주세요.';
    } catch (error) {
      $('catalogRemoteStatus').textContent = error.message;
      $('catalogRemoteStatus').classList.add('catalog-error');
    } finally { state.remoteChecking = false; settingsChanged(false); }
  }

  async function forgetConnection() {
    if (!state.connection || state.connectionForgetting || state.remoteChecking) return;
    state.connectionForgetting = true;
    clearTimeout(state.autoSettingsTimer);
    const revision = state.connectionRevision;
    settingsChanged(false);
    try {
      const result = await request('/api/analysis/connection', { method: 'DELETE' });
      applyConnection(result);
      if (state.connectionRevision === revision) {
        $('catalogConnectionCode').value = '';
        state.connectionCodeOrigin = '';
        $('catalogRemoteUrl').value = '';
        state.connectionRevision++;
      }
      $('catalogRemoteStatus').textContent = '저장된 연결 정보를 지웠습니다. 새 서버 주소와 코드를 입력해 연결하세요.';
      $('catalogRemoteStatus').classList.remove('catalog-error');
      scheduleAutoSettings();
      await syncAutoPick();
    } catch (error) {
      $('catalogRemoteStatus').textContent = `저장된 연결 삭제 실패 · ${error.message}`;
      $('catalogRemoteStatus').classList.add('catalog-error');
    } finally { state.connectionForgetting = false; settingsChanged(); }
  }

  async function refresh() {
    if (state.refreshing) return;
    state.refreshing = true;
    const connectionVersion = state.connectionVersion;
    $('catalogRefresh').disabled = true;
    const results = await Promise.allSettled([request('/api/analysis/config?view=summary'), request('/api/analysis/results?view=summary')]);
    state.refreshing = false;
    $('catalogRefresh').disabled = false;
    if (results[0].status === 'fulfilled') {
      const config = state.config = results[0].value;
      state.interruptedJobs = Array.isArray(config.interruptedJobs) ? config.interruptedJobs : [];
      state.jobRecoveryError = typeof config.jobRecoveryError === 'string' ? config.jobRecoveryError : '';
      $('catalogMode').querySelector('option[value="codex"]').disabled = !codexReady();
      const firstLoad = !state.settingsReady;
      const persistedOptions = config.autoPick?.options;
      if (state.connectionVersion === connectionVersion) applyConnection(config.connection);
      const connectionTouched = state.settingsFields.has('catalogRemoteUrl') || state.settingsFields.has('catalogConnectionCode');
      if (firstLoad && persistedOptions) {
        if (!state.settingsFields.has('catalogMode')) $('catalogMode').value = persistedOptions.mode;
        if (!state.settingsFields.has('catalogFrameCount')) $('catalogFrameCount').value = persistedOptions.frameCount || 10;
        if (!connectionTouched) $('catalogRemoteUrl').value = persistedOptions.remoteUrl || '';
        if (!state.settingsFields.has('catalogTranscribe')) $('catalogTranscribe').checked = persistedOptions.transcribeAudio === true;
        if (!state.settingsFields.has('catalogTranscriptLanguage')) $('catalogTranscriptLanguage').value = transcriptLanguage(persistedOptions.transcriptLanguage);
        if (persistedOptions.mode !== 'local' && !state.settingsFields.has('catalogTranslateSubtitles') && ['original', 'ko'].includes(persistedOptions.subtitleLanguage)) $('catalogTranslateSubtitles').checked = persistedOptions.subtitleLanguage === 'ko';
        if (persistedOptions.mode !== 'local' && !state.settingsFields.has('catalogSubtitleQuality') && ['accurate', 'fast', 'turbo'].includes(persistedOptions.subtitleQuality)) $('catalogSubtitleQuality').value = persistedOptions.subtitleQuality;
        state.hasModePreference = true;
      } else if (!state.hasModePreference && !state.settingsFields.has('catalogMode')) {
        $('catalogMode').value = codexReady() && config.defaultMode === 'codex' ? 'codex' : 'local';
      }
      if (firstLoad && state.connection) {
        // A saved connection belongs to this PC, even if an update opens another
        // localhost port with empty or stale browser preferences.
        if (!persistedOptions && !state.settingsFields.has('catalogMode')) $('catalogMode').value = 'remote';
        if (!connectionTouched && (persistedOptions?.mode !== 'remote' || !persistedOptions.remoteUrl || savedRemoteOrigin(persistedOptions.remoteUrl) === state.connection.remoteUrl)) {
          $('catalogRemoteUrl').value = state.connection.remoteUrl;
          $('catalogConnectionCode').value = state.connection.connectionCode;
          state.hasModePreference = true;
        }
      }
      state.settingsReady = true;
      settingsChanged(false);
      renderToolStatus();
      renderHost();
      applyAutoPick(config.autoPick);
      refreshQueue();
      if (config.activeJob && !isActive(state.job)) trackJob(config.activeJob);
      if (firstLoad && (!persistedOptions || state.settingsTouched)) {
        syncAutoPick().catch(error => autoNotice(`자동 분석 설정 저장 실패 · ${error.message}`, true));
      }
    } else {
      notice(`분석 설정을 불러오지 못했습니다. ${results[0].reason.message}`, true);
      $('catalogToolStatus').textContent = '분석 설정을 확인하지 못했습니다. 결과 불러오기로 재시도하세요.';
    }
    if (results[1].status === 'fulfilled') {
      applySavedResults(results[1].value, true);
      state.resultsReady = true;
      state.autoSavedCount = Number.isInteger(state.autoPick?.savedCount) ? state.autoPick.savedCount : (results[1].value.results || []).length;
      // Config and results are read independently. Catch a completion that
      // happened between those initial responses without losing its result.
      if (Number.isInteger(state.autoPick?.savedCount) && state.autoPick.savedCount !== (results[1].value.results || []).length) {
        state.autoSavedCount = null;
        refreshAutoResults(state.autoPick.savedCount);
      }
      if (results[0].status === 'fulfilled') notice();
    } else notice(`저장된 결과를 불러오지 못했습니다. ${results[1].reason.message}`, true);
    render();
  }

  function analysisOptions() {
    const mode = $('catalogMode').value;
    const frameCount = Number($('catalogFrameCount').value);
    if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 20) {
      throw new Error('대표 이미지 수는 1~20 사이의 정수로 입력하세요.');
    }
    if (!['local', 'codex', 'remote'].includes(mode)) throw new Error('분석 방식을 선택하세요.');
    if (mode === 'codex' && !codexReady()) throw new Error(codexUnavailableReason());
    return { mode, frameCount, transcribeAudio: mode !== 'local' && $('catalogTranscribe').checked,
      transcriptLanguage: transcriptLanguage($('catalogTranscriptLanguage').value),
      subtitleLanguage: mode !== 'local' && $('catalogTranslateSubtitles').checked ? 'ko' : 'original',
      subtitleQuality: mode === 'local' ? 'fast' : subtitleQuality($('catalogSubtitleQuality').value),
      ...(mode === 'remote' ? remoteOptions() : {}) };
  }

  function renderInterruptedJobs() {
    const jobs = state.interruptedJobs.filter(job => job?.id && job.remainingCount > 0);
    $('catalogInterrupted').classList.toggle('hidden', !jobs.length && !state.jobRecoveryError);
    $('catalogInterruptedError').textContent = state.jobRecoveryError;
    $('catalogInterruptedError').classList.toggle('hidden', !state.jobRecoveryError);
    const fragment = document.createDocumentFragment();
    for (const job of jobs) {
      const row = make('p');
      row.append(make('span', '', `${job.source === 'repair' ? '복구 분석' : '선택 분석'} · ${job.completed || 0}/${job.total || 0}개 저장 · 남은 ${job.remainingCount}개 `));
      const button = make('button', 'btn-mini', '남은 영상 분석 재개');
      button.type = 'button';
      button.disabled = state.starting || isActive(state.job) || !state.settingsReady;
      button.addEventListener('click', () => resumeInterruptedJob(job.id));
      row.append(button);
      const dismiss = make('button', 'btn-mini', '이 대기 작업 취소');
      dismiss.type = 'button';
      dismiss.disabled = state.starting || isActive(state.job);
      dismiss.addEventListener('click', () => dismissInterruptedJob(job.id));
      row.append(dismiss);
      fragment.append(row);
    }
    $('catalogInterruptedItems').replaceChildren(fragment);
  }

  async function resumeInterruptedJob(id) {
    if (state.starting || isActive(state.job)) return;
    try {
      const options = analysisOptions();
      state.starting = true;
      render();
      notice('저장된 결과를 유지하고 미완료 영상의 분석을 다시 시작합니다. 처리 중이던 영상은 처음부터 분석합니다.');
      const result = await request(`/api/analysis/jobs/${encodeURIComponent(id)}/resume`, jsonOptions('POST', { options }));
      state.interruptedJobs = state.interruptedJobs.filter(job => job.id !== id);
      trackJob(result.job || result);
    } catch (error) {
      notice(`중단 작업 재개 실패 · ${error.message}`, true);
    } finally { state.starting = false; render(); }
  }

  async function dismissInterruptedJob(id) {
    if (state.starting || isActive(state.job)) return;
    state.starting = true;
    render();
    try {
      await request(`/api/analysis/jobs/${encodeURIComponent(id)}/dismiss`, jsonOptions('POST', {}));
      state.interruptedJobs = state.interruptedJobs.filter(job => job.id !== id);
      notice('이 대기 작업을 취소했습니다. 저장된 분석 결과와 원본 영상은 그대로 유지합니다.');
    } catch (error) { notice(`대기 작업 취소 실패 · ${error.message}`, true); }
    finally { state.starting = false; render(); }
  }

  async function repairResult(id) {
    const record = findRecord(id);
    if (repairButtonDisabled(record)) return;
    try {
      const options = analysisOptions();
      options.transcribeAudio = options.mode !== 'local';
      if (repairUsesQueue()) return await enqueueRepair(record, 'analysis', options);
      state.starting = true;
      state.requestFailure = null;
      state.pendingRequest = { source: 'repair', keys: new Set([pathKey(record.path)]) };
      render();
      notice(options.mode === 'local'
        ? '로컬 이미지·원문 자막을 다시 추출합니다. 자동 요약·한국어 번역 자막을 생성하려면 이 PC에서 분석 또는 분석 서버 방식을 선택하세요. 기존 결과와 이미지는 보존됩니다.'
        : '영상 전체의 음성을 새로 인식해 원문 구간부터 다시 산정합니다. 저장된 원문과 자막을 입력으로 재사용하지 않으며 이전 결과는 보관합니다.');
      const result = await request(`/api/analysis/results/${encodeURIComponent(id)}/repair`, jsonOptions('POST', { options }));
      state.pendingRequest = null;
      trackJob(result.job || result, [record.path]);
    } catch (error) {
      state.requestFailure = { source: 'repair', keys: new Set([pathKey(record.path)]), message: error.message, jobId: state.job?.id || '' };
      notice(`복구 요청 실패 · ${error.message}`, true);
      if ($('catalogDetail').open) $('catalogDetailRepairNote').textContent = `복구 요청 실패 · ${error.message}`;
      $('catalogSettings').open = true;
    } finally { state.starting = false; state.pendingRequest = null; render(); }
  }

  async function repairTranslation(id) {
    const record = findRecord(id);
    if (repairButtonDisabled(record, true) || state.detailLoading) return;
    try {
      const mode = translationRepairMode(record);
      const codex = state.config?.providers?.codex;
      if (!['codex', 'remote'].includes(mode)) throw new Error('한국어 번역에는 이 PC의 Codex 또는 분석 서버 연결을 선택해 주세요.');
      if (mode === 'codex' && (!codex?.available || !codex.loggedIn)) throw new Error('한국어 번역을 위해 이 PC의 Codex에 ChatGPT 계정으로 로그인해 주세요.');
      const options = { mode, frameCount: 10, transcribeAudio: false, subtitleLanguage: 'ko',
        transcriptLanguage: transcriptLanguage(record.transcriptLanguage || $('catalogTranscriptLanguage').value),
        subtitleQuality: subtitleQuality($('catalogSubtitleQuality').value), ...(mode === 'remote' ? remoteOptions() : {}) };
      if (repairUsesQueue()) return await enqueueRepair(record, 'translation-only', options);
      state.starting = true; state.requestFailure = null;
      state.pendingRequest = { source: 'repair', operation: 'translation-only', keys: new Set([pathKey(record.path)]) };
      render();
      notice('저장된 원문과 시간으로 한국어 자막 번역만 복구합니다. 음성 인식·줄거리·대표 장면은 다시 만들지 않습니다.');
      const result = await request(`/api/analysis/results/${encodeURIComponent(id)}/subtitles/repair`, jsonOptions('POST', { options }));
      state.pendingRequest = null;
      trackJob(result.job || result, [record.path]);
    } catch (error) {
      state.requestFailure = { source: 'repair', operation: 'translation-only', keys: new Set([pathKey(record.path)]), message: error.message, jobId: state.job?.id || '' };
      notice(`자막 번역 요청 실패 · ${error.message}`, true);
      if ($('catalogDetail').open) $('catalogDetailRepairNote').textContent = `자막 번역 요청 실패 · ${error.message}`;
    } finally { state.starting = false; state.pendingRequest = null; render(); }
  }

  async function startAnalysis() {
    if (isActive(state.job) || state.starting) return;
    try {
      const files = allFiles().filter(file => state.selected.has(pathKey(file.path))).map(file => file.path);
      if (!files.length) throw new Error('분석할 영상을 먼저 선택하세요.');
      if (files.length > MAX_BATCH) throw new Error(`한 번에 최대 ${MAX_BATCH.toLocaleString()}개를 분석할 수 있습니다. 검색 범위를 줄이거나 선택 수를 조정하세요.`);
      const options = analysisOptions();
      state.starting = true;
      state.requestFailure = null;
      state.pendingRequest = { source: 'manual', keys: new Set(files.map(pathKey)) };
      notice();
      render();
      const result = await request('/api/analysis/jobs', jsonOptions('POST', { files, options }));
      state.pendingRequest = null;
      trackJob(result.job || result, files);
    } catch (error) {
      if (state.pendingRequest) state.requestFailure = { ...state.pendingRequest, message: error.message, jobId: state.job?.id || '' };
      notice(error.message, true);
      $('catalogSettings').open = true;
    } finally {
      state.starting = false;
      state.pendingRequest = null;
      render();
    }
  }

  function displayJob(job) {
    const active = isActive(job);
    // Result metadata identifies each failed attempt independently of the file
    // currently running. Never include transcript, summaries or raw responses.
    const conciseFailure = value => {
      if (typeof value !== 'string') return '';
      let text = value.split(/[\r\n]/).map(line => line.trim()).find(Boolean) || '';
      if (/^[\[{]/.test(text)) return '오류의 상세 원인은 작업 로그에서 확인해 주세요.';
      for (const secret of [state.connection?.connectionCode, $('catalogConnectionCode').value]) {
        if (typeof secret === 'string' && secret.trim()) text = text.split(secret.trim()).join('[비공개]');
      }
      return text.replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\b(Bearer\s+)\S+/gi, '$1[비공개]')
        .replace(/((?:api[_-]?key|connection[_-]?code|access[_-]?token|authorization|password)\s*[=:]\s*)[^\s,;]+/gi, '$1[비공개]')
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[비공개]@')
        .slice(0, 320);
    };
    const failures = [];
    const stageNames = { prepare: '분석 준비', probe: '영상 정보 확인', frames: '대표 장면 추출', subtitles: '원문 자막 확인',
      extraction: '원문·장면 추출', transcription: '원어 음성 인식', speech: '원어 음성 인식', audio: '음성 추출',
      translation: '한국어 자막 번역', translation_draft: '한국어 자막 번역', translation_review: '한국어 자막 검수',
      'translation-review': '한국어 자막 검수', audit: '원어 인식 확인', recovery: '원어 누락 확인', upload: '분석 서버 업로드',
      connection: '분석 서버 연결', summary: '줄거리 요약', saving: '결과·자막 저장' };
    for (const record of Array.isArray(job.results) ? job.results : []) {
      const counts = subtitleCounts(record), health = healthFor(record);
      const retained = counts?.complete && record.subtitleRepairStatus === 'failed';
      const onlySourceReview = counts?.complete && counts.sourceReviewRequired && !counts.subtitleSaveFailed
        && !record.error && !record.summaryError && !record.subtitleError && record.subtitleRepairStatus !== 'failed'
        && (hasSummary(record) || record.analysisMode === 'local') && record.status !== 'failed';
      if (onlySourceReview || !(translationNeedsRecovery(record) || record.subtitleRepairStatus === 'failed'
        || counts?.subtitleSaveFailed || record.error || record.summaryError || ['partial', 'failed'].includes(record.status)
        || ['partial', 'failed', 'summary-missing'].includes(health.code))) continue;
      if (failures.some(entry => record.id && entry.record?.id === record.id || record.path && pathKey(entry.path) === pathKey(record.path))) continue;
      const stage = counts?.subtitleSaveFailed ? '자막 파일 저장' : record.subtitleError || record.subtitleRepairStatus === 'failed' || translationNeedsRecovery(record)
        ? stageNames[record.subtitleDiagnostic?.stage] || '한국어 자막 번역' : record.summaryError || health.code === 'summary-missing' ? '줄거리 요약'
          : stageNames[record.subtitleDiagnostic?.stage] || '영상 분석';
      const reason = recoveryFor(record)?.reason || (counts?.subtitleSaveFailed ? record.subtitleAutoSave?.error || health.reason
        : record.subtitleError || record.summaryError || record.error || health.reason);
      failures.push({ record, path: record.path, name: record.name || String(record.path || '').split(/[\\/]/).pop() || '영상 이름 기록 없음',
        stage, retained, counts, reason: conciseFailure(reason) || '작업을 완료하지 못했습니다. 저장된 결과와 오류 안내를 확인해 주세요.' });
    }
    if (job.error) {
      const failurePath = job.failedFilePath || job.currentFilePath || '';
      const failureName = job.failedFile || job.currentFile || String(failurePath).split(/[\\/]/).pop() || '';
      const knownFailure = failurePath ? failures.find(entry => pathKey(entry.path) === pathKey(failurePath))
        : failureName ? failures.find(entry => entry.name === failureName) : null;
      if (knownFailure) {
        if (!recoveryFor(knownFailure.record)) knownFailure.reason = conciseFailure(job.error) || knownFailure.reason;
        if (stageNames[job.failedStage]) knownFailure.stage = stageNames[job.failedStage];
      }
      else failures.push({ path: failurePath, name: failureName || '영상 이름 기록 없음', stage: stageNames[job.failedStage || job.stageKey] || '작업 처리',
        reason: conciseFailure(job.error) || '작업 오류가 발생했습니다. 작업 로그를 확인해 주세요.', previous: true });
    }
    const completed = Number(job.completed) || 0;
    const total = Number(job.total) || 0;
    const overall = job.status === 'completed' ? 100 : Math.min(100, total ? (completed + (active ? (Number(job.percent) || 0) / 100 : 0)) / total * 100 : 0);
    $('catalogJob').classList.remove('hidden');
    $('catalogJobIdle').classList.add('hidden');
    const translationIncomplete = !active && job.results?.some(record => translationNeedsRecovery(record));
    const retainedTranslation = !active && job.results?.length > 0 && job.results.every(record => subtitleCounts(record)?.complete)
      && job.results.some(record => record.subtitleRepairStatus === 'failed');
    const partialResults = !active && job.results?.some(record => record.status === 'partial' || record.status === 'failed');
    const processedGapsOnly = !active && job.results?.some(processedSubtitleGaps)
      && job.results.every(record => processedSubtitleGaps(record) || subtitleCounts(record)?.complete
        && !record.error && !record.summaryError && !record.subtitleError && !subtitleCounts(record).subtitleSaveFailed);
    const saveFailed = !active && job.results?.some(record => healthFor(record).completion?.subtitleSaveFailed);
    const sourceReviewOnly = !active && job.results?.length > 0 && job.results.every(record => healthFor(record).completion?.translationComplete
      && !healthFor(record).completion?.subtitleSaveFailed && !record.error && !record.summaryError)
      && job.results.some(record => healthFor(record).completion?.sourceReviewRequired);
    const jobTitle = job.status === 'completed' && saveFailed ? '처리 결과 보관 · 자막 파일 저장 실패'
      : job.status === 'completed' && retainedTranslation ? '기존 한국어 자막 보관 · 재번역 요청 실패'
      : job.status === 'completed' && sourceReviewOnly ? '한국어 번역 완료 · 원어 확인 필요'
      : job.status === 'completed' && processedGapsOnly ? '전체 구간 처리 완료 · 일부 자막 확인 필요'
      : job.status === 'completed' && translationIncomplete ? '한국어 번역 미완료 · 복구 필요'
      : job.status === 'completed' && partialResults && job.operation !== 'translation-only' ? '분석 일부 완료 · 확인 필요'
      : job.operation === 'translation-only'
      ? ({ completed: '작업 완료', cancelled: '중지됨', failed: '작업 실패', cancelling: '중지 중…' })[job.status] || '번역 중'
      : ({ completed: '분석 완료', cancelled: '분석 중지됨', failed: '분석 작업 실패', cancelling: '분석 중지 중…' })[job.status] || '영상 분석 중';
    $('catalogJobTitle').textContent = job.operation === 'translation-only' ? `한국어 자막 번역 복구 · ${jobTitle.replace(/^영상 /, '')}` : job.source === 'auto-pick' ? `${job.queueSource === 'manual' ? '대기열' : '뽑은 영상 자동'} ${jobTitle.replace(/^영상 /, '')}` : job.source === 'repair' ? `복구 · ${jobTitle}` : jobTitle;
    $('catalogJobProgress').value = overall;
    const terminalLabel = !active ? job.status === 'cancelled' ? '중지' : job.status === 'failed' ? '실패'
      : saveFailed ? '저장 확인' : retainedTranslation ? '기존 자막 보관' : sourceReviewOnly ? '번역 완료' : processedGapsOnly ? '처리 완료' : translationIncomplete || partialResults ? '일부 완료' : '' : '';
    $('catalogJobPercent').textContent = terminalLabel || `${Math.round(overall)}%`;
    $('catalogJobPercent').classList.toggle('catalog-job-terminal', !!terminalLabel);
    $('catalogJobProgress').classList.toggle('hidden', !!terminalLabel);
    $('catalogJobFile').textContent = job.currentFile || (!active && failures.length === 1 ? failures[0].name
      : !active && failures.length > 1 ? `실패·미완료 ${failures.length}개 영상 · 아래 목록 확인` : total > 1 ? `${total}개 영상 분석 작업` : '영상 분석');
    const receivedAge = state.job === job && state.jobReceivedAt ? Math.max(0, Date.now() - state.jobReceivedAt) / 1000 : 0;
    const agedProgress = window.videoAnalysisProgress?.ageProgressDetails?.(job.phaseProgress, receivedAge) || job.phaseProgress;
    const presentation = active ? window.videoAnalysisProgress?.progressPresentation?.(agedProgress) : null;
    $('catalogJobStage').textContent = active ? job.stage || '분석 준비 중' : jobTitle;
    $('catalogJobElapsed').textContent = Number.isFinite(job.elapsedMs) ? time(job.elapsedMs / 1000 + (active ? receivedAge : 0)) : '측정 중';
    $('catalogJobCount').textContent = `${completed.toLocaleString()} / ${total.toLocaleString()}개`;
    $('catalogJobEtaLabel').textContent = active ? '현재 단계 예상 잔여' : '작업 상태';
    const remaining = presentation?.remainingSeconds;
    const remainingLabel = Number.isFinite(remaining) && remaining >= 0
      ? `약 ${window.videoAnalysisProgress?.formatRemainingSeconds?.(Math.max(1, remaining)) || `${Math.max(1, Math.ceil(remaining))}초`}` : '';
    $('catalogJobEta').textContent = active ? state.jobConnectionError ? '연결 확인 중'
      : presentation?.waitStatusText ? presentation.waitStatusText
      : presentation?.delayed ? `${presentation.requestLabel || '번역'} 요청 지연`
      : presentation?.stale ? '진행 확인 중' : presentation?.remainingText || remainingLabel || '처리 속도 측정 중'
      : saveFailed ? '자막 저장 확인 필요' : retainedTranslation ? '기존 자막 보관 · 최근 요청 실패' : sourceReviewOnly ? '번역 완료 · 원어 확인 필요' : processedGapsOnly ? '처리 완료 · 일부 자막 확인 필요'
      : translationIncomplete || partialResults || job.status === 'failed' ? '중단 · 확인 필요' : job.status === 'cancelled' ? '중지됨' : '완료';
    $('catalogJobEta').classList.toggle('catalog-eta-stale', presentation?.stale === true || presentation?.delayed === true);
    const phaseCount = presentation && Number.isFinite(presentation.completed) && Number.isFinite(presentation.total)
      ? presentation.unit === 'audioSeconds' ? `음성 처리 ${time(presentation.completed)} / ${time(presentation.total)}`
      : `${presentation.unit === 'cues' ? '검수 저장' : '요약 완료'} ${presentation.completed.toLocaleString()} / ${presentation.total.toLocaleString()}${presentation.unit === 'cues' ? '구간' : '묶음'}` : '';
    const speechMetadata = window.videoAnalysisProgress?.normalizeSpeechMetadata?.(job.phaseProgress);
    const speechLabel = speechMetadata && Object.keys(speechMetadata).length ? window.videoAnalysisProgress?.formatSpeechMetadata?.(speechMetadata) : '';
    $('catalogJobPhase').textContent = active ? [phaseCount, speechLabel, presentation?.requestText].filter(Boolean).join(' · ') || (presentation ? '' : phaseTimingText(job)) : '';
    $('catalogJobEtaNote').classList.toggle('hidden', !active);
    const problem = !active && job.results?.find(record => translationNeedsRecovery(record) || record.subtitleRepairStatus === 'failed' || ['partial', 'failed'].includes(record.status));
    const failure = conciseFailure(active && state.jobConnectionError ? `작업 상태 연결 확인 중 · ${state.jobConnectionError}` : job.error || problem?.subtitleError || problem?.error || (problem ? healthFor(problem).reason : ''));
    $('catalogJobError').textContent = failure ? `${active ? '현재 작업 안내' : retainedTranslation ? '최근 요청 안내' : sourceReviewOnly ? '원어 확인 안내' : saveFailed ? '파일 저장 안내' : processedGapsOnly ? '확인 구간 안내' : '완료되지 않은 이유'}: ${failure}` : '';
    $('catalogJobError').classList.toggle('hidden', !failure);
    const failurePanel = $('catalogJobFailures'), failureItems = $('catalogJobFailureItems');
    failurePanel.classList.toggle('hidden', !failures.length);
    $('catalogJobFailuresTitle').textContent = failures.length ? `이번 작업 ${processedGapsOnly ? '확인 필요' : '실패·미완료'} ${failures.length.toLocaleString()}개 영상` : '';
    if (failurePanel.dataset.jobId !== job.id) { failurePanel.dataset.jobId = job.id || ''; failurePanel.dataset.expanded = ''; }
    const storedFailureResult = entry => (entry.record?.id ? findRecord(entry.record.id) : null)
      || (entry.path ? state.records.get(pathKey(entry.path)) : null);
    const failureRenderKey = JSON.stringify([job.id, job.operation, job.source, failures.map(entry => [entry.name, entry.path, entry.stage,
      entry.retained, entry.counts?.total, entry.counts?.completed, entry.counts?.pending, entry.reason, recoveryFor(entry.record),
      state.recoveryChecks.has(entry.record?.id), storedFailureResult(entry)?.id])]);
    if (failurePanel.dataset.renderKey !== failureRenderKey) {
      failurePanel.dataset.renderKey = failureRenderKey;
      const failureList = make('ul', 'catalog-job-failure-list');
      const moreList = make('ul', 'catalog-job-failure-list');
      failures.forEach((entry, index) => {
        const item = make('li', 'catalog-job-failure-item');
        item.append(make('strong', 'catalog-job-failure-name', entry.name));
        if (entry.path) item.append(make('span', 'catalog-job-failure-path', entry.path));
        item.append(make('span', 'catalog-job-failure-stage', `${job.operation === 'translation-only' ? '자막 번역 복구' : job.source === 'repair' ? '복구 분석' : '영상 분석'} · ${entry.stage}`));
        if (entry.retained) item.append(make('span', 'catalog-job-failure-retained', '기존 완성 자막 보관 · 최근 재번역 실패'));
        if (entry.counts?.total > 0 && Number.isSafeInteger(entry.counts.completed)) item.append(make('span', 'catalog-job-failure-count',
          `저장된 한국어 자막 ${entry.counts.completed.toLocaleString()} / ${entry.counts.total.toLocaleString()}구간${entry.counts.pending > 0 ? ` · 남은 ${entry.counts.pending.toLocaleString()}구간` : ''}`));
        item.append(make('p', 'catalog-job-failure-reason', entry.reason));
        const guidance = recoveryGuidance(entry.record, { includeReason: false, includeAction: true });
        if (guidance) item.append(guidance);
        const stored = storedFailureResult(entry);
        if (stored?.id) {
          const detail = make('button', 'btn-mini', entry.previous || entry.record?.id !== stored.id ? '기존 저장 결과 보기' : '결과·오류 상세 보기');
          detail.type = 'button'; detail.dataset.recordId = stored.id;
          detail.addEventListener('click', () => openDetail(stored.id));
          item.append(detail);
        }
        (index < 4 ? failureList : moreList).append(item);
      });
      failureItems.replaceChildren(failureList);
      if (failures.length > 4) {
        const more = make('details', 'catalog-job-failure-more');
        more.open = failurePanel.dataset.expanded === 'true';
        more.append(make('summary', '', `나머지 ${(failures.length - 4).toLocaleString()}개 영상 펼치기`), moreList);
        more.addEventListener('toggle', () => { failurePanel.dataset.expanded = String(more.open); });
        failureItems.append(more);
      }
    }
    const timing = Number.isFinite(job.elapsedMs) ? ` · 경과 ${time(job.elapsedMs / 1000)}${active && Number.isFinite(job.stageElapsedMs) ? ` · 현재 단계 ${time(job.stageElapsedMs / 1000)}` : ''}` : '';
    const phaseTiming = phaseTimingText(job);
    $('catalogJobText').textContent = `${completed}/${total}개 처리${job.currentFile ? ` · ${job.currentFile}` : ''}${active && job.stage ? ` · ${job.stage}` : ''}${timing}${phaseTiming ? ` · ${phaseTiming}` : ''}${job.error ? ` · ${conciseFailure(job.error)}` : ''}`;
    $('catalogCancel').classList.toggle('hidden', !active);
    $('catalogCancel').disabled = job.status === 'cancelling';
  }

  function schedulePoll(id, delay = 1500) {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(() => pollJob(id), delay);
  }

  function trackJob(job, paths) {
    if (!job || !job.id) return;
    if (state.requestFailure && state.requestFailure.jobId !== job.id) {
      const processed = [job.currentFilePath, ...(paths || []), ...(job.results || []).map(record => record.path),
        job.source === 'repair' ? findRecord(job.repairOf)?.path : '',
        job.source === 'auto-pick' && state.autoPick?.activeJob?.id === job.id ? state.autoPick.activeAutoPath : ''];
      for (const path of processed) if (path) state.requestFailure.keys.delete(pathKey(path));
      if (!state.requestFailure.keys.size) state.requestFailure = null;
    }
    if (paths) state.jobTargets = { id: job.id, keys: new Set(paths.map(pathKey)) };
    else if (state.jobTargets.id !== job.id) state.jobTargets = { id: job.id, keys: new Set() };
    state.job = job;
    state.jobReceivedAt = Date.now();
    state.jobConnectionError = '';
    rememberSpeechInfo(job);
    mergeRecords(job.results);
    displayJob(job);
    render();
    if (isActive(job)) schedulePoll(job.id);
    else {
      clearTimeout(state.pollTimer);
      const resultCount = Array.isArray(job.results) ? job.results.filter(hasResult).length : 0;
      const retainedCount = Array.isArray(job.results) ? job.results.filter(record => record.status !== 'completed' && recordFor(record)?.status === 'completed' && recordFor(record).id !== record.id).length : 0;
      const problems = Array.isArray(job.results) ? job.results.filter(record => translationNeedsRecovery(record) || record.subtitleRepairStatus === 'failed'
        || ['failed', 'partial', 'summary-missing'].includes(healthFor(record).code)) : [];
      const translationIncomplete = Array.isArray(job.results) && job.results.some(record => translationNeedsRecovery(record));
      const translationFailed = Array.isArray(job.results) && job.results.some(record => record.subtitleRepairStatus === 'failed');
      const processedGapsOnly = job.status === 'completed' && problems.length > 0 && problems.every(processedSubtitleGaps);
      const completedMessage = job.status === 'failed' ? job.error || '분석 작업에 실패했습니다.'
        : processedGapsOnly ? '전체 구간 처리를 마쳤습니다. 저장된 자막과 확인이 필요한 구간 정보를 보관했습니다.'
        : job.status === 'completed' && translationFailed ? `한국어 자막 번역 복구에 실패했습니다. 기존 원문과 저장된 번역은 보관합니다. ${resultCount}개 결과의 오류 안내를 확인해 주세요.`
          : job.status === 'completed' && translationIncomplete
          ? `한국어 번역은 완료되지 않았습니다. 확인된 결과 ${resultCount}개를 이 PC에 저장했습니다. 저장된 원문과 시간으로 ‘남은 한국어 자막 번역 계속’을 실행해 주세요.`
          : job.operation === 'translation-only'
        ? `${job.status === 'cancelled' ? '자막 번역을 중지했습니다.' : '자막 번역 복구 작업을 마쳤습니다.'} 결과 ${resultCount}개를 이 PC에 저장했습니다. 원문·줄거리·이미지는 보존합니다.`
        : `${job.status === 'cancelled' ? '분석을 중지했습니다.' : '분석을 마쳤습니다.'} 결과 ${resultCount}개를 이 PC에 자동 저장했습니다. 프로그램을 다시 열어도 줄거리·대사·이미지가 남아 있습니다.`;
      const problemReason = problems[0] && (problems[0].subtitleError || problems[0].error || healthFor(problems[0]).reason || problems[0].warnings?.[0]);
      const needsRecovery = problems.some(record => primaryRecoveryAction(record));
      const message = `${completedMessage}${problems.length ? ` ${needsRecovery ? '복구가 필요한 결과' : '최근 요청·확인 안내'} ${problems.length}개 · ${problemReason}` : ''}${retainedCount ? ` 재분석이 완료되지 않은 영상 ${retainedCount}개는 이전에 완료된 결과와 이미지를 계속 표시합니다.` : ''}`;
      if (job.source === 'auto-pick') autoNotice(message, job.status === 'failed' || problems.length > 0 && !processedGapsOnly);
      else notice(message, job.status === 'failed' || problems.length > 0 && !processedGapsOnly);
      if (job.source === 'repair' && job.repairOf === state.detailId && $('catalogDetail').open && job.results?.[0]) {
        const attempt = job.results[0];
        const retained = recordFor(attempt);
        if (retained) openDetail(retained.id);
        if (retained?.id !== attempt.id && problems.length) {
          $('catalogDetailWarnings').textContent += `\n이번 복구 분석: ${problemReason}`;
          $('catalogDetailWarnings').classList.remove('hidden');
        }
      }
      clearTimeout(state.autoTimer);
      state.autoTimer = setTimeout(refreshAutoPick, 300);
    }
  }

  async function pollJob(id) {
    if (state.job?.id !== id) return;
    try {
      const result = await request(`/api/analysis/jobs/${encodeURIComponent(id)}?view=summary`);
      if (state.job?.id !== id) {
        mergeRecords((result.job || result).results);
        render();
        return;
      }
      notice();
      trackJob(result.job || result);
    } catch (error) {
      if (state.job?.id !== id) return;
      if (error.status === 404) {
        clearTimeout(state.pollTimer);
        state.job = null;
        $('catalogJob').classList.add('hidden');
        $('catalogJobIdle').classList.remove('hidden');
        await refresh();
        notice('작업 상태가 초기화되었습니다. 저장된 결과를 불러왔습니다. 남은 영상을 선택해 다시 분석할 수 있습니다.', true);
        updateSelectionUI();
        return;
      }
      notice(`분석 상태 연결 재시도 중 · ${error.message}`, true);
      state.jobConnectionError = error.message;
      displayJob(state.job);
      schedulePoll(id, 5000);
    }
  }

  async function cancelAnalysis() {
    if (!isActive(state.job)) return;
    const id = state.job.id;
    $('catalogCancel').disabled = true;
    try {
      const result = await request(`/api/analysis/jobs/${encodeURIComponent(id)}/cancel`, jsonOptions('POST', {}));
      trackJob(result.job || result);
      await refreshAutoPick();
    } catch (error) {
      notice(`중지 요청 실패 · ${error.message}`, true);
      $('catalogCancel').disabled = false;
    }
  }

  async function exportExcel() {
    if (state.exporting || isActive(state.job)) return;
    const records = exportRecords();
    if (!records.length) return;
    if (records.length > MAX_BATCH) {
      notice(`한 번에 최대 ${MAX_BATCH.toLocaleString()}개를 엑셀로 저장할 수 있습니다. 검색 범위를 줄이거나 일부 영상을 선택하세요.`, true);
      return;
    }
    state.exporting = true;
    updateSelectionUI();
    notice('이미지가 포함된 엑셀을 만들고 있습니다. 영상 목록, 장면 이미지, 전체 대사 시트로 저장됩니다.');
    try {
      const response = await fetch('/api/analysis/export', jsonOptions('POST', { ids: records.map(record => record.id) }));
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `엑셀 저장 실패 (${response.status})`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = make('a');
      anchor.href = url;
      anchor.download = `영상_분석_${new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' })}.xlsx`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      notice(`영상 ${records.length}개의 이미지 엑셀을 저장했습니다.`);
    } catch (error) { notice(error.message, true); }
    finally { state.exporting = false; updateSelectionUI(); }
  }

  function findRecord(id) { return [...state.records.values()].find(record => record.id === id) || state.queueIssueDetails.get(id); }

  async function openDetail(id) {
    const record = findRecord(id);
    if (!record) return;
    $('catalogDetailExtraActions').open = false;
    if (record.catalogView === 'summary') {
      state.detailLoading = true;
      state.detailId = id;
      state.detailPath = record.path;
      const token = ++state.detailRequest;
      $('catalogDetailTitle').textContent = record.name || '영상 상세';
      $('catalogDetailPath').textContent = record.path;
      $('catalogDetailMeta').textContent = '저장된 상세 내용 불러오는 중…';
      $('catalogAnalysisTimings').classList.add('hidden');
      $('catalogAnalysisVersions').textContent = '분석 버전 확인 중…';
      $('catalogTranscriptSource').textContent = '전체 대사 불러오는 중…';
      $('catalogDetailHealth').textContent = healthLabel(record);
      $('catalogDetailWarnings').classList.add('hidden');
      $('catalogDetailRepairNote').textContent = '목록에는 필요한 정보만 불러옵니다. 전체 대사와 자막을 이 PC에서 읽고 있습니다.';
      for (const key of ['catalogEditSummary', 'catalogEditPlot', 'catalogEditLabels', 'catalogEditDialogue']) $(key).value = '';
      for (const key of ['catalogGallery', 'catalogTranscript']) $(key).replaceChildren();
      for (const key of ['catalogSubtitleNotice', 'catalogSubtitleQualityNotice', 'catalogSubtitleAutoSaveNotice']) $(key).classList.add('hidden');
      for (const key of ['catalogSave', 'catalogDetailRepair', 'catalogDetailPrimaryRepair', 'catalogSubtitleRepair', 'catalogSubtitleSrt', 'catalogSubtitleVtt', 'catalogSubtitleSaveFolder']) $(key).disabled = true;
      $('catalogDetailProgress').classList.add('hidden');
      $('catalogGalleryCount').textContent = `(${record.frameCount || 0}장)`;
      $('catalogSaveStatus').textContent = '';
      if (!$('catalogDetail').open) $('catalogDetail').showModal();
      try {
        const full = await request(`/api/analysis/results/${encodeURIComponent(id)}`);
        if (state.detailRequest !== token || state.detailId !== id || !$('catalogDetail').open) return;
        if (full.id !== id || full.path !== record.path || full.catalogView === 'summary') throw new Error('상세 결과가 일치하지 않습니다. 결과를 다시 불러와 주세요.');
        const historicalAttempt = state.queueIssueDetails.has(id);
        if (historicalAttempt) state.queueIssueDetails.set(id, full);
        mergeRecords([full]);
        const latest = recordFor(full);
        if (latest?.id === id && latest.catalogView === 'summary') throw new Error('상세 내용을 읽는 동안 결과가 갱신됐습니다. 상세 보기를 다시 열어 주세요.');
        state.detailLoading = false;
        return openDetail(historicalAttempt ? id : latest?.id || id);
      } catch (error) {
        if (state.detailRequest !== token || state.detailId !== id || !$('catalogDetail').open) return;
        $('catalogDetailMeta').textContent = '상세 내용을 불러오지 못했습니다.';
        $('catalogSaveStatus').textContent = `${error.message} 창을 닫고 상세 보기를 다시 누르면 재시도합니다.`;
      }
      return;
    }
    state.detailLoading = false;
    state.transcriptLimit = 200;
    state.detailId = id;
    state.detailPath = record.path;
    const detailRequest = ++state.detailRequest;
    $('catalogDetailTitle').textContent = record.name || '영상 상세';
    $('catalogDetailPath').textContent = record.path;
    const analyzedAt = record.analyzedAt ? new Date(record.analyzedAt) : null;
    const savedAt = record.savedAt ? new Date(record.savedAt) : null;
    $('catalogDetailMeta').textContent = `길이 ${time(record.duration)} · 이미지 ${frames(record).length}장${analyzedAt && !Number.isNaN(analyzedAt.getTime()) ? ` · 정리 ${analyzedAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}` : ''}${savedAt && !Number.isNaN(savedAt.getTime()) ? ` · 이 PC에 저장 ${savedAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}` : ''}`;
    const metrics = record.analysisMetrics;
    const timedStages = (Array.isArray(metrics?.stages) ? metrics.stages : []).filter(stage => typeof stage?.label === 'string' && Number.isFinite(stage.durationMs) && stage.durationMs >= 0);
    const measured = Number.isFinite(metrics?.totalMs) && metrics.totalMs >= 0;
    const translationMeasured = Number.isFinite(record.translationMetrics?.totalMs) && record.translationMetrics.totalMs >= 0;
    $('catalogAnalysisTimings').textContent = [measured ? `${record.operation === 'translation-only' ? '원래' : '이번'} 분석 소요 ${time(metrics.totalMs / 1000)}${timedStages.length ? ` · ${timedStages.map(stage => `${stage.label} ${time(stage.durationMs / 1000)}`).join(' / ')}` : ''}` : '',
      translationMeasured ? `자막 번역 복구 소요 ${time(record.translationMetrics.totalMs / 1000)}` : ''].filter(Boolean).join(' · ');
    $('catalogAnalysisTimings').classList.toggle('hidden', !measured && !translationMeasured);
    const validVersion = value => typeof value === 'string' && value.length <= 80 && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(value) ? value : '';
    const versions = record.analysisProvenance || {};
    const versionLabel = stamp => [validVersion(stamp?.clientVersion) ? `프로그램 ${stamp.clientVersion}` : '', validVersion(stamp?.serverVersion) ? `분석 서버 ${stamp.serverVersion}` : ''].filter(Boolean).join(' / ');
    $('catalogAnalysisVersions').textContent = `분석 버전: ${versionLabel(versions.analysis) || '기록 없음 · 이전 결과의 버전은 추정하지 않습니다.'}${versionLabel(versions.translation) ? ` · 자막 번역 복구 버전: ${versionLabel(versions.translation)}` : ''}`;
    const requestedModels = ['summary', 'translation'].map(operation => codexPolicyLabel(record.codexModels?.[operation])
      ? `${operation === 'summary' ? '요약' : '번역'} 요청 모델 ${codexPolicyLabel(record.codexModels[operation])}` : '').filter(Boolean);
    if (requestedModels.length) $('catalogAnalysisVersions').textContent += ` · ${requestedModels.join(' / ')}`;
    $('catalogDetailHealth').textContent = healthLabel(record);
    $('catalogDetailRepairNote').textContent = detailRepairNote(record);
    $('catalogDetailRepair').classList.toggle('hidden', healthFor(record).repairable === false);
    renderDetailRecovery(record, fileActivity(record));
    $('catalogDetailRepair').disabled = repairButtonDisabled(record);
    $('catalogSubtitleRepair').disabled = repairButtonDisabled(record, true) || !record.transcript?.length;
    $('catalogSubtitleRepair').title = record.transcript?.length ? translationRepairTitle(record) : '저장된 원문 대사가 있어야 번역만 복구할 수 있습니다.';
    const refusal = subtitleRefusalNote(record);
    const execution = subtitleExecutionNote(record);
    const warnings = [...(Array.isArray(record.warnings) ? record.warnings : []), ...(record.error ? [record.error] : []), ...(record.subtitleError ? [record.subtitleError] : []), ...(refusal ? [refusal] : []), ...(execution ? [execution] : [])];
    $('catalogDetailWarnings').textContent = warnings.join('\n');
    $('catalogDetailWarnings').classList.toggle('hidden', !warnings.length);
    $('catalogEditSummary').value = record.summary || '';
    $('catalogEditPlot').value = record.plot || '';
    $('catalogEditLabels').value = labels(record).join(', ');
    $('catalogEditDialogue').value = record.dialogueSummary || '';
    $('catalogSaveStatus').textContent = isActive(state.job) ? '분석이 끝나면 수정 내용을 저장할 수 있습니다.' : '';
    $('catalogSave').disabled = state.saving || isActive(state.job);
    $('catalogGalleryCount').textContent = `(${frames(record).length}장)`;
    const gallery = document.createDocumentFragment();
    frames(record).forEach(frame => {
      const figure = make('figure', 'catalog-gallery-item');
      const button = make('button', 'catalog-gallery-image');
      button.type = 'button';
      button.setAttribute('aria-label', `${time(frame.timestamp)} 장면 확대`);
      const image = make('img');
      image.src = frameUrl(record, frame);
      image.alt = frame.caption || `${time(frame.timestamp)} 대표 장면`;
      image.loading = 'lazy';
      image.addEventListener('error', () => { image.replaceWith(make('span', 'catalog-image-error', '이미지를 불러올 수 없습니다.')); }, { once: true });
      button.append(image);
      button.addEventListener('click', () => openZoom(record, frame));
      figure.append(button, make('figcaption', '', `${time(frame.timestamp)}${frame.caption ? ` · ${frame.caption}` : ''}`));
      gallery.append(figure);
    });
    if (!frames(record).length) gallery.append(make('p', 'catalog-muted', '추출된 대표 이미지가 없습니다. 분석 상태와 안내를 확인해 주세요.'));
    $('catalogGallery').replaceChildren(gallery);
    const translated = hasTranslatedSubtitles(record) || partialTranslatedSubtitles(record).length > 0;
    $('catalogSubtitleView').value = translated ? 'both' : 'original';
    $('catalogSubtitleDownloadLanguage').value = translated ? 'ko' : 'original';
    renderTranscript(record);
    if (!$('catalogDetail').open) $('catalogDetail').showModal();
    renderDetailActivity();
    $('catalogDetail').scrollTop = 0;
    if (Array.isArray(record.subtitleTranslationPartial) && window.crypto?.subtle) {
      try {
        const source = JSON.stringify(record.transcript.map(cue => [cue.id ?? null, cue.start, cue.end, cue.text]));
        const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
        verifiedPartialSources.set(record, Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''));
      } catch (_) { verifiedPartialSources.delete(record); }
      if (state.detailId !== id || state.detailRequest !== detailRequest || !$('catalogDetail').open) return;
      if (!hasTranslatedSubtitles(record) && partialTranslatedSubtitles(record).length) {
        $('catalogSubtitleView').value = 'both';
        $('catalogSubtitleDownloadLanguage').value = 'ko';
      }
      // The live request/job keeps priority over saved completion. Refresh the
      // row and detail only after validating a retained partial translation.
      renderTranscript(record);
      render();
    }
  }

  function hasTranslatedSubtitles(record) {
    const original = Array.isArray(record?.transcript) ? record.transcript : [];
    const translated = record?.subtitleTranslation;
    return record?.subtitleLanguage === 'ko' && record.subtitleTranslationProgress?.complete !== false
      && original.length > 0 && Array.isArray(translated) && translated.length === original.length
      && translated.every((cue, index) => cue && typeof cue.text === 'string' && cue.text.trim()
        && cue.start === original[index].start && cue.end === original[index].end);
  }

  function partialTranslatedSubtitles(record) {
    const source = record?.transcript;
    const partial = record?.subtitleTranslationPartial;
    const progress = record?.subtitleTranslationProgress;
    const indexes = partialSourceIndexes(record);
    if (!Array.isArray(source) || source.length > 50000 || !Array.isArray(partial) || !partial.length || !indexes
      || progress.language !== 'ko' || progress.complete !== false
      || typeof progress.sourceComplete !== 'boolean' || typeof progress.sourceFingerprint !== 'string'
      || verifiedPartialSources.get(record) !== progress.sourceFingerprint.toLowerCase()
      || progress.totalCues !== source.length || progress.completedCues !== partial.length) return [];
    return partialCuesMatchSource(record, indexes) ? partial : [];
  }

  function renderTranscript(record = findRecord(state.detailId)) {
    if (!record) return;
    const sourceNames = { sidecar: '동반 자막 파일', embedded: '영상 내 텍스트 자막', audio: '전체 오디오 음성 인식', none: '대사 / 자막 없음' };
    const languageNames = { ja: '일본어', zh: '중국어', ko: '한국어', en: '영어' };
    const transcript = Array.isArray(record.transcript) ? record.transcript : [];
    const completeTranslation = hasTranslatedSubtitles(record);
    const translations = completeTranslation ? record.subtitleTranslation : partialTranslatedSubtitles(record);
    const sourceIndexes = completeTranslation ? translations.map((_, index) => index) : partialSourceIndexes(record) || [];
    const translationByIndex = new Map(translations.map((cue, offset) => [sourceIndexes[offset], cue]));
    const translated = translations.length > 0;
    const partial = translated && !completeTranslation;
    const translating = translationInProgress(record);
    $('catalogTranscript').dataset.translationActive = String(translating);
    const sourceKind = String(record.transcriptSource || '').split(':')[0];
    const language = record.transcriptLanguage && record.transcriptLanguage !== 'auto' ? ` · 원문 ${languageNames[record.transcriptLanguage] || record.transcriptLanguage}` : '';
    $('catalogTranscriptSource').textContent = `출처: ${sourceNames[sourceKind] || record.transcriptSource || '없음'} · ${transcript.length.toLocaleString()}구간${language}${translated ? partial ? ' · 한국어 부분 번역 있음' : ' · 한국어 번역 있음' : ''}`;
    const view = translated ? $('catalogSubtitleView').value : 'original';
    if (!translated) {
      $('catalogSubtitleView').value = 'original';
      $('catalogSubtitleDownloadLanguage').value = 'original';
    }
    $('catalogSubtitleView').querySelector('option[value="ko"]').disabled = !translated;
    $('catalogSubtitleView').querySelector('option[value="both"]').disabled = !translated;
    $('catalogSubtitleDownloadLanguage').querySelector('option[value="ko"]').disabled = !translated;
    $('catalogSubtitleDownloadLanguage').querySelector('option[value="ko"]').textContent = partial ? `한국어 부분 번역 (${translations.length} / ${transcript.length}구간)` : '한국어 번역';
    $('catalogSubtitleSrt').disabled = !transcript.length || state.subtitleDownloading;
    $('catalogSubtitleVtt').disabled = !transcript.length || state.subtitleDownloading;
    $('catalogSubtitleSaveFolder').disabled = !translated || state.subtitleFolderSaving || state.subtitleDownloading || state.starting || isActive(state.job);
    $('catalogSubtitleSaveFolder').textContent = state.subtitleFolderSaving ? '폴더에 저장 중…' : '영상 폴더에 저장';
    const lastTranslated = translations.length ? `마지막 번역 시각 ${subtitleTime(translations[translations.length - 1].end)}` : '마지막 번역 시각 없음';
    const counts = `한국어 번역 ${translations.length.toLocaleString()} / ${transcript.length.toLocaleString()}구간 · ${lastTranslated}`;
    const allSourceCuesTranslated = completeTranslation || translated && translations.length === transcript.length
      && record.subtitleTranslationProgress?.translationComplete === true;
    const refusal = subtitleRefusalNote(record);
    const pendingOnly = record.subtitleDiagnostic?.code === 'SUBTITLE_CUES_PENDING';
    const status = translating ? '이 영상의 한국어 번역이 진행 중입니다. 아직 처리되지 않은 구간은 미번역 상태로 표시합니다.'
      : allSourceCuesTranslated ? partial ? '저장된 원문 대사의 한국어 번역은 모두 끝났습니다. 원어 인식 확인이 남아 부분 자막으로 보관합니다.'
        : '한국어 번역은 원문 자막의 시작·종료 시각을 그대로 사용합니다. SRT / VTT를 영상과 함께 사용할 수 있습니다.'
        : pendingOnly ? translations.length === transcript.length
          ? '전체 구간 처리를 마쳤습니다. 모든 대사의 저장본은 있지만 이번 시도의 최종 번역 검수 확인은 남아 있습니다.'
          : `${processedSubtitleGaps(record) ? '전체 구간 처리를 마쳤습니다. ' : ''}검수 확인이 필요한 ${Math.max(0, transcript.length - translations.length).toLocaleString()}구간을 빈 구간으로 남기고 뒤쪽 번역도 보관했습니다. 남은 한국어 자막 번역 계속은 확인이 필요한 구간만 처리합니다.`
        : refusal ? '한국어 번역이 중단되었습니다. 저장된 원문과 검수된 번역은 보관합니다.'
        : record.subtitleError ? '한국어 번역이 중단되었습니다. ‘남은 한국어 자막 번역 계속’으로 저장된 원문과 시간을 사용해 이어서 번역할 수 있습니다.'
          : '한국어 미번역 구간이 남아 있습니다. 번역 복구가 필요합니다. 저장된 원문과 시간으로 한국어 번역만 복구할 수 있습니다.';
    const message = [partial ? `검수된 한국어 부분 자막 ${translations.length.toLocaleString()} / ${transcript.length.toLocaleString()}구간을 표시합니다.` : '',
      counts, status, partial ? '부분 SRT / VTT로 직접 저장할 수 있습니다.' : '',
      record.subtitleError ? `${partial && allSourceCuesTranslated ? '원어 확인 안내' : translating ? '이전 번역 안내' : '원인'}: ${record.subtitleError}` : '', refusal, subtitleExecutionNote(record)].filter(Boolean).join('\n');
    $('catalogSubtitleNotice').textContent = message;
    $('catalogSubtitleNotice').classList.remove('hidden');
    $('catalogSubtitleNotice').classList.toggle('catalog-error', !!record.subtitleError);
    renderSubtitleQuality(record);
    renderSubtitleAutoSave(record, translated);
    const lines = document.createDocumentFragment();
    transcript.slice(0, state.transcriptLimit).forEach((segment, index) => {
      const line = make('div', 'catalog-transcript-line');
      const body = make('div', 'catalog-transcript-text');
      if (view !== 'ko') body.append(make('p', translated && view === 'both' ? 'catalog-transcript-original' : '', segment.text));
      if (translated && view !== 'original') {
        if (translationByIndex.has(index)) body.append(make('p', 'catalog-transcript-translation', translationByIndex.get(index).text));
        else body.append(make('p', 'catalog-muted', `${translating ? '한국어 번역 중 · 아직 처리되지 않은 구간'
          : pendingOnly ? '한국어 검수 확인 필요 · 이 구간만 복구할 수 있습니다'
          : record.subtitleError ? '한국어 미번역 · 번역이 중단되었습니다' : '한국어 미번역 · 번역 복구가 필요합니다'}${view === 'ko' ? ` · 원문: ${segment.text}` : ''}`));
      }
      line.append(make('span', 'catalog-transcript-time', `${subtitleTime(segment.start)}${segment.end != null ? ` – ${subtitleTime(segment.end)}` : ''}`), body);
      lines.append(line);
    });
    if (transcript.length > state.transcriptLimit) {
      const more = make('button', 'btn btn-secondary', `${state.transcriptLimit.toLocaleString()} / ${transcript.length.toLocaleString()}구간 표시 · 대사 더 보기`);
      more.type = 'button';
      more.addEventListener('click', () => { state.transcriptLimit += 200; renderTranscript(record); });
      lines.append(more);
    }
    if (!transcript.length) lines.append(make('p', 'catalog-muted', '대사가 추출되지 않았습니다. 자막 / 음성 인식 오류 안내를 확인하고 복구 / 다시 분석하세요.'));
    $('catalogTranscript').replaceChildren(lines);
  }

  function renderSubtitleAutoSave(record, translated = hasTranslatedSubtitles(record)) {
    const notice = $('catalogSubtitleAutoSaveNotice');
    const saved = record.subtitleAutoSave;
    const path = typeof saved?.path === 'string' && saved.path ? `\n${saved.path}` : '';
    const error = typeof saved?.error === 'string' && saved.error ? saved.error : '원본 영상 폴더에 자막 파일을 쓰지 못했습니다.';
    const name = saved?.partial === true ? '한국어 부분 SRT' : '한국어 SRT';
    let message = saved?.status === 'saved' ? saved.updated === true ? `플레이어용 ${name}를 최신 분석으로 갱신했습니다.${path}${typeof saved.backupPath === 'string' ? `\n이전 자막 백업: ${saved.backupPath}` : ''}` : `${name}를 원본 영상 옆에 자동 저장했습니다.${path}`
      : saved?.status === 'unchanged' ? `동일한 ${name}가 원본 영상 옆에 있어 그대로 사용합니다.${path}`
      : saved?.status === 'failed' ? `영상 폴더에 ${name} 자동 저장 실패 · ${error}${path}\n저장된 번역 자막은 계속 사용할 수 있습니다. 아래 SRT 저장 버튼으로 내려받으세요.`
      : translated ? '이 기록에는 원본 영상 폴더의 SRT 자동 저장 내역이 없습니다. 영상 폴더에 저장 버튼으로 기존 자막을 저장하거나 SRT 저장 버튼으로 내려받을 수 있습니다.' : '';
    if (saved?.partial === true && ['saved', 'unchanged'].includes(saved?.status)) message += '\n확인된 번역 구간을 .ko.partial.srt로 보관했습니다. 기존 완성 자막(.ko.srt)은 그대로 보존합니다. 원어 인식 또는 번역 확인이 남아 있습니다. 플레이어에서 위 파일을 직접 불러오세요.';
    if (saved?.status === 'failed' && typeof saved.backupPath === 'string') message += `\n보존한 자막 백업: ${saved.backupPath}`;
    if (['saved', 'unchanged'].includes(saved?.status)) message += /\.videorandom-[a-f0-9]/i.test(saved.path || '')
      ? '\n기존 자막을 보존해 별도 이름으로 저장했습니다. 플레이어에서 위 경로의 SRT를 직접 불러오세요.'
      : '\n이미 재생 중인 플레이어에서는 자막을 다시 불러오거나 영상을 다시 여세요.';
    notice.textContent = message;
    notice.classList.toggle('hidden', !message);
    notice.classList.toggle('catalog-error', saved?.status === 'failed');
  }

  function renderSubtitleQuality(record) {
    const notice = $('catalogSubtitleQualityNotice');
    const quality = record.transcriptionQuality;
    const progress = record.subtitleTranslationProgress;
    const hasProgress = progress?.language === 'ko' && Number.isSafeInteger(progress.totalCues) && progress.totalCues > 0
      && progress.totalCues === record.transcript?.length && Number.isSafeInteger(progress.completedCues)
      && progress.completedCues >= 0 && progress.completedCues <= progress.totalCues;
    const translationStatus = hasProgress ? `한국어 번역 ${progress.completedCues.toLocaleString()} / ${progress.totalCues.toLocaleString()}구간${progress.complete === true ? ' 완료' : progress.translationComplete === true ? ' · 번역 검수 완료' : ' · 진행 기록 보관됨'}${progress.sourceComplete === false ? ' · 원어 인식 확인 필요' : ''}` : '';
    const sourceCount = Array.isArray(record.transcript) && record.transcript.length ? `인식된 원어 대사 ${record.transcript.length.toLocaleString()}구간` : '';
    if (!quality || typeof quality !== 'object') {
      const existingSubtitle = /^(?:sidecar|embedded):/.test(record.transcriptSource || '');
      notice.textContent = [existingSubtitle ? '기존 자막을 사용했습니다. 이 결과에는 새 음성 인식 모델·장치 기록이 없습니다.'
        : record.transcript?.length ? '전체 음성 처리 확인 기록이 없습니다. 누락이 있으면 정확도 우선으로 복구 / 다시 분석하세요.' : '', sourceCount, translationStatus].filter(Boolean).join('\n');
      notice.classList.toggle('hidden', !notice.textContent);
      notice.classList.remove('catalog-error');
      return;
    }
    const audit = quality.audit || {};
    const unresolved = Array.isArray(audit.unresolved) ? audit.unresolved : [];
    const processed = Number.isFinite(quality.processedUntil) ? time(quality.processedUntil) : '확인 중';
    const duration = Number.isFinite(quality.duration) ? time(quality.duration) : time(record.duration);
    const actualSpeech = window.videoAnalysisProgress?.formatSpeechMetadata(quality) || '모델·장치 미확인';
    const lines = [`실제 음성 인식: ${actualSpeech} · 처리 ${processed} / ${duration}`];
    if (sourceCount) lines.push(sourceCount);
    if (Number.isFinite(audit.speechSeconds) && Number.isFinite(audit.unresolvedSpeechSeconds)) {
      lines.push(`발화 검출 ${time(audit.speechSeconds)} · 대사와 맞지 않는 발화 ${time(audit.unresolvedSpeechSeconds)} · 구간 수만으로 전체 대사 인식 여부를 판단할 수 없습니다.`);
    }
    if (Number.isFinite(audit.acousticCandidateSeconds) && Number.isFinite(audit.unresolvedAcousticSeconds)) {
      lines.push(`별도 음향 후보 ${time(audit.acousticCandidateSeconds)} · 대사와 맞지 않는 음향 ${time(audit.unresolvedAcousticSeconds)} · 음악·효과음이 포함될 수 있습니다.`);
    }
    if (audit.deferredAcousticSeconds > 0) lines.push(`장편 음향 후보 중 ${time(audit.deferredAcousticSeconds)}는 1차 인식만 마쳤으며 음향 재인식이 보류됐습니다.`);
    if (quality.parallelMemoryFallback) lines.push('GPU 메모리가 부족해 남은 음성 구간은 하나씩 처리했습니다.');
    if (quality.profile === 'accurate' && quality.recognitionRevision !== 4) lines.push('이전 인식 방식으로 저장한 결과입니다. 음향 누락 재검수를 적용하려면 원문부터 다시 분석하세요.');
    if (quality.processingComplete === true) lines.push('전체 음성 파일 처리는 끝났습니다. 아래 내용은 별도의 누락·신뢰도 검수 결과입니다.');
    const unauditedFast = ['fast', 'turbo'].includes(quality.profile) && quality.complete === true && audit.complete !== true && !unresolved.length;
    lines.push(unauditedFast ? quality.profile === 'turbo'
      ? '초고속 모드는 가벼운 모델·묶음 인식·번역 1회를 사용하며 누락 재검사·단어 정렬·번역 추가 검수를 생략합니다. 정확도 우선보다 정확도가 낮아질 수 있습니다.'
      : '빠르게 모드는 발화 누락 검사를 생략합니다. 자막을 더 정확히 만들려면 정확도 우선으로 다시 분석하세요.' : quality.complete === true && audit.complete === true && !unresolved.length
      ? '전체 음성 처리와 발화 누락 점검을 마쳤습니다. 인식과 번역의 정확성은 원문과 대조해 확인할 수 있습니다.'
      : '확인이 필요한 구간이 남아 있습니다. 이 결과를 전체 대사가 완성된 자막으로 간주하지 마세요.');
    if (unresolved.length) lines.push('확인 필요: ' + unresolved.slice(0, 8).map(range => `${time(range.start)}–${time(range.end)}`).join(', '));
    const unresolvedCount = Number.isSafeInteger(audit.unresolvedCount) && audit.unresolvedCount >= unresolved.length ? audit.unresolvedCount : unresolved.length;
    if (unresolvedCount) {
      const reasons = { possible_missing_speech: '발화 누락 의심', possible_missing_audio: '대사 없는 음향 확인', acoustic_audit_unavailable: '별도 음향 검사 미완료', low_confidence: '대사 신뢰도 확인', recovery_alignment_conflict: '대사 정렬 충돌', audit_unavailable: '누락 검사 미완료', boundary_range_limit: '발화 경계 표시 한도', source_audio_damaged: '원본 음성 손상 확인' };
      const counts = audit.unresolvedByReason && typeof audit.unresolvedByReason === 'object' ? Object.entries(audit.unresolvedByReason)
        .filter(([key, value]) => reasons[key] && Number.isSafeInteger(value) && value > 0 && value <= unresolvedCount)
        .map(([key, value]) => `${reasons[key]} ${value.toLocaleString()}개`) : [];
      lines.push(`추가 확인 ${unresolvedCount.toLocaleString()}개${counts.length ? ` · ${counts.join(' / ')}` : ''}${audit.unresolvedTruncated === true ? ` · 시간 목록은 ${unresolved.length.toLocaleString()}개 표본` : ''}`);
    }
    if (translationStatus) lines.push(translationStatus);
    notice.textContent = lines.join('\n');
    notice.classList.remove('hidden');
    notice.classList.toggle('catalog-error', !unauditedFast && (quality.complete !== true || audit.complete !== true || unresolved.length > 0));
  }

  async function downloadSubtitles(format) {
    if (state.detailLoading) return;
    const record = findRecord(state.detailId);
    if (!record || state.subtitleDownloading) return;
    const language = $('catalogSubtitleDownloadLanguage').value === 'ko' ? 'ko' : 'original';
    const partial = language === 'ko' && !hasTranslatedSubtitles(record) && partialTranslatedSubtitles(record).length > 0;
    state.subtitleDownloading = true;
    renderTranscript(record);
    try {
      const response = await fetch(`/api/analysis/results/${encodeURIComponent(record.id)}/subtitles?format=${format}&language=${language}${partial ? '&partial=1' : ''}`);
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `자막 저장 실패 (${response.status})`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = make('a');
      const basename = String(record.name || '영상').replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
      anchor.href = url;
      anchor.download = `${basename}.${language === 'ko' ? 'ko' : 'original'}${partial ? '.partial' : ''}.${format}`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      if (state.detailId === record.id) {
        $('catalogSubtitleNotice').textContent = partial ? `한국어 부분 ${format.toUpperCase()} 자막을 저장했습니다. 원어 인식이나 번역 확인이 남아 있습니다. 복구 / 다시 분석으로 이어서 완성하세요.` : `${language === 'ko' ? '한국어 번역' : '원문'} ${format.toUpperCase()} 자막을 저장했습니다.`;
        $('catalogSubtitleNotice').classList.remove('catalog-error');
      }
    } catch (error) {
      if (state.detailId === record.id) {
        $('catalogSubtitleNotice').textContent = `자막 저장 실패 · ${error.message}`;
        $('catalogSubtitleNotice').classList.add('catalog-error');
      }
    } finally {
      state.subtitleDownloading = false;
      const current = findRecord(state.detailId);
      $('catalogSubtitleSrt').disabled = !current?.transcript?.length;
      $('catalogSubtitleVtt').disabled = !current?.transcript?.length;
    }
  }

  async function saveSubtitlesInFolder(id = state.detailId) {
    if (state.detailLoading) return;
    const record = findRecord(typeof id === 'string' ? id : state.detailId);
    if (!record || state.subtitleFolderSaving || state.subtitleDownloading || state.starting || isActive(state.job)
        || !(subtitleCounts(record)?.completed > 0 || hasTranslatedSubtitles(record) || partialTranslatedSubtitles(record).length)) return;
    state.subtitleFolderSaving = true;
    let saveError = '';
    if (state.detailId === record.id && $('catalogDetail').open) renderTranscript(record);
    render();
    try {
      const result = await request(`/api/analysis/results/${encodeURIComponent(record.id)}/subtitles/save`, jsonOptions('POST', {}));
      const savedRecord = result.record;
      const syncSavedState = target => {
        if (target?.id !== record.id || target.path !== record.path) return;
        if (savedRecord?.id === record.id && savedRecord.path === record.path) {
          // Saving a sidecar changes result state, never source cues or their
          // fingerprint proof. Keep the existing validated subtitle mapping.
          if (['completed', 'partial', 'failed'].includes(savedRecord.status)) target.status = savedRecord.status;
          if (savedRecord.health && typeof savedRecord.health === 'object' && !Array.isArray(savedRecord.health)) target.health = savedRecord.health;
          if (Array.isArray(savedRecord.warnings)) target.warnings = savedRecord.warnings;
          if (typeof savedRecord.savedAt === 'string') target.savedAt = savedRecord.savedAt;
          if (Object.hasOwn(savedRecord, 'recovery')) target.recovery = savedRecord.recovery;
        }
        if (result.subtitleAutoSave) target.subtitleAutoSave = result.subtitleAutoSave;
      };
      syncSavedState(record);
      syncSavedState(findRecord(record.id));
      if (result.subtitleAutoSave?.status === 'failed') saveError = result.subtitleAutoSave.error || '자막 파일을 저장하지 못했습니다.';
      else notice('저장된 한국어 자막을 영상 폴더에 저장했습니다. 번역 작업은 다시 실행하지 않았습니다.');
      if (state.job && !isActive(state.job)) {
        for (const result of state.job.results || []) syncSavedState(result);
        displayJob(state.job);
      }
      if (state.detailId === record.id && $('catalogDetail').open) renderSubtitleAutoSave(record, true);
    } catch (error) {
      saveError = error.message;
    } finally {
      state.subtitleFolderSaving = false;
      render();
      if (saveError) notice(`영상 폴더에 자막 저장 실패 · ${saveError}`, true);
      const current = findRecord(state.detailId);
      if (current && $('catalogDetail').open) {
        renderTranscript(current);
        if (current.id === record.id) {
          if (!fileActivity(current)) {
            $('catalogDetailHealth').textContent = healthLabel(current);
            $('catalogDetailRepairNote').textContent = detailRepairNote(current);
          }
          const warnings = [...(Array.isArray(current.warnings) ? current.warnings : []), ...(current.error ? [current.error] : []),
            ...(current.subtitleError ? [current.subtitleError] : []), subtitleRefusalNote(current), subtitleExecutionNote(current)].filter(Boolean);
          $('catalogDetailWarnings').textContent = warnings.join('\n');
          $('catalogDetailWarnings').classList.toggle('hidden', !warnings.length);
        }
      }
      if (saveError && state.detailId === record.id && $('catalogDetail').open) {
        $('catalogSubtitleAutoSaveNotice').textContent = `영상 폴더에 자막 저장 실패 · ${saveError}`;
        $('catalogSubtitleAutoSaveNotice').classList.remove('hidden');
        $('catalogSubtitleAutoSaveNotice').classList.add('catalog-error');
      }
    }
  }

  function openZoom(record, frame) {
    $('catalogZoomImage').src = frameUrl(record, frame);
    $('catalogZoomImage').alt = frame.caption || `${record.name} ${time(frame.timestamp)} 장면`;
    $('catalogZoomCaption').textContent = `${record.name} · ${time(frame.timestamp)}${frame.caption ? ` · ${frame.caption}` : ''}`;
    if (!$('catalogZoom').open) $('catalogZoom').showModal();
  }

  async function saveDetail(event) {
    event.preventDefault();
    if (state.detailLoading) return;
    if (!state.detailId || state.saving || isActive(state.job)) return;
    const id = state.detailId;
    state.saving = true;
    $('catalogSave').disabled = true;
    $('catalogSaveStatus').textContent = '저장 중…';
    try {
      const data = await request(`/api/analysis/results/${encodeURIComponent(id)}`, jsonOptions('PUT', {
        summary: $('catalogEditSummary').value.trim(), plot: $('catalogEditPlot').value.trim(),
        dialogueSummary: $('catalogEditDialogue').value.trim(),
        labels: [...new Set($('catalogEditLabels').value.split(',').map(value => value.trim()).filter(Boolean))]
      }));
      mergeRecords([data.result || data.record || data]);
      render();
      $('catalogSaveStatus').textContent = '저장했습니다. 엑셀에도 수정한 내용이 반영됩니다.';
    } catch (error) { $('catalogSaveStatus').textContent = `저장 실패 · ${error.message}`; }
    finally { state.saving = false; $('catalogSave').disabled = state.detailLoading || isActive(state.job); }
  }

  function onScan(files) {
    state.scanned = Array.isArray(files) ? files.filter(file => file && file.path) : [];
    state.selected.clear();
    state.page = 0;
    if ($('catalogRows')) render();
  }

  window.videoCatalog = { onScan, onPick };
  document.addEventListener('DOMContentLoaded', () => {
    restoreSettings();
    ['catalogMode', 'catalogFrameCount', 'catalogTranscribe', 'catalogRemoteUrl', 'catalogTranscriptLanguage', 'catalogTranslateSubtitles', 'catalogSubtitleQuality'].forEach(id => $(id).addEventListener('change', () => { settingsChanged(); scheduleAutoSettings(id); if (state.config) renderToolStatus(); }));
    $('catalogUseFastSettings').addEventListener('click', () => {
      $('catalogSubtitleQuality').value = 'fast';
      $('catalogTranscribe').checked = false;
      state.settingsFields.add('catalogTranscribe');
      settingsChanged();
      const revision = scheduleAutoSettings('catalogSubtitleQuality');
      notice('속도 우선 설정을 선택했습니다. 이 PC의 다음 분석 설정을 저장하고 있습니다…');
      state.fastNoticeRevision = state.noticeRevision;
      state.fastSave = { settingsRevision: revision, noticeRevision: state.noticeRevision };
    });
    $('catalogAutoEnabled').addEventListener('change', event => changeAutoPick({ enabled: event.target.checked }));
    $('catalogAutoResume').addEventListener('click', () => changeAutoPick({ resume: true }));
    $('catalogQueueRefresh').addEventListener('click', refreshQueue);
    $('catalogQueueAdd').addEventListener('click', enqueueSelected);
    $('catalogQueuePause').addEventListener('click', () => mutateQueue('', 'PUT', { paused: state.queue?.paused !== true }));
    $('catalogQueueClear').addEventListener('click', () => mutateQueue('/pending', 'DELETE', {}));
    $('catalogQueueIssuesClear').addEventListener('click', () => deleteQueueIssues({ clearAll: true }));
    $('winnerAutoResume').addEventListener('click', resumeWinnerAnalysis);
    $('catalogStorageCopy').addEventListener('click', () => copyText(state.config?.storage?.directory, '이 PC의 분석 결과 저장 폴더 경로를 복사했습니다. 파일 탐색기 주소창에 붙여 넣으면 열 수 있습니다.'));
    ['catalogRemoteUrl', 'catalogConnectionCode'].forEach(id => $(id).addEventListener('input', () => {
      state.connectionRevision++;
      if (id === 'catalogRemoteUrl' && state.connection && savedRemoteOrigin($('catalogRemoteUrl').value) !== state.connection.remoteUrl
          && $('catalogConnectionCode').value.trim() === state.connection.connectionCode) { $('catalogConnectionCode').value = ''; state.connectionCodeOrigin = ''; }
      if (id === 'catalogConnectionCode') state.connectionCodeOrigin = savedRemoteOrigin($('catalogRemoteUrl').value);
      $('catalogRemoteStatus').textContent = '';
      settingsChanged(id !== 'catalogConnectionCode');
      scheduleAutoSettings(id);
    }));
    $('catalogRemoteCheck').addEventListener('click', checkRemote);
    $('catalogConnectionForget').addEventListener('click', forgetConnection);
    $('catalogHostStart').addEventListener('click', () => changeHost('start'));
    $('catalogHostStop').addEventListener('click', () => changeHost('stop'));
    $('catalogHostCodeCopy').addEventListener('click', () => copyText($('catalogHostCode').value, '연결 코드를 복사했습니다. 다른 PC의 분석 설정에 입력하세요.'));
    $('catalogHostCodeReveal').addEventListener('click', () => {
      const reveal = $('catalogHostCode').type === 'password';
      $('catalogHostCode').type = reveal ? 'text' : 'password';
      $('catalogHostCodeReveal').textContent = reveal ? '숨기기' : '보기';
      $('catalogHostCodeReveal').setAttribute('aria-pressed', String(reveal));
    });
    $('catalogHostSettings').addEventListener('toggle', () => {
      if (!$('catalogHostSettings').open) {
        $('catalogHostCode').type = 'password';
        $('catalogHostCodeReveal').textContent = '보기';
        $('catalogHostCodeReveal').setAttribute('aria-pressed', 'false');
      }
    });
    ['catalogSearch', 'catalogStatusFilter', 'catalogShowSaved'].forEach(id => $(id).addEventListener(id === 'catalogSearch' ? 'input' : 'change', () => { state.page = 0; render(); }));
    $('catalogSubtitleIncomplete').addEventListener('click', () => {
      $('catalogShowSaved').checked = true;
      $('catalogSearch').value = '';
      $('catalogStatusFilter').value = 'subtitle-incomplete';
      state.page = 0;
      render();
    });
    $('catalogSort').addEventListener('change', () => {
      $('catalogSort').value = catalogSort.normalizeOrder($('catalogSort').value);
      try { localStorage.setItem(SORT_STORAGE_KEY, $('catalogSort').value); } catch (_) { /* Sorting still works without stored preferences. */ }
      state.page = 0;
      render();
    });
    $('catalogShowSaved').addEventListener('change', () => {
      const keys = new Set(allFiles().map(file => pathKey(file.path)));
      state.selected.forEach(key => { if (!keys.has(key)) state.selected.delete(key); });
      updateSelectionUI();
    });
    $('catalogSelectAll').addEventListener('change', event => {
      state.filtered.forEach(file => { if (event.target.checked) state.selected.add(pathKey(file.path)); else state.selected.delete(pathKey(file.path)); });
      render();
    });
    $('catalogClearSelection').addEventListener('click', () => { state.selected.clear(); render(); });
    $('catalogFolderNew')?.addEventListener('click', () => openLibraryAction('create', $('catalogFolderNew')));
    $('catalogFolderRename')?.addEventListener('click', () => openLibraryAction('rename', $('catalogFolderRename')));
    $('catalogFolderRemove')?.addEventListener('click', () => openLibraryAction('remove', $('catalogFolderRemove')));
    $('catalogTrashSelected')?.addEventListener('click', () => openLibraryAction('trash', $('catalogTrashSelected')));
    $('catalogFolderMove')?.addEventListener('click', async () => {
      const ids = selectedLibraryResults().map(record => record.id);
      if (!ids.length) return;
      const folderId = $('catalogFolderDestination').value || null;
      const moved = await changeLibrary('/folder-membership', jsonOptions('PUT', { ids, folderId }), `결과 ${ids.length}개를 이동했습니다.`);
      if (moved) { state.selected.clear(); render(); }
    });
    $('catalogManageCancel')?.addEventListener('click', () => $('catalogManageDialog').close());
    $('catalogManageDialog')?.addEventListener('close', () => {
      const trigger = library.action?.trigger;
      library.action = null;
      (trigger && !trigger.disabled && !trigger.classList.contains('hidden') ? trigger : $('catalogFolderNew')).focus();
    });
    $('catalogManageForm')?.addEventListener('submit', async event => {
      event.preventDefault();
      const action = library.action;
      if (!action) return;
      const name = $('catalogManageName').value.trim();
      const endpoint = action.folder ? `/folders/${encodeURIComponent(action.folder.id)}` : '/folders';
      const [url, options, message] = {
        create: ['/folders', jsonOptions('POST', { name }), '폴더를 만들었습니다.'],
        rename: [endpoint, jsonOptions('PUT', { name }), '폴더 이름을 바꿨습니다.'],
        remove: [endpoint, { method: 'DELETE' }, '폴더를 삭제하고 안의 결과를 미분류로 옮겼습니다.'],
        trash: ['/trash', jsonOptions('POST', { ids: action.ids }), `영상 ${action.ids.length}개의 분석 결과를 휴지통으로 옮겼습니다.`]
      }[action.kind];
      const result = await changeLibrary(url, options, message, 'catalogManageError');
      if (!result) return;
      if (action.kind === 'create' && result.folder) $('catalogFolderDestination').value = result.folder.id;
      if ($('catalogManageDialog').open) $('catalogManageDialog').close();
    });
    $('catalogTrashOpen')?.addEventListener('click', async () => {
      $('catalogTrashDialog').showModal();
      await showTrash(0);
    });
    $('catalogTrashClose')?.addEventListener('click', () => $('catalogTrashDialog').close());
    $('catalogTrashDialog')?.addEventListener('close', () => { library.trashRequest++; $('catalogTrashOpen').focus(); });
    $('catalogTrashPrev')?.addEventListener('click', () => showTrash(library.trashPage - 1));
    $('catalogTrashNext')?.addEventListener('click', () => showTrash(library.trashPage + 1));
    $('catalogPrevPage').addEventListener('click', () => { state.page--; render(); });
    $('catalogNextPage').addEventListener('click', () => { state.page++; render(); });
    $('catalogRefresh').addEventListener('click', refresh);
    $('catalogAnalyze').addEventListener('click', startAnalysis);
    $('catalogCancel').addEventListener('click', cancelAnalysis);
    $('catalogExport').addEventListener('click', exportExcel);
    $('catalogDetailClose').addEventListener('click', () => $('catalogDetail').close());
    $('catalogDetailRepair').addEventListener('click', () => repairResult(state.detailId));
    $('catalogSubtitleRepair').addEventListener('click', () => repairTranslation(state.detailId));
    $('catalogDetailPrimaryRepair').addEventListener('click', () => {
      const record = findRecord(state.detailId);
      const action = primaryRecoveryAction(record);
      return runRecoveryAction(record, action);
    });
    $('catalogSubtitleView').addEventListener('change', () => renderTranscript());
    $('catalogSubtitleSrt').addEventListener('click', () => downloadSubtitles('srt'));
    $('catalogSubtitleVtt').addEventListener('click', () => downloadSubtitles('vtt'));
    $('catalogSubtitleSaveFolder').addEventListener('click', saveSubtitlesInFolder);
    $('catalogDetail').addEventListener('close', () => {
      state.detailRequest++;
      state.detailLoading = false;
      const origin = [...document.querySelectorAll('.catalog-file-name')].find(element => element.dataset.recordId === String(state.detailId));
      (origin || $('catalogRefresh')).focus();
    });
    $('catalogZoomClose').addEventListener('click', () => $('catalogZoom').close());
    $('catalogZoom').addEventListener('close', () => { $('catalogZoomImage').removeAttribute('src'); });
    $('catalogEditForm').addEventListener('submit', saveDetail);
    render();
    refresh();
  });
})();
