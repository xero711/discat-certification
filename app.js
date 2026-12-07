"use strict";

const DEFAULT_API_BASE_URL = "https://guard-api.xero-x.me";
const API_BASE_STORAGE_KEY = "discat_guard_certification_api_base";
const PENDING_OAUTH_STORAGE_KEY = "discat_guard_pending_oauth_v1";
const PENDING_OPERATION_STORAGE_KEY = "discat_guard_pending_operation_v1";
const BROWSER_INSTANCE_STORAGE_KEY = "discat_guard_browser_instance_id_v2";
const PRODUCTION_ORIGIN = "https://xero-x.me";
const DISCORD_SNOWFLAKE_PATTERN = /^\d+$/;
const VERIFY_HOLD_DURATION_MS = 2000;
const DEFAULT_VERIFY_BUTTON_LABEL = "2秒長押しで認証";
const VERIFY_OPERATION_POLL_INITIAL_MS = 750;
const VERIFY_OPERATION_POLL_MAX_MS = 1500;
const VERIFY_OPERATION_FETCH_TIMEOUT_MS = 8000;
const VERIFY_OPERATION_TIMEOUT_MS = 55000;

const elements = {
  statusLabel: document.querySelector("[data-status-label]"),
  panel: document.querySelector("[data-state-panel]"),
  title: document.querySelector("[data-state-title]"),
  message: document.querySelector("[data-state-message]"),
  button: document.querySelector("[data-verify-button]"),
  buttonLabel: document.querySelector("[data-button-label]"),
  holdHint: document.querySelector("[data-hold-hint]"),
  serverName: document.querySelector("[data-server-name]"),
  serverCard: document.querySelector("[data-server-card]"),
  serverIconImage: document.querySelector("[data-server-icon-image]"),
  returnActions: document.querySelector("[data-return-actions]"),
  returnAppLink: document.querySelector("[data-return-app-link]"),
  returnWebLink: document.querySelector("[data-return-web-link]"),
};

const params = new URLSearchParams(window.location.search);
const oauthCode = String(params.get("code") ?? "").trim();
const oauthError = String(params.get("error") ?? "").trim();
const rawOauthState = String(params.get("state") ?? "").trim();
const oauthState = parseOAuthState(rawOauthState);
const token = String(params.get("token") ?? oauthState.token ?? "").trim();
const guildId = String(params.get("guild_id") ?? oauthState.guildId ?? "").trim();
const apiBase = resolveApiBase();
let discordReturnTarget = buildDiscordReturnTarget(guildId);
let restrictedGuildCheckEnabled = true;
let buttonAction = startDiscordOAuth;
const holdState = {
  active: false,
  completed: false,
  startedAt: 0,
  pointerId: null,
  timerId: 0,
  frameId: 0,
  baseLabel: DEFAULT_VERIFY_BUTTON_LABEL,
};

void boot();

async function boot() {
  initializeVerifyHoldButton();
  elements.serverIconImage?.addEventListener("error", () => {
    elements.serverIconImage.hidden = true;
    delete elements.serverCard?.dataset.hasIcon;
  });

  const canRetry = Boolean(apiBase && (token || guildId));

  if ((oauthCode || oauthError || rawOauthState) && !oauthState.valid) {
    setState({
      status: "認証エラー",
      title: "認証を確認できませんでした",
      message: canRetry
        ? "認証を開始したブラウザーで、もう一度お試しください。"
        : "認証リンクが無効か期限切れです。Discordの認証パネルからやり直してください。",
      tone: "error",
      disabled: !canRetry,
      button: canRetry ? "認証する" : "認証不可",
    });
    return;
  }

  if (oauthError) {
    setState({
      status: "認証キャンセル",
      title: "Discord認証が完了していません",
      message: canRetry ? "" : "Discordの認証パネルからもう一度お試しください。",
      tone: "error",
      disabled: !canRetry,
      button: canRetry ? "認証する" : "認証不可",
    });
    return;
  }

  if (!apiBase) {
    setState({
      status: "設定エラー",
      title: "Guard API URLが未設定です",
      message: "",
      tone: "error",
      disabled: true,
      button: "認証不可",
    });
    return;
  }

  if (!token && !guildId) {
    setState({
      status: "リンクエラー",
      title: "認証先サーバーが不足しています",
      message: "",
      tone: "error",
      disabled: true,
      button: "認証不可",
    });
    return;
  }

  try {
    const canContinue = token ? await loadSessionContext() : await loadGuildContext();
    if (!canContinue) {
      return;
    }
  } catch (error) {
    setState({
      status: "認証失敗",
      title: "認証できませんでした",
      message: connectionErrorMessage(error),
      tone: "error",
      disabled: false,
      button: "認証する",
    });
    return;
  }

  if (oauthCode) {
    void completeOAuthVerification();
  } else if (
    typeof readPendingVerificationOperation === "function"
    && typeof resumePendingVerificationOperation === "function"
    && readPendingVerificationOperation()
  ) {
    void resumePendingVerificationOperation(readPendingVerificationOperation());
  } else {
    setState({
      status: "認証待ち",
      title: "認証を開始できます",
      message: "",
      disabled: false,
    });
  }
}

function initializeVerifyHoldButton() {
  const button = elements.button;
  if (!button) {
    return;
  }
  button.style.setProperty("--hold-progress", "0");
  button.addEventListener("pointerdown", beginVerifyHold);
  button.addEventListener("pointerup", cancelVerifyHold);
  button.addEventListener("pointercancel", cancelVerifyHold);
  button.addEventListener("pointerleave", cancelVerifyHold);
  button.addEventListener("lostpointercapture", cancelVerifyHold);
  button.addEventListener("keydown", handleVerifyHoldKeyDown);
  button.addEventListener("keyup", handleVerifyHoldKeyUp);
  button.addEventListener("blur", cancelVerifyHold);
  // A long press on a phone opens the context menu or starts text selection; neither belongs on a hold button.
  button.addEventListener("contextmenu", (event) => {
    event.preventDefault();
  });
}

