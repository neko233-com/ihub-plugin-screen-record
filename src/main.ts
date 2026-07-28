const PLUGIN_ID = "ihub-plugin-screen-record";
const FRAME_REQUEST_CHANNEL = "ihub-plugin-bridge/v1";
const FRAME_RESPONSE_CHANNEL = "ihub-host-bridge/v1";
const FRAME_CALL_TIMEOUT_MS = 30_000;

type StateTone = "ready" | "recording" | "error" | "success";
type RecordingStopReason = "manual" | "duration-limit" | "size-limit" | "source-ended" | "error";

/**
 * MediaRecorder keeps every emitted chunk in the plugin WebView until the
 * user chooses to download it. Bound that local buffer so a forgotten capture
 * cannot consume the renderer indefinitely. Longer, transcoded, or
 * background recordings belong in a separately reviewed native plugin.
 */
const MAX_RECORDING_DURATION_MS = 30 * 60 * 1_000;
const MAX_RECORDING_BYTES = 512 * 1024 * 1024;

interface RecordingSession {
  displayStream: MediaStream;
  microphoneStream: MediaStream | null;
  recordingStream: MediaStream;
  audioContext: AudioContext | null;
  recorder: MediaRecorder;
  chunks: BlobPart[];
  bytes: number;
  stopReason: RecordingStopReason | null;
}

interface RecordingStreamBundle {
  stream: MediaStream;
  audioContext: AudioContext | null;
}

interface CaptureFocusLease {
  leaseId: string;
  expiresInMs: number;
}

function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing Screen Recorder element: #${id}`);
  }
  return element as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function callHost<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (window.parent === window) {
    return Promise.reject(new Error("屏幕录制的前台焦点租约需要 iHub 桌面宿主。"));
  }

  return new Promise<T>((resolve, reject) => {
    const id = "screen-recorder-" + Date.now().toString(36) + "-" + (hostCallSequence++).toString(36);
    let timeout: number | null = null;
    const cleanup = () => {
      if (timeout !== null) {
        window.clearTimeout(timeout);
      }
      window.removeEventListener("message", onMessage);
    };
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.source !== window.parent || !isRecord(event.data)) {
        return;
      }
      const response = event.data;
      if (
        response.channel !== FRAME_RESPONSE_CHANNEL
        || response.type !== "response"
        || response.id !== id
      ) {
        return;
      }
      cleanup();
      if (response.ok === true) {
        resolve(response.result as T);
      } else {
        reject(new Error(typeof response.error === "string" ? response.error : "iHub host call failed."));
      }
    };

    timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("iHub host call timed out."));
    }, FRAME_CALL_TIMEOUT_MS);
    window.addEventListener("message", onMessage);
    window.parent.postMessage(
      {
        channel: FRAME_REQUEST_CHANNEL,
        type: "call",
        id,
        request: { pluginId: PLUGIN_ID, method, params },
      },
      "*",
    );
  });
}

async function acquireCaptureFocusLease(): Promise<CaptureFocusLease | null> {
  // Browser-only previews can exercise the standard browser flow, but never
  // pretend to have a native iHub focus lease.
  if (window.parent === window) {
    return null;
  }
  const lease = await callHost<unknown>("screenCapture.acquireFocusLease");
  if (
    !isRecord(lease)
    || typeof lease.leaseId !== "string"
    || lease.leaseId.length === 0
    || typeof lease.expiresInMs !== "number"
    || !Number.isFinite(lease.expiresInMs)
    || lease.expiresInMs <= 0
  ) {
    throw new Error("iHub did not return a valid screen-capture focus lease.");
  }
  return { leaseId: lease.leaseId, expiresInMs: lease.expiresInMs };
}

async function releaseCaptureFocusLease(lease: CaptureFocusLease): Promise<void> {
  await callHost<unknown>("screenCapture.releaseFocusLease", { leaseId: lease.leaseId }).catch(() => undefined);
}

