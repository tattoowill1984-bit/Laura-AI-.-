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
  MicOff
} from 'lucide-react';
import { cn } from '../lib/utils';
import { MessageAttachment } from '../types';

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
}

const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_RAW_BYTES = 10.5 * 1024 * 1024;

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

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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

  const [showCameraModal, setShowCameraModal] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);

  const [isListening, setIsListening] = useState(false);
  const recognitionRef = useRef<any>(null);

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

  useEffect(() => {
    const urls = activeObjectUrlsRef.current;
    return () => {
      stopCameraStream();
      urls.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      });
      urls.clear();
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {}
      }
    };
  }, [stopCameraStream]);

  useEffect(() => {
    if (insertedText) {
      setInput((prev) => (prev ? `${prev}\n\n${insertedText}` : insertedText));
      textareaRef.current?.focus();
      if (onClearInsertedText) onClearInsertedText();
    }
  }, [insertedText, onClearInsertedText]);

  const handleOpenCamera = async () => {
    setCameraError(null);
    setFileError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setFileError('Camera access requires browser permission.');
      return;
    }
    setShowCameraModal(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      cameraStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
    } catch (err: any) {
      setCameraError(err?.message || 'Camera permission was declined or unavailable.');
    }
  };

  const handleCaptureCameraFrame = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setCameraError('Camera is not ready yet.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/png');
    const base64 = dataUrl.split(',')[1] || '';
    const estimatedBytes = Math.round((base64.length * 3) / 4);

    stopCameraStream();
    setShowCameraModal(false);

    setAttachments((prev) => [
      ...prev,
      {
        name: `photo_${Date.now()}.png`,
        mimeType: 'image/png',
        base64,
        size: estimatedBytes,
        preview: dataUrl
      }
    ]);
  };

  const handleCloseCamera = () => {
    stopCameraStream();
    setShowCameraModal(false);
    setCameraError(null);
  };

  const handleToggleVoice = () => {
    setFileError(null);
    if (isListening && recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {}
      setIsListening(false);
      return;
    }

    const SpeechRecognitionCtor =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognitionCtor) {
      setFileError('Voice input is not supported in this browser.');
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
      recognition.onend = () => {
        setIsListening(false);
      };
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
      if (file.size > MAX_SINGLE_FILE_BYTES) {
        setFileError(`"${file.name}" (${formatFileSize(file.size)}) exceeds the 10 MB file limit.`);
        return;
      }
      if (runningTotal + file.size > MAX_TOTAL_RAW_BYTES) {
        setFileError(`Adding "${file.name}" exceeds the 10.5 MB limit for a single message.`);
        return;
      }
      runningTotal += file.size;

      const mimeType = getEffectiveMimeType(file);
      const reader = new FileReader();
      reader.onload = (event) => {
        try {
          const result = typeof event.target?.result === 'string' ? event.target.result : '';
          const base64Data = result.includes(',') ? result.split(',')[1] || '' : '';
          if (!base64Data) {
            setFileError(`Could not encode "${file.name}".`);
            return;
          }
          const normalizedMime = mimeType.split(';')[0].trim().toLowerCase();
          const previewUrl = SAFE_RASTER_IMAGE_MIMES.has(normalizedMime) ? result : undefined;
          setAttachments((prev) => {
            const next = [
              ...prev,
              {
                file,
                name: file.name,
                mimeType,
                base64: base64Data,
                size: file.size,
                preview: previewUrl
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

  const canSend = (input.trim().length > 0 || attachments.length > 0) && !isLoading;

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

      {showCameraModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="bg-[#16181F] border border-white/10 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-white">Take Photo</span>
              <button
                type="button"
                onClick={handleCloseCamera}
                className="p-2 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
                aria-label="Close camera"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {cameraError ? (
              <div className="p-4 rounded-xl bg-red-950/40 border border-red-500/30 text-xs text-red-200">
                {cameraError}
              </div>
            ) : (
              <div className="rounded-xl overflow-hidden bg-black border border-white/10 aspect-video flex items-center justify-center">
                <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover" />
              </div>
            )}
            <div className="flex justify-end gap-2">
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
                  Attach Photo
                </button>
              )}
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
                className="rounded-xl border border-white/12 bg-[#111319] flex items-center pr-2 pl-2 py-1.5 gap-2 max-w-[220px]"
              >
                {att.preview ? (
                  <img src={att.preview} alt={att.name} className="h-7 w-7 object-cover rounded" />
                ) : att.mimeType.includes('code') ||
                  att.mimeType.includes('json') ||
                  att.name.match(/\.(ts|tsx|js|jsx|py|json|html|css)$/i) ? (
                  <FileCode className="w-4 h-4 text-sky-400 shrink-0" />
                ) : (
                  <FileText className="w-4 h-4 text-slate-300 shrink-0" />
                )}

                <div className="flex flex-col min-w-0 flex-1">
                  <span className="text-xs text-slate-100 font-medium truncate">{att.name}</span>
                  <span className="text-[11px] text-slate-400 tabular-nums">{formatFileSize(att.size)}</span>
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
              disabled={isLoading}
              className={cn(
                'min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60',
                isListening
                  ? 'bg-red-500/20 text-red-300 border border-red-500/40'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-white/8'
              )}
              title={isListening ? 'Stop voice input' : 'Speak'}
              aria-label={isListening ? 'Stop voice input' : 'Voice input'}
            >
              {isListening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={handleOpenCamera}
              disabled={isLoading}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-400 hover:text-slate-100 rounded-xl hover:bg-white/8 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
              title="Take photo"
              aria-label="Take photo"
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