function beginVerifyHold(event) {
  const button = elements.button;
  if (!button || button.disabled || holdState.active || holdState.completed) {
    return;
  }
  const isPointerEvent = typeof PointerEvent !== "undefined" && event instanceof PointerEvent;
  if (isPointerEvent && event.button !== 0) {
    return;
  }
  event.preventDefault();
  holdState.active = true;
  holdState.completed = false;
  holdState.startedAt = performance.now();
  holdState.baseLabel = elements.buttonLabel?.textContent || DEFAULT_VERIFY_BUTTON_LABEL;
  holdState.pointerId = isPointerEvent ? event.pointerId : null;
  if (holdState.pointerId !== null && typeof button.setPointerCapture === "function") {
    try {
      button.setPointerCapture(holdState.pointerId);
    } catch {
      // Pointer capture is a nicety, not a requirement.
    }
  }
  button.classList.add("is-holding");
  button.classList.remove("is-complete");
  updateVerifyHoldProgress(0);
  holdState.timerId = window.setTimeout(completeVerifyHold, VERIFY_HOLD_DURATION_MS);
  holdState.frameId = window.requestAnimationFrame(updateVerifyHoldFrame);
}

function handleVerifyHoldKeyDown(event) {
  if (![" ", "Enter"].includes(event.key) || event.repeat) {
    return;
  }
  beginVerifyHold(event);
}

function handleVerifyHoldKeyUp(event) {
  if (![" ", "Enter"].includes(event.key)) {
    return;
  }
  cancelVerifyHold();
}

function updateVerifyHoldFrame(now) {
  if (!holdState.active) {
    return;
  }
  const elapsed = Math.max(0, now - holdState.startedAt);
  updateVerifyHoldProgress(Math.min(1, elapsed / VERIFY_HOLD_DURATION_MS));
  holdState.frameId = window.requestAnimationFrame(updateVerifyHoldFrame);
}

function updateVerifyHoldProgress(progress) {
  elements.button?.style.setProperty("--hold-progress", progress.toFixed(3));
  if (!elements.buttonLabel) {
    return;
  }
  if (progress >= 1) {
    elements.buttonLabel.textContent = "認証へ進みます";
    return;
  }
  const remaining = Math.max(1, Math.ceil((VERIFY_HOLD_DURATION_MS * (1 - progress)) / 1000));
  const label = `そのまま長押し ${remaining}秒`;
  if (elements.buttonLabel.textContent !== label) {
    elements.buttonLabel.textContent = label;
  }
}

function completeVerifyHold() {
  if (!holdState.active) {
    return;
  }
  clearVerifyHoldTimers();
  releaseVerifyPointerCapture();
  holdState.active = false;
  holdState.completed = true;
  elements.button?.classList.remove("is-holding");
  elements.button?.classList.add("is-complete");
  elements.button?.style.setProperty("--hold-progress", "1");
  setVerifyControlsDisabled(true);
  if (elements.buttonLabel) {
    elements.buttonLabel.textContent = "認証へ進みます";
  }
  void Promise.resolve(buttonAction()).catch((error) => {
    setState({
      status: "認証失敗",
      title: "認証できませんでした",
      message: connectionErrorMessage(error),
      tone: "error",
      disabled: false,
      button: "認証する",
    });
  });
}

function cancelVerifyHold() {
  if (!holdState.active) {
    return;
  }
  clearVerifyHoldTimers();
  releaseVerifyPointerCapture();
  holdState.active = false;
  elements.button?.classList.remove("is-holding");
  elements.button?.style.setProperty("--hold-progress", "0");
  if (elements.buttonLabel) {
    elements.buttonLabel.textContent = holdState.baseLabel || DEFAULT_VERIFY_BUTTON_LABEL;
  }
}

function resetVerifyHoldButton() {
  cancelVerifyHold();
  holdState.completed = false;
  elements.button?.classList.remove("is-holding", "is-complete");
  elements.button?.style.setProperty("--hold-progress", "0");
}

function setVerifyControlsDisabled(disabled) {
  if (elements.button) elements.button.disabled = disabled;
  if (elements.holdHint) elements.holdHint.hidden = disabled;
}

function clearVerifyHoldTimers() {
  window.clearTimeout(holdState.timerId);
  window.cancelAnimationFrame(holdState.frameId);
  holdState.timerId = 0;
  holdState.frameId = 0;
}

function releaseVerifyPointerCapture() {
  const button = elements.button;
  if (button && holdState.pointerId !== null && typeof button.releasePointerCapture === "function") {
    try {
      button.releasePointerCapture(holdState.pointerId);
    } catch {
      // The pointer may already have been released.
    }
  }
  holdState.pointerId = null;
}

