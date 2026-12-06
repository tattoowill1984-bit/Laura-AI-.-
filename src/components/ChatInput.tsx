import { useState, useRef, useEffect, useCallback } from 'react';
import {
  Paperclip,
  X,
  ArrowUp,
  FileText,
  FileCode,
  AlertCircle,
  Camera,
  Mic,
  MicOff,
  RefreshCw,
  SwitchCamera,
  Loader2,
  Maximize2,
  Check
} from 'lucide-react';
import { cn } from '../lib/utils';
import { MessageAttachment } from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

interface ChatInputProps {
  onSend: (message: string, attachments?: MessageAttachment[]) => void;
  isLoading: boolean;
  insertedText?: string | null;
  onClearInsertedText?: () => void;
  droppedBatch?: { id: number; files: File[] } | null;
  onDroppedBatchHandled?: () => void;
}

interface AttachmentFile {
  file?: File;
  name: string;
  mimeType: string;
  base64: string;
  size: number;
  preview?: string;
  objectUrl?: string;
  optimizedNote?: string;
}

interface CapturedSnapshot {
  dataUrl: string;
  base64: string;
  mimeType: 'image/jpeg' | 'image/png';
  size: number;
  width: number;
  height: number;
}

const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_RAW_BYTES = 10.5 * 1024 * 1024;
const IMAGE_AUTO_OPTIMIZE_THRESHOLD = 3.5 * 1024 * 1024;

function getEffectiveMimeType(file: File): string {
  if (file.type && file.type !== 'application/octet-stream') {
    return file.type;
  }
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'pdf': return 'application/pdf';
    case 'txt': case 'log': return 'text/plain';
    case 'md': case 'markdown': return 'text/markdown';
    case 'json': return 'application/json';
    case 'csv': return 'text/csv';
    case 'xml': return 'text/xml';
    case 'html': return 'text/html';
    case 'css': return 'text/css';
    case 'js': case 'jsx': return 'text/javascript';
    case 'ts': case 'tsx': return 'text/plain';
    case 'py': return 'text/x-python';
    case 'c': case 'cpp': case 'h': case 'cs': case 'java': case 'rs': case 'go': case 'sh': return 'text/plain';
    case 'png': return 'image/png';
    case 'jpg': case 'jpeg': return 'image/jpeg';
    case 'webp': return 'image/webp';
    case 'gif': return 'image/gif';
    case 'mp3': return 'audio/mpeg';
    case 'wav': return 'audio/wav';
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    case 'doc': return 'application/msword';
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'svg': return 'image/svg+xml';
    default: return file.type || 'text/plain';
  }
}

const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp'
]);

const OPTIMIZABLE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/bmp'
]);

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

async function optimizeRasterImageDataUrl(
  rawDataUrl: string,
  originalMime: string,
  maxDimension = 1920,
  quality = 0.88
): Promise<{ dataUrl: string; base64: string; mimeType: string; size: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxDimension / Math.max(img.width || 1, img.height || 1));
        const targetW = Math.max(1, Math.round((img.width || 1) * scale));
        const targetH = Math.max(1, Math.round((img.height || 1) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const outMime = originalMime === 'image/webp' ? 'image/webp' : 'image/jpeg';
        const dataUrl = canvas.toDataURL(outMime, quality);
        const base64 = dataUrl.split(',')[1] || '';
        const size = Math.round((base64.length * 3) / 4);
        resolve({ dataUrl, base64, mimeType: outMime, size });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = rawDataUrl;
  });
}

function selectSupportedAudioMime(): string {
  if (typeof MediaRecorder === 'undefined') return 'audio/webm';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg'
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {}
  }
  return 'audio/webm';
}

const CHAT_INPUT_DRAFT_KEY = 'larua_chat_input_draft_v1';

