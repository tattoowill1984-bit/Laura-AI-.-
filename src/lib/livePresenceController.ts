// src/lib/livePresenceController.ts
// Stateful, testable lifecycle controller for chat-bar Live Voice & Vision sessions.
// Enforces explicit-only image capture, reliable audio-only recovery on camera failure,
// stale-permission-request cancellation, and complete track/recognition cleanup.

export type LiveSessionStatus = 'idle' | 'starting' | 'active' | 'error';

export interface LivePresenceSnapshot {
  status: LiveSessionStatus;
  hasAudio: boolean;
  hasVideo: boolean;
  cameraError: string | null;
  error: string | null;
  speechSupported: boolean;
  caption: string;
}

export interface MediaTrackLike {
  kind: string;
  stop: () => void;
  onended: ((this: any, ev: any) => any) | null;
  addEventListener?: (type: string, listener: () => void, options?: any) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface MediaStreamLike {
  getTracks: () => MediaTrackLike[];
  getAudioTracks: () => MediaTrackLike[];
  getVideoTracks: () => MediaTrackLike[];
  addTrack?: (track: MediaTrackLike) => void;
}

export interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export interface LivePresenceDeps {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStreamLike>;
  createRecognition?: () => SpeechRecognitionLike | null;
  language?: string;
  silenceMs?: number;
  restartDelayMs?: number;
  isBusy?: () => boolean;
  captureFrame?: (stream: MediaStreamLike) => any | null;
  onUtterance: (text: string, snapshotAttachment?: any) => void;
  onStateChange: (state: LivePresenceSnapshot) => void;
  onStreamChange?: (stream: MediaStreamLike | null, hasVideo: boolean) => void;
}

const EXPLICIT_SNAPSHOT_PATTERNS: RegExp[] = [
  /\b(take|snap|grab|capture)\s+(a\s+)?(photo|pic|picture|snapshot|shot|frame|image|selfie)\b/i,
  /\b(capture|snap)\s+(this|that|it|me|now)\b/i,
  /\b(look\s+at\s+(this|that|me|what\s+i'?m\s+(holding|showing)))\b/i,
  /\b(what\s+(do|can)\s+you\s+see)\b/i,
  /\b(can\s+you\s+see\s+(this|that|me|it))\b/i,
  /\b(check\s+(this|that)\s+out)\b/i,
  /\b(read\s+(this|that)\s+for\s+me)\b/i,
  /\b(show(ing)?\s+you\s+(this|that))\b/i
];

/**
 * Returns true only when the user explicitly requests LARUA to capture/look at an image.
 * Camera preview access alone never authorizes image capture.
 */
export function isExplicitSnapshotRequest(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  return EXPLICIT_SNAPSHOT_PATTERNS.some((re) => re.test(clean));
}

function stopTracks(tracks: MediaTrackLike[] | undefined | null): void {
  if (!Array.isArray(tracks)) return;
  for (const track of tracks) {
    try {
      track.onended = null;
      track.stop();
    } catch {}
  }
}

function formatCameraFailureMessage(err: any): string {
  const name = String(err?.name || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Camera access denied — voice is still active.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera found — continuing with voice only.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera is busy or unavailable — continuing with voice only.';
  }
  return 'Camera unavailable — continuing with voice only.';
}

function formatMicFailureMessage(err: any): string {
  const name = String(err?.name || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone permission was denied. Allow access in browser site settings to start voice.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone detected on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Microphone is already in use by another app or tab.';
  }
  return err?.message || 'Could not access microphone.';
}

export class LivePresenceController {
  private deps: LivePresenceDeps;
  private status: LiveSessionStatus = 'idle';
  private hasAudio = false;
  private hasVideo = false;
  private cameraError: string | null = null;
  private error: string | null = null;
  private speechSupported = true;
  private caption = '';
  private sessionToken = 0;
  private stream: MediaStreamLike | null = null;
  private recognition: SpeechRecognitionLike | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingText = '';
  private trackCleanups: Array<() => void> = [];

  constructor(deps: LivePresenceDeps) {
    this.deps = deps;
  }

  public getSnapshot(): LivePresenceSnapshot {
    return {
      status: this.status,
      hasAudio: this.hasAudio,
      hasVideo: this.hasVideo,
      cameraError: this.cameraError,
      error: this.error,
      speechSupported: this.speechSupported,
      caption: this.caption
    };
  }

  public getStream(): MediaStreamLike | null {
    return this.stream;
  }

  private emit(): void {
    this.deps.onStateChange(this.getSnapshot());
  }

  private emitStream(): void {
    if (this.deps.onStreamChange) {
      this.deps.onStreamChange(this.stream, this.hasVideo);
    }
  }

  private clearTimers(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private detachTrackListeners(): void {
    for (const cleanup of this.trackCleanups) {
      try {
        cleanup();
      } catch {}
    }
    this.trackCleanups = [];
  }

  private attachTrackListeners(stream: MediaStreamLike, activeToken: number): void {
    this.detachTrackListeners();

    for (const track of stream.getVideoTracks()) {
      const handleVideoEnded = () => {
        if (this.sessionToken !== activeToken || this.status !== 'active') return;
        this.hasVideo = false;
        this.cameraError = 'Camera disconnected — voice is still active.';
        this.emitStream();
        this.emit();
      };
      if (track.addEventListener && track.removeEventListener) {
        track.addEventListener('ended', handleVideoEnded);
        this.trackCleanups.push(() => track.removeEventListener?.('ended', handleVideoEnded));
      } else {
        track.onended = handleVideoEnded;
        this.trackCleanups.push(() => {
          track.onended = null;
        });
      }
    }

    for (const track of stream.getAudioTracks()) {
      const handleAudioEnded = () => {
        if (this.sessionToken !== activeToken || this.status !== 'active') return;
        this.stop();
        this.status = 'error';
        this.error = 'Microphone disconnected or permission revoked.';
        this.emit();
      };
      if (track.addEventListener && track.removeEventListener) {
        track.addEventListener('ended', handleAudioEnded);
        this.trackCleanups.push(() => track.removeEventListener?.('ended', handleAudioEnded));
      } else {
        track.onended = handleAudioEnded;
        this.trackCleanups.push(() => {
          track.onended = null;
        });
      }
    }
  }

  public async start(options?: { audioOnly?: boolean }): Promise<LivePresenceSnapshot> {
    if (this.status === 'starting') {
      return this.getSnapshot();
    }
    if (this.status === 'active') {
      return this.getSnapshot();
    }

    const token = ++this.sessionToken;
    this.error = null;
    this.cameraError = null;
    this.caption = '';
    this.pendingText = '';
    this.status = 'starting';
    this.emit();

    const getUserMedia = this.deps.getUserMedia;
    if (!getUserMedia) {
      this.status = 'error';
      this.error = 'Voice and camera require a browser with media device support.';
      this.emit();
      return this.getSnapshot();
    }

    let acquiredStream: MediaStreamLike | null = null;
    let hasVideo = false;
    let cameraErr: string | null = null;

    if (!options?.audioOnly) {
      try {
        acquiredStream = await getUserMedia({
          audio: true,
          video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }
        });
        hasVideo = acquiredStream.getVideoTracks().length > 0;
      } catch (combinedErr: any) {
        // Recoverable: ANY camera failure (including camera NotAllowedError, NotFoundError,
        // NotReadableError, OverconstrainedError) falls back cleanly to audio-only.
        cameraErr = formatCameraFailureMessage(combinedErr);
        if (this.sessionToken !== token) {
          return this.getSnapshot();
        }
        try {
          acquiredStream = await getUserMedia({ audio: true });
          hasVideo = false;
        } catch (audioErr: any) {
          if (this.sessionToken !== token) {
            return this.getSnapshot();
          }
          this.status = 'error';
          this.hasAudio = false;
          this.hasVideo = false;
          this.cameraError = null;
          this.error = formatMicFailureMessage(audioErr);
          this.emit();
          return this.getSnapshot();
        }
      }
    } else {
      try {
        acquiredStream = await getUserMedia({ audio: true });
        hasVideo = false;
      } catch (audioErr: any) {
        if (this.sessionToken !== token) {
          return this.getSnapshot();
        }
        this.status = 'error';
        this.hasAudio = false;
        this.hasVideo = false;
        this.error = formatMicFailureMessage(audioErr);
        this.emit();
        return this.getSnapshot();
      }
    }

    // Race-condition guard: if stop() or restart() ran while getUserMedia was pending,
    // immediately release every newly acquired track so hardware lights turn off.
    if (this.sessionToken !== token) {
      stopTracks(acquiredStream.getTracks());
      return this.getSnapshot();
    }

    this.stream = acquiredStream;
    this.hasAudio = acquiredStream.getAudioTracks().length > 0;
    this.hasVideo = hasVideo;
    this.cameraError = cameraErr;
    this.error = null;
    this.status = 'active';
    this.attachTrackListeners(acquiredStream, token);
    this.emitStream();
    this.startSpeechLoop(token);
    this.emit();
    return this.getSnapshot();
  }

  public async retryCamera(): Promise<boolean> {
    if (this.status !== 'active' || this.hasVideo || !this.stream || !this.deps.getUserMedia) {
      return false;
    }
    const token = this.sessionToken;
    let videoOnlyStream: MediaStreamLike | null = null;
    try {
      videoOnlyStream = await this.deps.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }
      });
    } catch (err: any) {
      if (this.sessionToken === token && this.status === 'active') {
        this.cameraError = formatCameraFailureMessage(err);
        this.emit();
      }
      return false;
    }

    if (this.sessionToken !== token || this.status !== 'active' || !this.stream) {
      stopTracks(videoOnlyStream.getTracks());
      return false;
    }

    const vTracks = videoOnlyStream.getVideoTracks();
    if (vTracks.length === 0) {
      stopTracks(videoOnlyStream.getTracks());
      this.cameraError = 'No camera track available — voice is still active.';
      this.emit();
      return false;
    }

    if (this.stream.addTrack) {
      for (const vt of vTracks) {
        this.stream.addTrack(vt);
      }
    }
    this.hasVideo = true;
    this.cameraError = null;
    this.attachTrackListeners(this.stream, token);
    this.emitStream();
    this.emit();
    return true;
  }