async function startDiscordOAuth() {
  if ((!token && !guildId) || !apiBase) {
    return;
  }
  try {
    window.localStorage.setItem(API_BASE_STORAGE_KEY, apiBase);
  } catch {
    // Storage is optional.
  }
  try {
    const browserBinding = createBrowserBinding();
    const response = await fetchVerificationResponse(`${apiBase}/verify/oauth/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token,
        guild_id: guildId,
        redirect_uri: currentRedirectUri(),
        browser_binding: browserBinding,
      }),
      cache: "no-store",
      credentials: "omit",
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.ok || !payload.authorize_url || !payload.state) {
      throw new Error(verificationApiErrorMessage(response.status, payload));
    }
    const authorizeUrl = trustedDiscordAuthorizeUrl(payload.authorize_url);
    if (!authorizeUrl) {
      throw new Error("Discord OAuth2の認証先URLが不正です。");
    }
    clearPendingVerificationOperation();
    window.sessionStorage.setItem(PENDING_OAUTH_STORAGE_KEY, JSON.stringify({
      state: payload.state,
      browserBinding,
      token,
      guildId,
      createdAt: Date.now(),
    }));
    window.location.href = authorizeUrl;
  } catch (error) {
    setState({
      status: "認証失敗",
      title: "認証を開始できませんでした",
      message: connectionErrorMessage(error),
      tone: "error",
      disabled: false,
      button: "再試行",
    });
  }
}

async function completeOAuthVerification() {
  setState({
    status: "認証中",
    title: "認証中です",
    message: "",
    disabled: true,
    button: "認証中",
  });

  try {
    const response = await fetchVerificationResponse(`${apiBase}/verify/oauth/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        oauth_state: oauthState.state,
        browser_binding: oauthState.browserBinding,
        issuer: String(params.get("iss") || ""),
        token,
        guild_id: guildId,
        code: oauthCode,
        redirect_uri: currentRedirectUri(),
        device: await devicePayload(),
      }),
      cache: "no-store",
      credentials: "omit",
    }, 90000).catch(() => { throw verificationOutcomeUnknownError(); });
    let payload = await response.json().catch(() => ({}));
    if (response.status === 202 && isPendingVerificationOperation(payload)) {
      if (typeof savePendingVerificationOperation === "function") {
        savePendingVerificationOperation(payload);
      }
      if (typeof clearPendingOAuthStorage === "function") {
        clearPendingOAuthStorage();
      }
      payload = await waitForVerificationOperation(payload);
      if (typeof clearPendingVerificationOperation === "function") {
        clearPendingVerificationOperation();
      }
    }
    const isPendingReview =
      payload?.status === "pending_review"
      || payload?.bot?.status === "pending_review"
      || payload?.bot?.action_taken === "review";
    if (isPendingReview) {
      if (typeof clearPendingOAuthStorage === "function") {
        clearPendingOAuthStorage();
      }
      if (typeof clearPendingVerificationOperation === "function") {
        clearPendingVerificationOperation();
      }
      rememberDiscordReturn(payload);
      window.history.replaceState({}, "", currentRedirectUri());
      setState({
        status: "承認待ち",
        title: "管理者の確認待ちです",
        message: "同じブラウザーでの認証一致または指定サーバー条件が確認されたため、ロール付与を保留しています。サーバー管理者の承認をお待ちください。",
        tone: "warning",
        disabled: true,
        button: "確認待ち",
      });
      showReturnActions();
      return;
    }
    if (!response.ok || !payload.ok) {
      if (response.status !== 503 && response.status !== 429 && typeof clearPendingOAuthStorage === "function") {
        clearPendingOAuthStorage();
      }
      throw new Error(verificationApiErrorMessage(response.status, payload));
    }

    if (typeof clearPendingOAuthStorage === "function") {
      clearPendingOAuthStorage();
    }
    if (typeof clearPendingVerificationOperation === "function") {
      clearPendingVerificationOperation();
    }
    if (isAlreadyVerifiedCompletion(payload)) {
      window.history.replaceState({}, "", currentRedirectUri());
      showAlreadyVerified(payload);
      return;
    }

    const duplicate = Boolean(payload.duplicate_detected);
    const restrictedGuild = Boolean(payload.restricted_guild_detected);
    const policyMatched = duplicate || restrictedGuild;
    rememberDiscordReturn(payload);
    window.history.replaceState({}, "", currentRedirectUri());
    setState({
      status: policyMatched ? "要確認" : "認証完了",
      title: policyMatched ? "認証を記録しました" : "認証完了しました。",
      message: "",
      tone: policyMatched ? "warning" : "success",
      disabled: true,
      button: "完了",
    });
    showReturnActions();
  } catch (error) {
    const outcomeUnknown = error?.verificationOutcomeUnknown === true;
    setState({
      status: outcomeUnknown ? "結果未確認" : "認証失敗",
      title: outcomeUnknown ? "認証結果を確認できませんでした" : "認証できませんでした",
      message: connectionErrorMessage(error),
      tone: outcomeUnknown ? "warning" : "error",
      disabled: false,
      button: outcomeUnknown ? "もう一度認証する" : "認証する",
    });
  }
}

function isPendingVerificationOperation(payload = {}) {
  const operationId = String(payload?.operation_id ?? "").trim();
  return payload?.status === "pending" && /^[A-Za-z0-9._~-]{1,128}$/.test(operationId);
}

function verificationOutcomeUnknownError(operationId = "") {
  const reference = operationId ? `（Operation ID: ${operationId}）` : "";
  const error = new Error(`認証処理の結果を確認できませんでした。処理が続いている可能性があります。しばらく待ってDiscordの状態を確認し、解決しない場合は管理者にお問い合わせください。${reference}`);
  error.verificationOutcomeUnknown = true;
  return error;
}

function publicVerificationBotResult(result = {}) {
  const allowed = new Set([
    "connected",
    "status",
    "action_taken",
    "already_verified",
    "operation_id",
    "poll_url",
    "retry_after",
    "error_code",
    "duplicate_detected",
    "device_suspected",
    "restricted_guild_detected",
    "registry_blocked",
    "registry_check_failed",
    "review_required",
  ]);
  return Object.fromEntries(
    Object.entries(result).filter(([key]) => allowed.has(key)),
  );
}