const startButton = requiredElement<HTMLButtonElement>("start");
const stopButton = requiredElement<HTMLButtonElement>("stop");
const downloadButton = requiredElement<HTMLButtonElement>("download");
const discardButton = requiredElement<HTMLButtonElement>("discard");
const frameRate = requiredElement<HTMLSelectElement>("frame-rate");
const includeSystemAudio = requiredElement<HTMLInputElement>("include-system-audio");
const includeMicrophone = requiredElement<HTMLInputElement>("include-microphone");
const preview = requiredElement<HTMLVideoElement>("preview");
const emptyPreview = requiredElement<HTMLElement>("empty-preview");
const liveBadge = requiredElement<HTMLElement>("live-badge");
const state = requiredElement<HTMLElement>("recording-state");
const elapsed = requiredElement<HTMLElement>("elapsed");
const recordingSize = requiredElement<HTMLElement>("recording-size");
const recordingFormat = requiredElement<HTMLElement>("recording-format");

let session: RecordingSession | null = null;
let isRequestingPermission = false;
let isStopping = false;
let timer: number | null = null;
let durationLimitTimer: number | null = null;
let startedAt = 0;
let recordingUrl: string | null = null;
let recordingBlob: Blob | null = null;
let hostCallSequence = 0;

function setState(message: string, tone: StateTone = "ready"): void {
  state.textContent = message;
  state.dataset.state = tone;
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, "0");
  const seconds = (totalSeconds % 60).toString().padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) {
    return `${bytes} B`;
  }
  if (bytes < 1_024 * 1_024) {
    return `${(bytes / 1_024).toFixed(1)} KB`;
  }
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

function recordingStopMessage(reason: RecordingStopReason | null): string {
  switch (reason) {
    case "duration-limit":
      return "已达到 30 分钟录制上限，已停止并保留本地 WebM 预览。";
    case "size-limit":
      return "已达到 512 MB 录制上限，已停止并保留本地 WebM 预览。";
    case "source-ended":
      return "系统共享已结束，录制已收尾。";
    case "error":
      return "录制器发生错误，已收尾可恢复的本地 WebM 数据。";
    default:
      return "录制已结束。文件仅在当前页面内存中，点击“下载 WebM”保存。";
  }
}

function setLive(active: boolean): void {
  liveBadge.dataset.active = String(active);
}

function updateControls(): void {
  const active = session !== null;
  startButton.disabled = active || isRequestingPermission;
  stopButton.disabled = !active || isStopping;
  frameRate.disabled = active || isRequestingPermission;
  includeSystemAudio.disabled = active || isRequestingPermission;
  includeMicrophone.disabled = active || isRequestingPermission;
  downloadButton.disabled = !recordingBlob;
  discardButton.disabled = !recordingBlob;
}

function stopTimer(): void {
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

function clearDurationLimitTimer(): void {
  if (durationLimitTimer !== null) {
    window.clearTimeout(durationLimitTimer);
    durationLimitTimer = null;
  }
}

function startTimer(): void {
  stopTimer();
  elapsed.textContent = "00:00";
  timer = window.setInterval(() => {
    elapsed.textContent = formatDuration(Date.now() - startedAt);
  }, 250);
}

function stopTracks(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}

function revokeRecordingUrl(): void {
  if (recordingUrl) {
    URL.revokeObjectURL(recordingUrl);
    recordingUrl = null;
  }
}

function clearPreview(): void {
  preview.pause();
  preview.srcObject = null;
  preview.removeAttribute("src");
  preview.load();
  emptyPreview.hidden = false;
}

function resetRecording(): void {
  clearDurationLimitTimer();
  revokeRecordingUrl();
  recordingBlob = null;
  recordingSize.textContent = "尚无文件";
  recordingFormat.textContent = "WebM";
  updateControls();
}

function preferredMimeType(): string {
  if (typeof MediaRecorder === "undefined") {
    throw new Error("此 WebView 不支持 MediaRecorder，无法创建 WebM 录制。");
  }
  const mimeType = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ].find((candidate) => MediaRecorder.isTypeSupported(candidate));
  if (!mimeType) {
    throw new Error("此 WebView 不支持 WebM MediaRecorder，无法安全创建本插件承诺的 WebM 文件。");
  }
  return mimeType;
}

function makeRecorder(stream: MediaStream): MediaRecorder {
  const mimeType = preferredMimeType();
  return new MediaRecorder(stream, { mimeType });
}