export function ChatInput({
  onSend,
  isLoading,
  insertedText,
  onClearInsertedText,
  droppedBatch,
  onDroppedBatchHandled
}: ChatInputProps) {
  const [input, setInput] = useState(() => {
    try {
      return typeof window !== 'undefined' && window.sessionStorage
        ? window.sessionStorage.getItem(CHAT_INPUT_DRAFT_KEY) || ''
        : '';
    } catch {
      return '';
    }
  });
  const [attachments, setAttachments] = useState<AttachmentFile[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [previewLightbox, setPreviewLightbox] = useState<{ src: string; name: string } | null>(null);

  useEffect(() => {
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        if (input) {
          window.sessionStorage.setItem(CHAT_INPUT_DRAFT_KEY, input);
        } else {
          window.sessionStorage.removeItem(CHAT_INPUT_DRAFT_KEY);
        }
      }
    } catch {}
  }, [input]);

  // Camera & Snapshot Capture State
  const [showCameraModal, setShowCameraModal] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [mirrorPreview, setMirrorPreview] = useState(false);
  const [captureFormat, setCaptureFormat] = useState<'jpeg' | 'png'>('jpeg');
  const [capturedSnapshot, setCapturedSnapshot] = useState<CapturedSnapshot | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);

  // Listening & Neural Speech-to-Text State
  const [isListening, setIsListening] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [interimTranscript, setInterimTranscript] = useState('');

  const recognitionRef = useRef<any>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioCancelRequestedRef = useRef(false);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const levelRafRef = useRef<number | null>(null);
  const speechFallbackTextRef = useRef('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const activeObjectUrlsRef = useRef<Set<string>>(new Set());
  const attachmentsRef = useRef<AttachmentFile[]>(attachments);
  const lastDroppedBatchIdRef = useRef<number | null>(null);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  const stopCameraStream = useCallback(() => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach((track) => track.stop());
      cameraStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const cleanupListeningResources = useCallback(() => {
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    if (levelRafRef.current !== null) {
      cancelAnimationFrame(levelRafRef.current);
      levelRafRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach((t) => t.stop());
      audioStreamRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {}
      recognitionRef.current = null;
    }
    setAudioLevel(0);
  }, []);

  useEffect(() => {
    const urls = activeObjectUrlsRef.current;
    return () => {
      stopCameraStream();
      cleanupListeningResources();
      urls.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      });
      urls.clear();
    };
  }, [stopCameraStream, cleanupListeningResources]);

  useEffect(() => {
    if (insertedText) {
      setInput((prev) => (prev ? `${prev}\n\n${insertedText}` : insertedText));
      textareaRef.current?.focus();
      if (onClearInsertedText) onClearInsertedText();
    }
  }, [insertedText, onClearInsertedText]);

  const startCameraStream = useCallback(
    async (opts?: { deviceId?: string; mode?: 'environment' | 'user' }) => {
      setCameraError(null);
      stopCameraStream();
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError('Camera access requires browser permission.');
        return;
      }
      const targetDeviceId = opts?.deviceId;
      const targetMode = opts?.mode || facingMode;
      const videoConstraint: MediaTrackConstraints = targetDeviceId
        ? { deviceId: { exact: targetDeviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
        : { facingMode: { ideal: targetMode }, width: { ideal: 1920 }, height: { ideal: 1080 } };

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint });
        cameraStreamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
        try {
          const allDevices = await navigator.mediaDevices.enumerateDevices();
          const cams = allDevices.filter((d) => d.kind === 'videoinput');
          setVideoDevices(cams);
          const activeTrack = stream.getVideoTracks()[0];
          const activeId = activeTrack?.getSettings?.().deviceId;
          if (activeId) {
            setSelectedDeviceId(activeId);
          }
        } catch {}
      } catch (err: any) {
        setCameraError(err?.message || 'Camera permission was declined or unavailable.');
      }
    },
    [facingMode, stopCameraStream]
  );

  const handleOpenCamera = async () => {
    setCameraError(null);
    setFileError(null);
    setCapturedSnapshot(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setFileError('Camera access requires browser permission.');
      return;
    }
    setShowCameraModal(true);
    await startCameraStream({ mode: facingMode });
  };

  const handleSwitchCamera = async () => {
    setCapturedSnapshot(null);
    if (videoDevices.length > 1) {
      const idx = videoDevices.findIndex((d) => d.deviceId === selectedDeviceId);
      const next = videoDevices[(idx + 1) % videoDevices.length];
      if (next?.deviceId) {
        setSelectedDeviceId(next.deviceId);
        const looksFront = /front|user|facetime/i.test(next.label || '');
        setMirrorPreview(looksFront);
        await startCameraStream({ deviceId: next.deviceId });
        return;
      }
    }
    const nextMode = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextMode);
    setMirrorPreview(nextMode === 'user');
    await startCameraStream({ mode: nextMode });
  };

  const handleCaptureCameraFrame = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setCameraError('Camera is not ready yet.');
      return;
    }

    const maxDim = captureFormat === 'jpeg' ? 1600 : 1280;
    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
    const targetW = Math.max(1, Math.round(video.videoWidth * scale));
    const targetH = Math.max(1, Math.round(video.videoHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (mirrorPreview) {
      ctx.save();
      ctx.translate(targetW, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, 0, 0, targetW, targetH);
      ctx.restore();
    } else {
      ctx.drawImage(video, 0, 0, targetW, targetH);
    }

    const mimeType: 'image/jpeg' | 'image/png' = captureFormat === 'png' ? 'image/png' : 'image/jpeg';
    const dataUrl = mimeType === 'image/jpeg' ? canvas.toDataURL(mimeType, 0.9) : canvas.toDataURL(mimeType);
    const base64 = dataUrl.split(',')[1] || '';
    const size = Math.round((base64.length * 3) / 4);

    setCapturedSnapshot({
      dataUrl,
      base64,
      mimeType,
      size,
      width: targetW,
      height: targetH
    });
  };

  const handleRetakeSnapshot = async () => {
    setCapturedSnapshot(null);
    if (!cameraStreamRef.current) {
      await startCameraStream(selectedDeviceId ? { deviceId: selectedDeviceId } : { mode: facingMode });
    }
  };

  const handleAcceptSnapshot = (andAskAnalyze = false) => {
    if (!capturedSnapshot) return;
    const ext = capturedSnapshot.mimeType === 'image/png' ? 'png' : 'jpg';
    const snapName = `snapshot_${Date.now()}.${ext}`;
    const snapAttachment: AttachmentFile = {
      name: snapName,
      mimeType: capturedSnapshot.mimeType,
      base64: capturedSnapshot.base64,
      size: capturedSnapshot.size,
      preview: capturedSnapshot.dataUrl
    };

    const nextAttachments = [...attachmentsRef.current, snapAttachment];
    setAttachments(nextAttachments);
    attachmentsRef.current = nextAttachments;

    stopCameraStream();
    setCapturedSnapshot(null);
    setShowCameraModal(false);

    if (andAskAnalyze) {
      const promptToUse = input.trim() || 'Inspect this snapshot in detail: identify what is visible, read any text, and summarize key takeaways.';
      onSend(
        promptToUse,
        nextAttachments.map((a) => ({ mimeType: a.mimeType, data: a.base64, name: a.name, size: a.size }))
      );
      setInput('');
      setAttachments([]);
      attachmentsRef.current = [];
      try {
        window.sessionStorage?.removeItem(CHAT_INPUT_DRAFT_KEY);
      } catch {}
    }
  };

  const handleCloseCamera = () => {
    stopCameraStream();
    setCapturedSnapshot(null);
    setShowCameraModal(false);
    setCameraError(null);
  };

  const transcribeRecordedBlob = useCallback(async (blob: Blob, fallbackText: string) => {
    setIsTranscribing(true);
    try {
      const reader = new FileReader();
      const base64: string = await new Promise((resolve, reject) => {
        reader.onload = () => {
          const res = typeof reader.result === 'string' ? reader.result : '';
          resolve(res.includes(',') ? res.split(',')[1] || '' : '');
        };
        reader.onerror = () => reject(new Error('Failed to encode audio recording.'));
        reader.readAsDataURL(blob);
      });

      if (!base64 || blob.size < 120) {
        if (fallbackText) {
          setInput((prev) => (prev ? `${prev} ${fallbackText}` : fallbackText));
        }
        return;
      }

      const resp = await fetch('/api/audio/transcribe', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          audioBase64: base64,
          mimeType: (blob.type || 'audio/webm').split(';')[0].trim(),
          languageHint: navigator.language || 'en-US'
        })
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success && typeof data.text === 'string' && data.text.trim()) {
        const cleanTranscript = data.text.trim();
        setInput((prev) => (prev ? `${prev} ${cleanTranscript}` : cleanTranscript));
        textareaRef.current?.focus();
        return;
      }

      if (fallbackText) {
        setInput((prev) => (prev ? `${prev} ${fallbackText}` : fallbackText));
        textareaRef.current?.focus();
        return;
      }

      setFileError(data?.error || 'Could not transcribe audio recording.');
    } catch (err: any) {
      if (fallbackText) {
        setInput((prev) => (prev ? `${prev} ${fallbackText}` : fallbackText));
      } else {
        setFileError(err?.message || 'Speech transcription failed.');
      }
    } finally {
      setIsTranscribing(false);
      setInterimTranscript('');
      speechFallbackTextRef.current = '';
    }
  }, []);

  const stopListening = useCallback((cancel = false) => {
    audioCancelRequestedRef.current = cancel;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {}
    } else {
      cleanupListeningResources();
    }
    setIsListening(false);
  }, [cleanupListeningResources]);

  const handleToggleVoice = async () => {
    setFileError(null);
    if (isTranscribing) return;

    if (isListening) {
      stopListening(false);
      return;
    }

    // Prefer genuine MediaRecorder -> neural STT pipeline, augmented with live SpeechRecognition interim captions when available
    if (navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined') {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioStreamRef.current = stream;
        audioChunksRef.current = [];
        audioCancelRequestedRef.current = false;
        speechFallbackTextRef.current = '';
        setInterimTranscript('');
        setRecordingSeconds(0);

        const mimeType = selectSupportedAudioMime();
        const recorder = new MediaRecorder(stream, { mimeType });
        mediaRecorderRef.current = recorder;

        // Live audio level visualizer
        try {
          const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
          if (AudioCtx) {
            const ctx = new AudioCtx();
            audioContextRef.current = ctx;
            const src = ctx.createMediaStreamSource(stream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            src.connect(analyser);
            const dataArr = new Uint8Array(analyser.frequencyBinCount);
            const tick = () => {
              analyser.getByteFrequencyData(dataArr);
              let sum = 0;
              for (let i = 0; i < dataArr.length; i++) sum += dataArr[i];
              const avg = sum / (dataArr.length || 1);
              setAudioLevel(Math.min(1, avg / 90));
              levelRafRef.current = requestAnimationFrame(tick);
            };
            levelRafRef.current = requestAnimationFrame(tick);
          }
        } catch {}

        // Optional live interim speech preview if browser exposes SpeechRecognition
        const SpeechRecognitionCtor =
          (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        if (SpeechRecognitionCtor) {
          try {
            const recognition = new SpeechRecognitionCtor();
            recognition.continuous = true;
            recognition.interimResults = true;
            recognition.lang = navigator.language || 'en-US';
            recognition.onresult = (event: any) => {
              const combined = Array.from(event.results || [])
                .map((r: any) => r[0]?.transcript || '')
                .join(' ')
                .trim();
              if (combined) {
                speechFallbackTextRef.current = combined;
                setInterimTranscript(combined);
              }
            };
            recognition.onerror = () => {};
            recognitionRef.current = recognition;
            recognition.start();
          } catch {}
        }

        recorder.ondataavailable = (ev: BlobEvent) => {
          if (ev.data && ev.data.size > 0) {
            audioChunksRef.current.push(ev.data);
          }
        };

        recorder.onstop = () => {
          const wasCancelled = audioCancelRequestedRef.current;
          const recordedBlob = new Blob(audioChunksRef.current, { type: recorder.mimeType || mimeType });
          const fallbackCopy = speechFallbackTextRef.current;
          cleanupListeningResources();
          mediaRecorderRef.current = null;
          audioChunksRef.current = [];
          if (wasCancelled) {
            setInterimTranscript('');
            speechFallbackTextRef.current = '';
            return;
          }
          void transcribeRecordedBlob(recordedBlob, fallbackCopy);
        };

        recorder.start(250);
        setIsListening(true);
        recordingTimerRef.current = setInterval(() => {
          setRecordingSeconds((s) => s + 1);
        }, 1000);
        return;
      } catch (err: any) {
        cleanupListeningResources();
        setFileError(err?.message || 'Microphone permission was declined or unavailable.');
        setIsListening(false);
        return;
      }
    }

    // Legacy fallback if MediaRecorder is completely unavailable
    const SpeechRecognitionCtor =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      setFileError('Voice recording is not supported in this browser environment.');
      return;
    }
    try {
      const recognition = new SpeechRecognitionCtor();
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.lang = navigator.language || 'en-US';
      recognition.onresult = (event: any) => {
        const transcript = Array.from(event.results || [])
          .map((r: any) => r[0]?.transcript || '')
          .join(' ')
          .trim();
        if (transcript) {
          setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
        }
      };
      recognition.onerror = (event: any) => {
        setFileError(`Voice input unavailable: ${event?.error || 'permission denied'}`);
        setIsListening(false);
      };
      recognition.onend = () => setIsListening(false);
      recognitionRef.current = recognition;
      setIsListening(true);
      recognition.start();
    } catch (err: any) {
      setFileError(err?.message || 'Unable to start voice input.');
      setIsListening(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isListening) {
      stopListening(false);
    }

    if ((input.trim() || attachments.length > 0) && !isLoading) {
      onSend(
        input,
        attachments.length > 0
          ? attachments.map((a) => ({ mimeType: a.mimeType, data: a.base64, name: a.name, size: a.size }))
          : undefined
      );
      attachments.forEach((a) => {
        if (a.objectUrl) {
          try {
            URL.revokeObjectURL(a.objectUrl);
          } catch {}
          activeObjectUrlsRef.current.delete(a.objectUrl);
        }
      });
      setInput('');
      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          window.sessionStorage.removeItem(CHAT_INPUT_DRAFT_KEY);
        }
      } catch {}
      setAttachments([]);
      setFileError(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  const appendFiles = useCallback((files: File[]) => {
    setFileError(null);
    let runningTotal = attachmentsRef.current.reduce((sum, a) => sum + a.size, 0);

    files.forEach((file) => {
      if (!file) return;
      if (file.size === 0) {
        setFileError(`"${file.name || 'File'}" is empty (0 bytes).`);
        return;
      }

      const mimeType = getEffectiveMimeType(file);
      const normalizedMime = mimeType.split(';')[0].trim().toLowerCase();
      const canOptimizeImage = OPTIMIZABLE_IMAGE_MIMES.has(normalizedMime);

      if (!canOptimizeImage && file.size > MAX_SINGLE_FILE_BYTES) {
        setFileError(`"${file.name}" (${formatFileSize(file.size)}) exceeds the 10 MB file limit.`);
        return;
      }
      if (!canOptimizeImage && runningTotal + file.size > MAX_TOTAL_RAW_BYTES) {
        setFileError(`Adding "${file.name}" exceeds the 10.5 MB limit for a single message.`);
        return;
      }
      if (!canOptimizeImage) {
        runningTotal += file.size;
      }

      const reader = new FileReader();
      reader.onload = async (event) => {
        try {
          const result = typeof event.target?.result === 'string' ? event.target.result : '';
          let finalBase64 = result.includes(',') ? result.split(',')[1] || '' : '';
          let finalMime = mimeType;
          let finalSize = file.size;
          let finalPreview = SAFE_RASTER_IMAGE_MIMES.has(normalizedMime) ? result : undefined;
          let optimizedNote: string | undefined;

          if (canOptimizeImage && file.size > IMAGE_AUTO_OPTIMIZE_THRESHOLD) {
            const optimized = await optimizeRasterImageDataUrl(result, normalizedMime, 1920, 0.88);
            if (optimized && optimized.base64 && optimized.size < file.size) {
              finalBase64 = optimized.base64;
              finalMime = optimized.mimeType;
              finalSize = optimized.size;
              finalPreview = optimized.dataUrl;
              optimizedNote = `Optimized from ${formatFileSize(file.size)}`;
            }
          }

          if (!finalBase64) {
            setFileError(`Could not encode "${file.name}".`);
            return;
          }
          if (finalSize > MAX_SINGLE_FILE_BYTES) {
            setFileError(`"${file.name}" (${formatFileSize(finalSize)}) exceeds the 10 MB file limit.`);
            return;
          }
          const currentUsed = attachmentsRef.current.reduce((s, a) => s + a.size, 0);
          if (currentUsed + finalSize > MAX_TOTAL_RAW_BYTES) {
            setFileError(`Adding "${file.name}" exceeds the 10.5 MB limit for a single message.`);
            return;
          }

          setAttachments((prev) => {
            const next = [
              ...prev,
              {
                file,
                name: file.name,
                mimeType: finalMime,
                base64: finalBase64,
                size: finalSize,
                preview: finalPreview,
                optimizedNote
              }
            ];
            attachmentsRef.current = next;
            return next;
          });
        } catch {
          setFileError(`Could not read "${file.name}".`);
        }
      };
      reader.onerror = () => {
        setFileError(`Could not read "${file.name}".`);
      };
      try {
        reader.readAsDataURL(file);
      } catch {
        setFileError(`Could not read "${file.name}".`);
      }
    });
  }, []);

  useEffect(() => {
    if (
      droppedBatch &&
      droppedBatch.files.length > 0 &&
      lastDroppedBatchIdRef.current !== droppedBatch.id
    ) {
      lastDroppedBatchIdRef.current = droppedBatch.id;
      appendFiles(droppedBatch.files);
      onDroppedBatchHandled?.();
    }
  }, [droppedBatch, appendFiles, onDroppedBatchHandled]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    e.stopPropagation();
    const files = Array.from(e.target.files || []);
    e.currentTarget.value = '';
    if (files.length > 0) {
      appendFiles(files);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      appendFiles(pastedFiles);
    }
  };

  const removeAttachment = (index: number) => {
    setAttachments((prev) => {
      const target = prev[index];
      if (target?.objectUrl) {
        try {
          URL.revokeObjectURL(target.objectUrl);
        } catch {}
        activeObjectUrlsRef.current.delete(target.objectUrl);
      }
      return prev.filter((_, i) => i !== index);
    });
    setFileError(null);
  };

  const canSend = (input.trim().length > 0 || attachments.length > 0) && !isLoading && !isTranscribing;

  return (
    <div className="w-full space-y-2">
      {fileError && (
        <div className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-red-950/50 border border-red-500/30 text-xs text-red-200">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span className="truncate">{fileError}</span>
          </div>
          <button
            type="button"
            onClick={() => setFileError(null)}
            className="text-red-300 hover:text-white cursor-pointer p-1"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {(isListening || isTranscribing) && (
        <div className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl bg-indigo-950/45 border border-indigo-400/30 text-xs text-indigo-100">
          <div className="flex items-center gap-2.5 min-w-0">
            {isTranscribing ? (
              <Loader2 className="w-3.5 h-3.5 text-indigo-300 animate-spin shrink-0" />
            ) : (
              <span
                className="w-2.5 h-2.5 rounded-full bg-red-400 shrink-0 transition-transform duration-75"
                style={{ transform: `scale(${1 + audioLevel * 0.65})` }}
              />
            )}
            <span className="font-medium whitespace-nowrap">
              {isTranscribing
                ? 'Transcribing speech...'
                : `Listening (${formatDuration(recordingSeconds)})`}
            </span>
            {interimTranscript && (
              <span className="text-indigo-200/80 truncate italic">“{interimTranscript}”</span>
            )}
          </div>
          {isListening && (
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => stopListening(true)}
                className="px-2.5 py-1 rounded-lg bg-white/8 hover:bg-white/15 text-slate-300 text-[11px] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => stopListening(false)}
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium cursor-pointer"
              >
                <Check className="w-3 h-3" />
                <span>Done</span>
              </button>
            </div>
          )}
        </div>
      )}

      {showCameraModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-[#16181F] border border-white/10 rounded-2xl max-w-lg w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Camera className="w-4 h-4 text-indigo-300" />
                <span className="text-sm font-semibold text-white">
                  {capturedSnapshot ? 'Review Snapshot' : 'Take Snapshot'}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {!capturedSnapshot && !cameraError && (
                  <>
                    {videoDevices.length > 1 && (
                      <select
                        value={selectedDeviceId}
                        onChange={(e) => {
                          const id = e.target.value;
                          setSelectedDeviceId(id);
                          void startCameraStream({ deviceId: id });
                        }}
                        aria-label="Select camera"
                        className="bg-[#0E0F13] border border-white/15 rounded-lg px-2 py-1 text-[11px] text-slate-200 max-w-[140px]"
                      >
                        {videoDevices.map((dev, i) => (
                          <option key={dev.deviceId || i} value={dev.deviceId}>
                            {dev.label || `Camera ${i + 1}`}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      onClick={handleSwitchCamera}
                      className="p-1.5 rounded-lg bg-white/6 hover:bg-white/12 text-slate-300 hover:text-white cursor-pointer"
                      title="Switch camera"
                      aria-label="Switch camera"
                    >
                      <SwitchCamera className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setMirrorPreview((m) => !m)}
                      className={cn(
                        'px-2 py-1 rounded-lg text-[11px] cursor-pointer border',
                        mirrorPreview
                          ? 'bg-indigo-500/20 border-indigo-400/40 text-indigo-200'
                          : 'bg-white/6 border-white/10 text-slate-300 hover:text-white'
                      )}
                      title="Mirror camera preview"
                    >
                      Mirror
                    </button>
                    <button
                      type="button"
                      onClick={() => setCaptureFormat((f) => (f === 'jpeg' ? 'png' : 'jpeg'))}
                      className="px-2 py-1 rounded-lg bg-white/6 border border-white/10 text-[11px] text-slate-300 hover:text-white cursor-pointer uppercase font-mono"
                      title="Toggle snapshot format (JPEG compact vs PNG lossless)"
                    >
                      {captureFormat}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={handleCloseCamera}
                  className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
                  aria-label="Close camera"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {cameraError ? (
              <div className="p-4 rounded-xl bg-red-950/40 border border-red-500/30 text-xs text-red-200">
                {cameraError}
              </div>
            ) : capturedSnapshot ? (
              <div className="space-y-2">
                <div className="rounded-xl overflow-hidden bg-black border border-white/10 aspect-video flex items-center justify-center">
                  <img
                    src={capturedSnapshot.dataUrl}
                    alt="Captured snapshot preview"
                    className="w-full h-full object-contain"
                  />
                </div>
                <p className="text-[11px] text-slate-400 tabular-nums">
                  {capturedSnapshot.width}×{capturedSnapshot.height}px · {capturedSnapshot.mimeType.replace('image/', '').toUpperCase()} · {formatFileSize(capturedSnapshot.size)}
                </p>
              </div>
            ) : (
              <div className="rounded-xl overflow-hidden bg-black border border-white/10 aspect-video flex items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className={cn('w-full h-full object-cover', mirrorPreview && '-scale-x-100')}
                />
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              {capturedSnapshot ? (
                <>
                  <button
                    type="button"
                    onClick={handleRetakeSnapshot}
                    className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/6 hover:bg-white/12 text-slate-200 text-xs font-medium cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Retake</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAcceptSnapshot(false)}
                    className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/18 text-white text-xs font-medium cursor-pointer"
                  >
                    Attach Photo
                  </button>
                  <button
                    type="button"
                    onClick={() => handleAcceptSnapshot(true)}
                    className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                  >
                    Send &amp; Analyze
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={handleCloseCamera}
                    className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium cursor-pointer whitespace-nowrap"
                  >
                    Cancel
                  </button>
                  {!cameraError && (
                    <button
                      type="button"
                      onClick={handleCaptureCameraFrame}
                      className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer whitespace-nowrap"
                    >
                      Capture Frame
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {previewLightbox && (
        <div
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
          onClick={() => setPreviewLightbox(null)}
        >
          <div
            className="max-w-3xl w-full rounded-2xl bg-[#16181F] border border-white/15 p-3 space-y-2 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-medium text-slate-200 truncate">{previewLightbox.name}</span>
              <button
                type="button"
                onClick={() => setPreviewLightbox(null)}
                className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
                aria-label="Close preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-[75vh] overflow-auto flex items-center justify-center rounded-xl bg-black">
              <img src={previewLightbox.src} alt={previewLightbox.name} className="max-w-full max-h-[72vh] object-contain" />
            </div>
          </div>
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="relative flex flex-col w-full bg-[#16181F] border border-white/10 rounded-2xl transition-colors focus-within:border-white/25 shadow-lg overflow-hidden"
      >
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 px-4 pt-3 pb-2 border-b border-white/8">
            {attachments.map((att, i) => (
              <div
                key={i}
                className="rounded-xl border border-white/12 bg-[#111319] flex items-center pr-2 pl-2 py-1.5 gap-2 max-w-[240px]"
              >
                {att.preview ? (
                  <button
                    type="button"
                    onClick={() => setPreviewLightbox({ src: att.preview!, name: att.name })}
                    className="relative group/thumb h-8 w-8 rounded overflow-hidden shrink-0 cursor-pointer"
                    title="Preview image"
                  >
                    <img src={att.preview} alt={att.name} className="h-8 w-8 object-cover" />
                    <span className="absolute inset-0 bg-black/50 opacity-0 group-hover/thumb:opacity-100 flex items-center justify-center transition-opacity">
                      <Maximize2 className="w-3 h-3 text-white" />
                    </span>
                  </button>
                ) : att.mimeType.includes('code') ||
                  att.mimeType.includes('json') ||
                  att.name.match(/\.(ts|tsx|js|jsx|py|json|html|css)$/i) ? (
                  <FileCode className="w-4 h-4 text-sky-400 shrink-0" />
                ) : (
                  <FileText className="w-4 h-4 text-slate-300 shrink-0" />
                )}

                <div className="flex flex-col min-w-0 flex-1">
                  <span className="text-xs text-slate-100 font-medium truncate">{att.name}</span>
                  <span className="text-[11px] text-slate-400 tabular-nums truncate">
                    {formatFileSize(att.size)}
                    {att.optimizedNote ? ` · ${att.optimizedNote}` : ''}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => removeAttachment(i)}
                  className="p-1 hover:bg-white/10 rounded text-slate-400 hover:text-white transition-colors cursor-pointer"
                  aria-label={`Remove ${att.name}`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-end gap-2 px-4 py-2.5">
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder="Message Larua..."
            aria-label="Message Larua"
            className="w-full max-h-40 min-h-[44px] py-2 bg-transparent border-none focus:outline-none resize-none overflow-y-auto text-slate-100 text-[15px] placeholder:text-slate-500 leading-relaxed"
            rows={1}
            disabled={isLoading}
          />

          <div className="flex items-center gap-1 pb-0.5 shrink-0">
            <input
              type="file"
              ref={fileInputRef}
              onClick={(e) => {
                e.stopPropagation();
                e.currentTarget.value = '';
              }}
              onChange={handleFileChange}
              className="hidden"
              multiple
            />
            <button
              type="button"
              onClick={handleToggleVoice}
              disabled={isLoading || isTranscribing}
              className={cn(
                'min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60',
                isListening
                  ? 'bg-red-500/20 text-red-300 border border-red-500/40'
                  : isTranscribing
                  ? 'bg-indigo-500/15 text-indigo-300 border border-indigo-400/30'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-white/8'
              )}
              title={
                isTranscribing
                  ? 'Transcribing speech...'
                  : isListening
                  ? 'Stop listening & transcribe'
                  : 'Listen (Neural speech-to-text)'
              }
              aria-label={isListening ? 'Stop listening' : 'Voice input'}
            >
              {isTranscribing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : isListening ? (
                <MicOff className="w-4 h-4" />
              ) : (
                <Mic className="w-4 h-4" />
              )}
            </button>
            <button
              type="button"
              onClick={handleOpenCamera}
              disabled={isLoading}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-400 hover:text-slate-100 rounded-xl hover:bg-white/8 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
              title="Take snapshot"
              aria-label="Take snapshot"
            >
              <Camera className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-400 hover:text-slate-100 rounded-xl hover:bg-white/8 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
              disabled={isLoading}
              title="Attach file"
              aria-label="Attach file"
            >
              <Paperclip className="w-4 h-4" />
            </button>
            <button
              type="submit"
              disabled={!canSend}
              className={cn(
                'min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60',
                canSend
                  ? 'bg-indigo-600 text-white hover:bg-indigo-500 cursor-pointer'
                  : 'bg-white/6 text-slate-600 cursor-not-allowed'
              )}
              title="Send message"
              aria-label="Send message"
            >
              <ArrowUp className="w-4 h-4" />
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