async function waitForVerificationOperation(initialPayload) {
  const operationId = String(initialPayload.operation_id).trim();
  const pollUrl = trustedVerificationOperationUrl(initialPayload.poll_url, operationId);
  const pollToken = String(initialPayload?.poll_token || token || "").trim();
  const deadline = Date.now() + VERIFY_OPERATION_TIMEOUT_MS;
  let attempt = 0;

  setState({
    status: "認証処理中",
    title: "Discordへの反映を待っています",
    message: "",
    disabled: true,
    button: "反映待ち",
  });

  while (Date.now() < deadline) {
    await waitForVerificationPollWindow(
      Math.min(
        VERIFY_OPERATION_POLL_MAX_MS,
        VERIFY_OPERATION_POLL_INITIAL_MS + attempt * 150,
      ),
      deadline,
    );
    if (Date.now() >= deadline) {
      break;
    }
    let response;
    try {
      response = await fetchVerificationOperation(pollUrl, deadline, pollToken);
    } catch {
      attempt += 1;
      continue;
    }
    if (Date.now() >= deadline) {
      break;
    }
    if (response.status === 429 || response.status >= 500) {
      attempt += 1;
      continue;
    }
    const operation = await response.json().catch(() => ({}));
    if (!response.ok || operation?.ok !== true) {
      throw new Error(verificationOperationErrorMessage(response.status, operation, operationId));
    }
    const returnedOperationId = String(operation?.operation_id ?? "").trim();
    const operationKind = String(operation?.kind ?? "").trim();
    if (returnedOperationId !== operationId || operationKind !== "verification_completion") {
      throw new Error(`認証処理の応答識別子が一致しません。（Operation ID: ${operationId}）`);
    }

    const status = String(operation?.status ?? "").trim().toLowerCase();
    if (status === "pending" || status === "running") {
      attempt += 1;
      continue;
    }
    if (status === "failed") {
      const failure = operation?.error && typeof operation.error === "object" ? operation.error : {};
      throw new Error(
        verificationOperationErrorMessage(503, {
          error: failure.error || failure.reason || failure.type || "verification_action_failed",
          error_code: failure.error_code,
        }, operationId),
      );
    }
    if (status !== "completed" || !operation?.result || typeof operation.result !== "object") {
      throw new Error(`認証処理の応答形式が不正です。（Operation ID: ${operationId}）`);
    }

    const botResult = operation.result;
    const botStatus = String(botResult.status ?? "").trim().toLowerCase();
    const actionTaken = String(botResult.action_taken ?? "").trim().toLowerCase();
    const isPendingReview = botStatus === "pending_review" || actionTaken === "review";
    if (isPendingReview) {
      const record = initialPayload?.record && typeof initialPayload.record === "object"
        ? initialPayload.record
        : {};
      return {
        ...initialPayload,
        ok: false,
        status: "pending_review",
        review_required: true,
        duplicate_detected: Boolean(record.duplicate_detected),
        device_suspected: Boolean(record.device_suspected),
        restricted_guild_detected: Boolean(record.restricted_guild_detected),
        verification_completed: false,
        verified: false,
        bot: publicVerificationBotResult(botResult),
      };
    }
    const terminalSuccess =
      ["role_added", "notify"].includes(actionTaken) || botStatus === "already_verified";
    if (!terminalSuccess) {
      throw new Error(
        verificationOperationErrorMessage(503, {
          error: botStatus || "verification_action_incomplete",
          error_code: botResult.error_code,
        }, operationId),
      );
    }

    const record = initialPayload?.record && typeof initialPayload.record === "object"
      ? initialPayload.record
      : {};
    return {
      ...initialPayload,
      ok: true,
      status: "completed",
      duplicate_detected: Boolean(record.duplicate_detected),
      device_suspected: Boolean(record.device_suspected),
      restricted_guild_detected: Boolean(record.restricted_guild_detected),
      verification_completed: true,
      verified: ["role_added", "notify"].includes(actionTaken) || botStatus === "already_verified",
      bot: publicVerificationBotResult(botResult),
    };
  }

  throw verificationOutcomeUnknownError(operationId);
}

async function fetchVerificationOperation(pollUrl, deadline, pollToken = token) {
  const remaining = Math.max(1, deadline - Date.now());
  const resolvedToken = String(pollToken || "").trim();
  return fetchVerificationResponse(pollUrl, {
    cache: "no-store",
    credentials: "omit",
    headers: resolvedToken ? { Authorization: `Bearer ${resolvedToken}` } : {},
  }, Math.min(VERIFY_OPERATION_FETCH_TIMEOUT_MS, remaining));
}

async function fetchVerificationResponse(url, init = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(
    () => controller.abort(),
    timeoutMs,
  );
  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    if (!response.body) return response;
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 2 * 1024 * 1024) throw new Error("認証APIの応答が大きすぎます。");
        chunks.push(value);
      }
      return new Response(new Blob(chunks), {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("認証APIの応答がタイムアウトしました。処理状況を確認してから再度お試しください。");
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
    controller.abort();
  }
}

function verificationApiErrorMessage(status, payload) {
  const baseMessage = verificationErrorMessage(status, payload);
  const rawCode = String(payload?.error_code ?? "").trim();
  const errorCode = /^[A-Za-z0-9._:-]{1,96}$/.test(rawCode) ? rawCode : "";
  if (!errorCode || baseMessage.includes(`エラーコード: ${errorCode}`)) return baseMessage;
  return `${baseMessage}（エラーコード: ${errorCode}）`;
}

function verificationOperationErrorMessage(status, payload, operationId) {
  const baseMessage = verificationErrorMessage(status, payload);
  const rawReason = String(payload?.error ?? payload?.reason ?? "").trim();
  const reason = /^[A-Za-z0-9._:-]{1,96}$/.test(rawReason) ? rawReason : "";
  const rawCode = String(payload?.error_code ?? "").trim();
  const errorCode = /^[A-Za-z0-9._:-]{1,96}$/.test(rawCode) ? rawCode : "";
  const reasonLabel = reason ? `（理由: ${reason}）` : "";
  const codeLabel = errorCode ? `（エラーコード: ${errorCode}）` : "";
  return `${baseMessage}${reasonLabel}${codeLabel}（Operation ID: ${operationId}）`;
}