async function createRecordingStream(
  displayStream: MediaStream,
  microphoneStream: MediaStream | null,
): Promise<RecordingStreamBundle> {
  const videoTracks = displayStream.getVideoTracks();
  const audioTracks = [...displayStream.getAudioTracks(), ...(microphoneStream?.getAudioTracks() ?? [])];
  if (videoTracks.length === 0) {
    throw new Error("没有收到可录制的视频轨道。");
  }
  if (audioTracks.length === 0) {
    return { stream: new MediaStream(videoTracks), audioContext: null };
  }

  // A MediaRecorder may ignore additional audio tracks. Mix display audio and
  // microphone into one track when AudioContext is available; fall back to the
  // browser's native multi-track behavior if it is not.
  let audioContext: AudioContext | null = null;
  try {
    audioContext = new AudioContext();
    const destination = audioContext.createMediaStreamDestination();
    for (const track of audioTracks) {
      audioContext.createMediaStreamSource(new MediaStream([track])).connect(destination);
    }
    await audioContext.resume();
    return {
      stream: new MediaStream([...videoTracks, ...destination.stream.getAudioTracks()]),
      audioContext,
    };
  } catch {
    void audioContext?.close();
    return { stream: new MediaStream([...videoTracks, ...audioTracks]), audioContext: null };
  }
}

function attachPreview(stream: MediaStream): void {
  emptyPreview.hidden = true;
  preview.removeAttribute("src");
  preview.srcObject = stream;
  preview.muted = true;
  preview.controls = false;
  void preview.play().catch(() => {
    // A muted local preview may still require a user gesture in some WebViews.
  });
}

function disposeSessionStreams(current: RecordingSession): void {
  stopTracks(current.displayStream);
  stopTracks(current.microphoneStream);
  current.recordingStream.getAudioTracks().forEach((track) => track.stop());
  void current.audioContext?.close();
}

function finalizeRecording(current: RecordingSession): void {
  if (session !== current) {
    return;
  }
  stopTimer();
  clearDurationLimitTimer();
  disposeSessionStreams(current);
  session = null;
  isStopping = false;
  setLive(false);

  const type = current.recorder.mimeType || "video/webm";
  const blob = new Blob(current.chunks, { type });
  if (blob.size === 0) {
    clearPreview();
    setState("录制没有生成可下载的数据。请重新开始并确认浏览器允许共享。", "error");
    updateControls();
    return;
  }

  resetRecording();
  recordingBlob = blob;
  recordingUrl = URL.createObjectURL(blob);
  preview.srcObject = null;
  preview.src = recordingUrl;
  preview.muted = false;
  preview.controls = true;
  emptyPreview.hidden = true;
  recordingSize.textContent = formatBytes(blob.size);
  recordingFormat.textContent = "WebM";
  void preview.play().catch(() => undefined);
  setState(recordingStopMessage(current.stopReason), "success");
  updateControls();
}

function stopRecording(
  message = "正在结束录制…",
  reason: RecordingStopReason = "manual",
): void {
  if (!session || isStopping) {
    return;
  }
  isStopping = true;
  session.stopReason ??= reason;
  clearDurationLimitTimer();
  setState(message, "recording");
  updateControls();
  if (session.recorder.state !== "inactive") {
    session.recorder.stop();
  } else {
    finalizeRecording(session);
  }
}