  public captureSnapshot(): any | null {
    if (this.status !== 'active' || !this.hasVideo || !this.stream || !this.deps.captureFrame) {
      return null;
    }
    return this.deps.captureFrame(this.stream);
  }

  private flushPendingUtterance(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    if (this.status !== 'active') return;
    if (this.deps.isBusy?.()) return;
    const text = this.pendingText.trim();
    if (!text) return;

    this.pendingText = '';
    this.caption = '';
    this.emit();

    // CRITICAL: Only capture a camera frame when the user explicitly asked for one.
    const shouldCapture = this.hasVideo && isExplicitSnapshotRequest(text);
    const snapshot = shouldCapture ? this.captureSnapshot() : null;
    this.deps.onUtterance(text, snapshot || undefined);
  }

  private startSpeechLoop(activeToken: number): void {
    if (!this.deps.createRecognition) {
      this.speechSupported = false;
      return;
    }
    let recognition: SpeechRecognitionLike | null = null;
    try {
      recognition = this.deps.createRecognition();
    } catch {
      this.speechSupported = false;
      return;
    }
    if (!recognition) {
      this.speechSupported = false;
      return;
    }

    this.speechSupported = true;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = this.deps.language || 'en-US';

    recognition.onresult = (event: any) => {
      if (this.sessionToken !== activeToken || this.status !== 'active') return;
      let finalChunk = '';
      let interimChunk = '';
      const startIdx = event?.resultIndex || 0;
      const results = event?.results || [];
      for (let i = startIdx; i < results.length; i++) {
        const res = results[i];
        const t = String(res?.[0]?.transcript || '').trim();
        if (!t) continue;
        if (res.isFinal) {
          finalChunk += (finalChunk ? ' ' : '') + t;
        } else {
          interimChunk += (interimChunk ? ' ' : '') + t;
        }
      }

      if (finalChunk && !this.deps.isBusy?.()) {
        this.pendingText = this.pendingText ? `${this.pendingText} ${finalChunk}` : finalChunk;
      }

      this.caption = [this.pendingText, interimChunk].filter(Boolean).join(' ').trim();
      this.emit();

      if (this.pendingText.trim() && !this.deps.isBusy?.()) {
        if (this.silenceTimer) {
          clearTimeout(this.silenceTimer);
        }
        const delay = this.deps.silenceMs ?? 1350;
        this.silenceTimer = setTimeout(() => {
          this.flushPendingUtterance();
        }, delay);
      }
    };

    recognition.onerror = (event: any) => {
      if (this.sessionToken !== activeToken || this.status !== 'active') return;
      const errCode = String(event?.error || '');
      if (errCode === 'not-allowed' || errCode === 'service-not-allowed') {
        this.stop();
        this.status = 'error';
        this.error = 'Microphone permission is blocked in this browser. Allow access in site settings.';
        this.emit();
      }
    };

    recognition.onend = () => {
      if (this.sessionToken !== activeToken || this.status !== 'active') return;
      const delay = this.deps.restartDelayMs ?? 250;
      this.restartTimer = setTimeout(() => {
        if (this.sessionToken !== activeToken || this.status !== 'active') return;
        try {
          recognition?.start();
        } catch {}
      }, delay);
    };

    this.recognition = recognition;
    try {
      recognition.start();
    } catch {
      this.speechSupported = false;
    }
  }

  public stop(): LivePresenceSnapshot {
    this.sessionToken++;
    this.clearTimers();
    this.detachTrackListeners();
    this.pendingText = '';

    if (this.recognition) {
      const rec = this.recognition;
      this.recognition = null;
      try {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.stop();
      } catch {}
    }

    if (this.stream) {
      const s = this.stream;
      this.stream = null;
      stopTracks(s.getTracks());
    }

    this.hasAudio = false;
    this.hasVideo = false;
    this.cameraError = null;
    this.error = null;
    this.caption = '';
    this.status = 'idle';
    this.emitStream();
    this.emit();
    return this.getSnapshot();
  }

  public async restart(options?: { audioOnly?: boolean }): Promise<LivePresenceSnapshot> {
    this.stop();
    return this.start(options);
  }
}