function trustedVerificationOperationUrl(rawPollUrl, operationId) {
  const fallbackPath = `/verify/operations/${encodeURIComponent(operationId)}`;
  let resolved;
  try {
    resolved = new URL(String(rawPollUrl ?? fallbackPath).trim() || fallbackPath, `${apiBase}/`);
  } catch {
    throw new Error("認証処理の確認先が不正です。");
  }
  const trustedBase = new URL(apiBase);
  const expectedPath = `/verify/operations/${encodeURIComponent(operationId)}`;
  if (resolved.origin !== trustedBase.origin || resolved.pathname !== expectedPath) {
    throw new Error("認証処理の確認先が不正です。");
  }
  resolved.search = "";
  resolved.hash = "";
  return resolved.toString();
}

async function waitForVerificationPollWindow(delayMs, deadline) {
  if (document.visibilityState === "hidden") {
    await new Promise((resolve) => {
      const remaining = Math.max(0, deadline - Date.now());
      const timeoutId = window.setTimeout(finish, remaining);
      function finish() {
        window.clearTimeout(timeoutId);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        resolve();
      }
      function onVisibilityChange() {
        if (document.visibilityState !== "hidden") {
          finish();
        }
      }
      document.addEventListener("visibilitychange", onVisibilityChange);
    });
  }
  const remaining = Math.max(0, deadline - Date.now());
  await new Promise((resolve) => window.setTimeout(resolve, Math.min(delayMs, remaining)));
}

async function loadSessionContext() {
  const response = await fetchVerificationResponse(`${apiBase}/verify/session`, {
    cache: "no-store",
    credentials: "omit",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.ok) {
    throw new Error(verificationApiErrorMessage(response.status, payload));
  }
  rememberDiscordReturn(payload);
  rememberVerificationPolicy(payload);
  renderServer(payload.guild);
  if (payload.already_verified) {
    clearPendingVerificationOperation();
    showAlreadyVerified(payload);
    return false;
  }
  const op = payload.operation && typeof payload.operation === "object" ? payload.operation : null;
  if (op && ["pending", "running"].includes(String(op.status || "").toLowerCase()) && op.operation_id) {
    void resumePendingVerificationOperation({
      operation_id: op.operation_id,
      poll_url: `/verify/operations/${encodeURIComponent(String(op.operation_id))}`,
      poll_token: token,
      guild_id: payload.guild?.id || guildId,
      record: {},
      status: "pending",
    });
    return false;
  }
  if (payload.session?.status === "completed") {
    setState({
      status: "使用済み",
      title: "この認証リンクは使用済みです",
      message: "Discordの認証パネルからもう一度開いてお試しください。",
      tone: "warning",
      disabled: true,
      button: "使用済み",
    });
    showReturnActions();
    return false;
  }
  return true;
}

function trustedServerIconUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return "";
    if (!["cdn.discordapp.com", "media.discordapp.net"].includes(parsed.hostname.toLowerCase())) {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

function trustedDiscordAuthorizeUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return "";
    if (parsed.hostname.toLowerCase() !== "discord.com") return "";
    if (parsed.pathname !== "/oauth2/authorize") return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function clearPendingOAuthStorage() {
  try {
    window.sessionStorage.removeItem(PENDING_OAUTH_STORAGE_KEY);
  } catch {
    // Storage is optional.
  }
}

function savePendingVerificationOperation(payload) {
  if (!isPendingVerificationOperation(payload)) return;
  try {
    window.sessionStorage.setItem(PENDING_OPERATION_STORAGE_KEY, JSON.stringify({
      operation_id: String(payload.operation_id).trim(),
      poll_url: payload.poll_url || "",
      poll_token: String(payload.poll_token || token || "").trim(),
      guild_id: String(payload.record?.guild_id || guildId || "").trim(),
      record: payload.record && typeof payload.record === "object" ? payload.record : {},
      status: "pending",
      createdAt: Date.now(),
    }));
  } catch {
    // Storage is optional.
  }
}

function readPendingVerificationOperation() {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(PENDING_OPERATION_STORAGE_KEY) || "null");
    if (
      !stored
      || !isPendingVerificationOperation(stored)
      || Date.now() - Number(stored.createdAt || 0) > 10 * 60 * 1000
    ) {
      return null;
    }
    if (guildId && stored.guild_id && stored.guild_id !== guildId) {
      return null;
    }
    return stored;
  } catch {
    return null;
  }
}

function clearPendingVerificationOperation() {
  try {
    window.sessionStorage.removeItem(PENDING_OPERATION_STORAGE_KEY);
  } catch {
    // Storage is optional.
  }
}

async function resumePendingVerificationOperation(pendingPayload) {
  try {
    const resolved = await waitForVerificationOperation(pendingPayload);
    clearPendingVerificationOperation();
    const duplicate = Boolean(resolved.duplicate_detected);
    const restrictedGuild = Boolean(resolved.restricted_guild_detected);
    const policyMatched = duplicate || restrictedGuild;
    rememberDiscordReturn(resolved);
    setState({
      status: policyMatched ? "要確認" : "認証完了",
      title: policyMatched ? "認証を記録しました" : "認証完了しました。",
      message: "",
      tone: policyMatched ? "warning" : "success",
      disabled: true,
      button: "完了",
    });
    showReturnActions();
  } catch (error) {
    const outcomeUnknown = error?.verificationOutcomeUnknown === true;
    if (!outcomeUnknown) {
      clearPendingVerificationOperation();
    }
    setState({
      status: outcomeUnknown ? "結果未確認" : "認証失敗",
      title: outcomeUnknown ? "認証結果を確認できませんでした" : "認証できませんでした",
      message: connectionErrorMessage(error),
      tone: outcomeUnknown ? "warning" : "error",
      disabled: false,
      button: outcomeUnknown ? "もう一度認証する" : "認証する",
    });
  }
}