async function startRecording(): Promise<void> {
  if (session || isRequestingPermission) {
    return;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    setState("此 WebView 不支持 getDisplayMedia，无法请求屏幕共享。", "error");
    return;
  }

  isRequestingPermission = true;
  setState("正在等待你在系统共享选择器中选择内容…", "ready");
  updateControls();
  let displayStream: MediaStream | null = null;
  let microphoneStream: MediaStream | null = null;
  let recordingStream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let current: RecordingSession | null = null;

  try {
    const fps = Number(frameRate.value);
    // Keep getDisplayMedia in the same synchronous Start-click turn. Awaiting
    // the host round-trip first could discard Chromium's transient activation.
    // The permissioned host lease is therefore requested in parallel and
    // cleaned up after the display chooser resolves or rejects.
    const focusLease = acquireCaptureFocusLease().catch(() => null);
    try {
      const displayStreamPromise = navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: fps } },
        audio: includeSystemAudio.checked,
      });
      displayStream = await displayStreamPromise;
    } finally {
      const lease = await focusLease;
      if (lease) {
        await releaseCaptureFocusLease(lease);
      }
    }
    if (includeMicrophone.checked) {
      if (!navigator.mediaDevices.getUserMedia) {
        throw new Error("此 WebView 不支持麦克风采集。");
      }
      microphoneStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }

    const bundle = await createRecordingStream(displayStream, microphoneStream);
    recordingStream = bundle.stream;
    audioContext = bundle.audioContext;
    const recorder = makeRecorder(recordingStream);
    current = {
      displayStream,
      microphoneStream,
      recordingStream,
      audioContext,
      recorder,
      chunks: [],
      bytes: 0,
      stopReason: null,
    };
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) {
        current?.chunks.push(event.data);
        if (!current) {
          return;
        }
        current.bytes += event.data.size;
        recordingSize.textContent = `${formatBytes(current.bytes)} / ${formatBytes(MAX_RECORDING_BYTES)}`;
        if (current.bytes >= MAX_RECORDING_BYTES) {
          stopRecording("已达到 512 MB 上限，正在收尾录制…", "size-limit");
        }
      }
    });
    recorder.addEventListener("error", () => {
      setState("录制器发生错误，正在尝试收尾已录制的数据。", "error");
      stopRecording("录制器发生错误，正在收尾…", "error");
    });
    recorder.addEventListener("stop", () => {
      if (current) {
        finalizeRecording(current);
      }
    }, { once: true });
    displayStream.getVideoTracks()[0]?.addEventListener(
      "ended",
      () => stopRecording("共享已结束，正在完成录制…", "source-ended"),
      { once: true },
    );

    resetRecording();
    session = current;
    attachPreview(displayStream);
    startedAt = Date.now();
    recorder.start(1_000);
    startTimer();
    recordingSize.textContent = `0 B / ${formatBytes(MAX_RECORDING_BYTES)}`;
    recordingFormat.textContent = "WebM · 自动停录 30 分钟";
    durationLimitTimer = window.setTimeout(
      () => stopRecording("已达到 30 分钟上限，正在收尾录制…", "duration-limit"),
      MAX_RECORDING_DURATION_MS,
    );
    setLive(true);
    setState("正在录制。最多 30 分钟或 512 MB；达到任一上限会自动收尾。", "recording");
  } catch (error) {
    if (current && session === current) {
      session = null;
      disposeSessionStreams(current);
    } else {
      stopTracks(displayStream);
      stopTracks(microphoneStream);
      recordingStream?.getAudioTracks().forEach((track) => track.stop());
      void audioContext?.close();
    }
    clearPreview();
    const message = error instanceof Error ? error.message : String(error);
    setState(`未开始录制：${message}`, "error");
  } finally {
    isRequestingPermission = false;
    updateControls();
  }
}

function downloadRecording(): void {
  if (!recordingBlob || !recordingUrl) {
    setState("还没有可下载的录制文件。", "error");
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const link = document.createElement("a");
  link.href = recordingUrl;
  link.download = `ihub-screen-recording-${stamp}.webm`;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setState("已请求浏览器下载本地 WebM 文件。", "success");
}

function discardRecording(): void {
  if (session) {
    setState("请先停止当前录制，再丢弃文件。", "error");
    return;
  }
  resetRecording();
  clearPreview();
  elapsed.textContent = "00:00";
  setState("已丢弃本地录制文件。尚未请求任何新的共享权限。");
}

function callHostLifecycle(method: "lifecycle.ready" | "lifecycle.dispose"): void {
  if (window.parent === window) {
    return;
  }
  window.parent.postMessage(
    {
      channel: FRAME_REQUEST_CHANNEL,
      type: "call",
      id: `screen-recorder-${Date.now().toString(36)}-${(hostCallSequence++).toString(36)}`,
      request: { pluginId: PLUGIN_ID, method, params: {} },
    },
    "*",
  );
}

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (event.source !== window.parent || !isRecord(event.data)) {
    return;
  }
  const message = event.data;
  if (
    message.channel === FRAME_RESPONSE_CHANNEL &&
    message.type === "event" &&
    message.name === `ihub://plugin/${PLUGIN_ID}/command`
  ) {
    startButton.focus();
    setState("已从命令面板打开。点击“开始录制”后才会请求系统共享权限。");
  }
});

startButton.addEventListener("click", () => void startRecording());
stopButton.addEventListener("click", () => stopRecording());
downloadButton.addEventListener("click", downloadRecording);
discardButton.addEventListener("click", discardRecording);
window.addEventListener("pagehide", () => {
  stopTimer();
  clearDurationLimitTimer();
  if (session) {
    disposeSessionStreams(session);
    session = null;
  }
  revokeRecordingUrl();
  callHostLifecycle("lifecycle.dispose");
});

updateControls();
callHostLifecycle("lifecycle.ready");