async function loadGuildContext() {
  const response = await fetchVerificationResponse(`${apiBase}/verify/guild?guild_id=${encodeURIComponent(guildId)}`, {
    cache: "no-store",
    credentials: "omit",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.ok) {
    throw new Error(verificationApiErrorMessage(response.status, payload));
  }
  rememberDiscordReturn(payload);
  rememberVerificationPolicy(payload);
  renderServer(payload.guild);
  return true;
}

function renderServer(guild) {
  const name = typeof guild?.name === "string" && guild.name.trim() ? guild.name.trim() : "サーバー名を取得できませんでした";
  const iconUrl = trustedServerIconUrl(guild?.icon_url);
  if (elements.serverName) {
    elements.serverName.textContent = name;
  }
  if (elements.serverIconImage) {
    if (iconUrl) {
      elements.serverIconImage.src = iconUrl;
      elements.serverIconImage.hidden = false;
      if (elements.serverCard) {
        elements.serverCard.dataset.hasIcon = "true";
      }
    } else {
      elements.serverIconImage.removeAttribute("src");
      elements.serverIconImage.hidden = true;
      delete elements.serverCard?.dataset.hasIcon;
    }
  }
}

function rememberDiscordReturn(payload = {}) {
  const nextTarget = normalizeDiscordReturn(payload?.discord_return, payload?.guild);
  if (nextTarget) {
    discordReturnTarget = nextTarget;
  }
  return discordReturnTarget;
}

function normalizeDiscordReturn(rawTarget, guild) {
  const fallbackGuildId = cleanSnowflake(guild?.id) || cleanSnowflake(guildId);
  const targetGuildId = cleanSnowflake(rawTarget?.guild_id) || fallbackGuildId;
  if (!targetGuildId) {
    return null;
  }
  const targetChannelId = cleanSnowflake(rawTarget?.channel_id);
  return buildDiscordReturnTarget(targetGuildId, targetChannelId);
}

function buildDiscordReturnTarget(targetGuildId, targetChannelId = "") {
  const resolvedGuildId = cleanSnowflake(targetGuildId);
  if (!resolvedGuildId) {
    return null;
  }
  const resolvedChannelId = cleanSnowflake(targetChannelId);
  const channelPath = resolvedChannelId ? `${resolvedGuildId}/${resolvedChannelId}` : resolvedGuildId;
  return {
    guildId: resolvedGuildId,
    channelId: resolvedChannelId,
    appUrl: `discord://-/channels/${channelPath}`,
    webUrl: `https://discord.com/channels/${channelPath}`,
  };
}

function cleanSnowflake(value) {
  const raw = String(value ?? "").trim();
  return DISCORD_SNOWFLAKE_PATTERN.test(raw) ? raw : "";
}

function showReturnActions() {
  const target = discordReturnTarget;
  if (!target || !elements.returnActions || !elements.returnAppLink || !elements.returnWebLink) {
    return;
  }
  elements.returnAppLink.href = target.appUrl;
  elements.returnWebLink.href = target.webUrl;
  elements.returnActions.hidden = false;
}

function hideReturnActions() {
  if (elements.returnActions) {
    elements.returnActions.hidden = true;
  }
}

function showAlreadyVerified(payload = {}) {
  rememberDiscordReturn(payload);
  setState({
    status: "認証済み",
    title: "既に認証済みです。",
    message: "",
    tone: "success",
    disabled: true,
    button: "完了",
  });
  showReturnActions();
}

function rememberVerificationPolicy(payload = {}) {
  if (typeof payload?.restricted_guild_check_enabled === "boolean") {
    restrictedGuildCheckEnabled = payload.restricted_guild_check_enabled;
  }
}

function isAlreadyVerifiedCompletion(payload = {}) {
  if (payload?.was_already_verified === true) {
    return true;
  }
  if (payload?.verification_completed === true) {
    return false;
  }
  const hasCompletionRecord = payload?.record && typeof payload.record === "object";
  return payload?.already_verified === true && !hasCompletionRecord;
}

function currentRedirectUri() {
  return `${window.location.origin}${window.location.pathname}`;
}

function parseOAuthState(value) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return { guildId: "", token: "", state: "", browserBinding: "", valid: false };
  }
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(PENDING_OAUTH_STORAGE_KEY) || "null");
    if (
      !stored
      || stored.state !== raw
      || typeof stored.browserBinding !== "string"
      || Date.now() - Number(stored.createdAt || 0) > 10 * 60 * 1000
    ) {
      return { guildId: "", token: "", state: raw, browserBinding: "", valid: false };
    }
    return {
      guildId: String(stored.guildId || ""),
      token: String(stored.token || ""),
      state: raw,
      browserBinding: stored.browserBinding,
      valid: true,
    };
  } catch {
    return { guildId: "", token: "", state: raw, browserBinding: "", valid: false };
  }
}

function createBrowserBinding() {
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function resolveApiBase() {
  const defaultApiBase = cleanApiBase(DEFAULT_API_BASE_URL);
  if (window.location.origin === PRODUCTION_ORIGIN) {
    try {
      window.localStorage.setItem(API_BASE_STORAGE_KEY, defaultApiBase);
    } catch {
      // Storage is optional for this public page.
    }
    return defaultApiBase;
  }

  const fromQuery = allowedDevelopmentApiBase(params.get("apiBase"), defaultApiBase);
  if (fromQuery) {
    try {
      window.localStorage.setItem(API_BASE_STORAGE_KEY, fromQuery);
    } catch {
      // Storage is optional for this public page.
    }
    return fromQuery;
  }

  try {
    const stored = allowedDevelopmentApiBase(
      window.localStorage.getItem(API_BASE_STORAGE_KEY),
      defaultApiBase,
    );
    if (stored) {
      return stored;
    }
  } catch {
    // Fall back to the compiled default.
  }

  return defaultApiBase;
}

function allowedDevelopmentApiBase(value, defaultApiBase) {
  const cleaned = cleanApiBase(value);
  if (!cleaned) {
    return "";
  }
  const candidate = new URL(cleaned);
  const trustedDefault = new URL(defaultApiBase);
  if (candidate.origin === trustedDefault.origin) {
    return cleaned;
  }
  const hostname = candidate.hostname.toLowerCase();
  const loopback =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]";
  return loopback ? cleaned : "";
}

function cleanApiBase(value) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return "";
  }
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) {
      return "";
    }
    url.pathname = url.pathname.replace(/\/+$/, "");
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function isBrowserInstanceId(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  return /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(raw)
    && !/^0+$/.test(raw.replaceAll("-", ""));
}

function randomBrowserInstanceId() {
  try {
    if (typeof window.crypto?.randomUUID === "function") {
      return window.crypto.randomUUID().toLowerCase();
    }
    if (typeof window.crypto?.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      window.crypto.getRandomValues(bytes);
      return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // A missing secure random source makes the strong identity unavailable.
  }
  return "";
}

function browserInstanceId() {
  try {
    const stored = String(window.localStorage.getItem(BROWSER_INSTANCE_STORAGE_KEY) ?? "")
      .trim()
      .toLowerCase();
    if (isBrowserInstanceId(stored)) {
      return stored;
    }
    const created = randomBrowserInstanceId();
    if (!created) {
      return "";
    }
    window.localStorage.setItem(BROWSER_INSTANCE_STORAGE_KEY, created);
    return created;
  } catch {
    // Private browsing or disabled storage: do not invent a shared fallback.
    return "";
  }
}

function shortSignalHash(value) {
  const text = String(value ?? "");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function canvasSignalHash() {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 60;
    const context = canvas.getContext("2d");
    if (!context) {
      return "";
    }
    context.textBaseline = "alphabetic";
    context.fillStyle = "#f60";
    context.fillRect(8, 8, 120, 28);
    context.fillStyle = "#069";
    context.font = "16px Arial";
    context.fillText("Discat device probe", 12, 42);
    context.globalCompositeOperation = "multiply";
    context.fillStyle = "#ff0";
    context.beginPath();
    context.arc(170, 28, 18, 0, Math.PI * 2);
    context.fill();
    return shortSignalHash(canvas.toDataURL());
  } catch {
    return "";
  }
}

function webglSignals() {
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!context) {
      return {};
    }
    const debugInfo = context.getExtension("WEBGL_debug_renderer_info");
    const vendor = debugInfo
      ? context.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL)
      : context.getParameter(context.VENDOR);
    const renderer = debugInfo
      ? context.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
      : context.getParameter(context.RENDERER);
    return {
      webgl_vendor: String(vendor ?? "").slice(0, 240),
      webgl_renderer: String(renderer ?? "").slice(0, 240),
    };
  } catch {
    return {};
  }
}

async function userAgentDataSignals() {
  const data = navigator.userAgentData;
  if (!data || typeof data.getHighEntropyValues !== "function") {
    return {};
  }
  try {
    const values = await Promise.race([
      data.getHighEntropyValues(["architecture", "model", "platform", "platformVersion", "mobile"]),
      new Promise((resolve) => window.setTimeout(() => resolve({}), 250)),
    ]);
    return {
      ua_platform: String(values?.platform ?? data.platform ?? "").slice(0, 120),
      ua_platform_version: String(values?.platformVersion ?? "").slice(0, 120),
      ua_architecture: String(values?.architecture ?? "").slice(0, 80),
      ua_model: String(values?.model ?? "").slice(0, 120),
      ua_mobile: typeof values?.mobile === "boolean" ? values.mobile : Boolean(data.mobile),
    };
  } catch {
    return {};
  }
}

async function devicePayload() {
  const screenInfo = window.screen
    ? `${window.screen.width}x${window.screen.height}x${window.screen.colorDepth}x${window.screen.pixelDepth}`
    : "";
  const availableScreenInfo = window.screen
    ? `${window.screen.availWidth}x${window.screen.availHeight}`
    : "";
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  const webgl = webglSignals();
  const uaData = await userAgentDataSignals();
  return {
    browser_instance_id: browserInstanceId(),
    timezone,
    timezone_offset: String(new Date().getTimezoneOffset()),
    platform: navigator.platform || "",
    screen: screenInfo,
    screen_available: availableScreenInfo,
    pixel_ratio: window.devicePixelRatio || "",
    languages: Array.isArray(navigator.languages) ? navigator.languages.join(",") : navigator.language || "",
    hardware_concurrency: navigator.hardwareConcurrency || "",
    device_memory: navigator.deviceMemory || "",
    touch_points: typeof navigator.maxTouchPoints === "number" ? String(navigator.maxTouchPoints) : "",
    canvas_hash: canvasSignalHash(),
    ...webgl,
    ...uaData,
  };
}

function verificationErrorMessage(status, payload) {
  const error = typeof payload?.error === "string" ? payload.error : "";
  const outcome = typeof payload?.status === "string" ? payload.status : "";
  const botStatus = typeof payload?.bot?.status === "string" ? payload.bot.status : "";
  if (botStatus === "policy_changed" || error === "policy_changed") {
    return "認証中にサーバーの設定が変更されました。Discordで新しい認証リンクを開き、もう一度お試しください。";
  }
  if (outcome === "pending_review" || botStatus === "pending_review" || error === "pending_review") {
    return "共有ブラウザーの一致等が確認されたため、ロール付与を保留しています。サーバー管理者の承認をお待ちください。";
  }
  if (outcome === "policy_rejected" || ["blocked", "registry_banned", "registry_quarantined"].includes(error)) {
    return "サーバーの認証設定により認証を完了できませんでした。詳細はサーバーの管理者にお問い合わせください。";
  }
  if (outcome === "needs_review" || error === "member_not_found") {
    return "サーバーのメンバーを確認できませんでした。Discordでサーバーへの参加状態を確認し、解決しない場合は管理者にお問い合わせください。";
  }
  if (outcome === "verification_action_failed" || ["verification_action_failed", "verification_action_incomplete"].includes(error)) {
    return "認証の反映を確認できませんでした。Discordで状態を確認し、解決しない場合はサーバーの管理者にお問い合わせください。";
  }
  const messages = {
    invalid_token: "認証リンクが無効です。Discordからもう一度認証リンクを開いてください。",
    expired_token: "認証リンクの有効期限が切れています。Discordからもう一度認証リンクを開いてください。",
    already_completed: "この認証リンクは使用済みです。Discordからもう一度認証リンクを開いてください。",
    already_verified: "既に認証済みです。",
    invalid_oauth_transaction: "認証状態の有効期限が切れたか、認証情報を確認できません。ページから認証をやり直してください。",
    invalid_issuer: "Discordの認証元を確認できませんでした。ページから認証をやり直してください。",
    missing_token: "認証トークンが送信されていません。",
    missing_guild_id: "認証先サーバーが指定されていません。",
    missing_code: "Discord認証コードが送信されていません。",
    invalid_redirect_uri: "Discord OAuth2のリダイレクトURIが許可されていません。",
    oauth_required: "Discord OAuth2での認証が必要です。",
    oauth_not_configured: "Guard API側のDiscord OAuth2設定が不足しています。",
    verification_not_configured: "このサーバーでは認証設定がまだ完了していません。",
    discord_user_mismatch: "Discordで認証したアカウントが、認証ボタンを押したアカウントと一致しません。",
    discord_token_exchange_failed: "Discord OAuth2の認証コード確認に失敗しました。",
    discord_user_fetch_failed: "Discordアカウント情報を取得できませんでした。",
    discord_guilds_fetch_failed: "Discordの参加サーバー情報を取得できませんでした。",
    settings_changed: "認証中にサーバーの認証設定が更新されました。Discordで新しい認証リンクを開いてやり直してください。",
    restricted_guild_check_unavailable: "制限サーバーの確認が一時的にできませんでした。少し待ってからもう一度お試しください。",
    member_lookup_unavailable: "Discordサーバーのメンバー状態を一時的に確認できませんでした。少し待ってからもう一度お試しください。",
    operation_store_unavailable: "認証処理の準備が一時的にできませんでした。少し待ってからもう一度お試しください。",
    rate_limited: "アクセスが集中しています。少し時間を置いてからもう一度お試しください。",
    operation_not_found: "認証処理の照会情報が見つかりませんでした。Discordでロール付与を確認し、未反映ならもう一度お試しください。",
  };
  const detail = typeof payload?.message === "string" ? payload.message.trim() : "";
  if (
    error === "discord_guilds_fetch_failed" &&
    detail &&
    /(401|403|unauthorized|forbidden|scope)/i.test(detail)
  ) {
    return "Discordの参加サーバー確認に必要な権限がありません。ページを再読み込みして、もう一度認証してください。";
  }
  if (
    detail &&
    ["discord_token_exchange_failed", "discord_user_fetch_failed", "discord_guilds_fetch_failed"].includes(error)
  ) {
    return `${messages[error] ?? "Discord OAuth2の処理に失敗しました。"} ${detail}`;
  }
  if (messages[error]) {
    return messages[error];
  }
  if (detail) {
    return detail;
  }
  if (status === 0) {
    return "認証サービスに接続できませんでした。しばらく待ってから再度お試しください。解決しない場合はサーバーの管理者にお問い合わせください。";
  }
  return `Guard APIへのリクエストに失敗しました。HTTP ${status}`;
}

function connectionErrorMessage(error) {
  const message = error instanceof Error ? error.message : "";
  if (!message || message === "Failed to fetch" || message === "Load failed" || message.includes("NetworkError")) {
    return "認証サービスに接続できませんでした。しばらく待ってから再度お試しください。解決しない場合はサーバーの管理者にお問い合わせください。";
  }
  return message;
}

function setState({ status, title, message, tone = "", disabled = false, button = "認証する" }) {
  hideReturnActions();
  resetVerifyHoldButton();
  if (tone === "error" && elements.serverName?.textContent === "読み込み中") {
    elements.serverName.textContent = "確認できません";
  }
  if (elements.statusLabel) {
    elements.statusLabel.textContent = status;
  }
  if (elements.title) {
    elements.title.textContent = title;
  }
  if (elements.message) {
    elements.message.textContent = message;
  }
  if (elements.panel) {
    if (tone) {
      elements.panel.dataset.tone = tone;
    } else {
      delete elements.panel.dataset.tone;
    }
  }
  setVerifyControlsDisabled(disabled);
  if (elements.buttonLabel) {
    elements.buttonLabel.textContent = !disabled && button === "認証する" ? DEFAULT_VERIFY_BUTTON_LABEL : button;
  }
}
