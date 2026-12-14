import React, { useState } from 'react';
import { Message, OutboundApprovalProposal } from '../types';
import { cn } from '../lib/utils';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Copy,
  Check,
  FileText,
  FileCode,
  ExternalLink,
  Image as ImageIcon,
  BookmarkPlus,
  BookmarkCheck,
  Clock,
  Mail,
  MessageSquare,
  Send,
  AlertTriangle,
  X,
  Volume2,
  Square,
  Loader2,
  Maximize2
} from 'lucide-react';

interface ChatMessageProps {
  message: Message;
  onPinToMemory?: (message: Message) => Promise<void> | void;
  onApproveOutboundSend?: (messageId: string, proposal: OutboundApprovalProposal) => Promise<void> | void;
  onSaveOutboundDraft?: (messageId: string, proposal: OutboundApprovalProposal) => Promise<void> | void;
  onCancelOutboundSend?: (messageId: string, proposalId: string) => void;
  onSpeakMessage?: (messageId: string, text: string) => Promise<void> | void;
  speakingMessageId?: string | null;
  speechLoadingMessageId?: string | null;
  speechError?: { messageId: string; error: string } | null;
}

const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp'
]);

function isSafeRasterMime(mime?: string): boolean {
  if (!mime) return false;
  return SAFE_RASTER_IMAGE_MIMES.has(mime.split(';')[0].trim().toLowerCase());
}

function sanitizeSafeUrl(rawUrl?: string, allowMailto = false): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed, 'https://localhost');
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
      return trimmed;
    }
    if (allowMailto && protocol === 'mailto:') {
      return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function sanitizeMarkdownImageSrc(rawSrc?: string): string | undefined {
  if (!rawSrc || typeof rawSrc !== 'string') return undefined;
  const trimmed = rawSrc.trim();
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp);base64,[a-zA-Z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return sanitizeSafeUrl(trimmed, false);
}

function extractReactText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractReactText).join('');
  }
  if (React.isValidElement(node)) {
    return extractReactText((node.props as { children?: React.ReactNode }).children);
  }
  return '';
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copiedCode, setCopiedCode] = useState(false);

  const handleCopyCode = () => {
    navigator.clipboard.writeText(code);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  return (
    <div className="my-3 rounded-xl overflow-hidden border border-white/10 bg-[#0B0C10] not-prose">
      <div className="flex items-center justify-between px-3.5 py-2 bg-[#12141B] border-b border-white/8">
        <span className="text-[11px] font-mono text-slate-400">
          {language || 'code'}
        </span>
        <button
          type="button"
          onClick={handleCopyCode}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer whitespace-nowrap"
        >
          {copiedCode ? (
            <>
              <Check className="w-3.5 h-3.5 text-emerald-400" />
              <span className="text-emerald-300">Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="p-3.5 overflow-x-auto text-xs font-mono text-slate-200 leading-relaxed m-0">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function ChatMessage({
  message,
  onPinToMemory,
  onApproveOutboundSend,
  onSaveOutboundDraft,
  onCancelOutboundSend,
  onSpeakMessage,
  speakingMessageId,
  speechLoadingMessageId,
  speechError
}: ChatMessageProps) {
  const isUser = message.role === 'user';
  const [copied, setCopied] = useState(false);
  const [isPinning, setIsPinning] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);

  const isPinned = Boolean(message.pinnedMemoryId);
  const isSpeaking = speakingMessageId === message.id;
  const isSpeechLoading = speechLoadingMessageId === message.id;
  const activeSpeechError = speechError?.messageId === message.id ? speechError.error : null;

  const handleCopy = () => {
    navigator.clipboard.writeText(message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handlePin = async () => {
    if (!onPinToMemory || isPinning || isPinned) return;
    setIsPinning(true);
    try {
      await onPinToMemory(message);
    } finally {
      setIsPinning(false);
    }
  };

  if (isUser) {
    return (
      <div className="flex w-full mb-5 justify-end">
        {lightboxImage && (
          <div
            className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
            onClick={() => setLightboxImage(null)}
          >
            <div
              className="max-w-3xl w-full rounded-2xl bg-[#16181F] border border-white/15 p-3 space-y-2 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-1">
                <span className="text-xs font-medium text-slate-200 truncate">{lightboxImage.name}</span>
                <button
                  type="button"
                  onClick={() => setLightboxImage(null)}
                  className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
                  aria-label="Close image preview"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="max-h-[75vh] overflow-auto flex items-center justify-center rounded-xl bg-black">
                <img src={lightboxImage.src} alt={lightboxImage.name} className="max-w-full max-h-[72vh] object-contain" />
              </div>
            </div>
          </div>
        )}
        <div className="max-w-[85%] sm:max-w-[75%] rounded-2xl rounded-br-sm px-4 py-3 bg-[#232631] text-slate-100 text-[15px] leading-relaxed">
          {message.content && <p className="whitespace-pre-wrap">{message.content}</p>}
          {message.attachments && message.attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 mt-2">
              {message.attachments.map((att, i) => {
                const mime = att?.mimeType || '';
                if (isSafeRasterMime(mime) && att.data) {
                  const dataSrc = `data:${mime.split(';')[0].trim().toLowerCase()};base64,${att.data}`;
                  return (
                    <button
                      key={i}
                      type="button"
                      onClick={() => setLightboxImage({ src: dataSrc, name: att.name || 'Attached image' })}
                      className="relative group/img rounded-lg overflow-hidden border border-white/15 cursor-pointer"
                      title="Expand image"
                    >
                      <img
                        src={dataSrc}
                        className="max-w-[200px] max-h-[200px] object-cover"
                        alt={att.name || 'Attached image'}
                      />
                      <span className="absolute top-1.5 right-1.5 p-1 rounded bg-black/60 text-white opacity-0 group-hover/img:opacity-100 transition-opacity">
                        <Maximize2 className="w-3 h-3" />
                      </span>
                    </button>
                  );
                }
                return (
                  <div
                    key={i}
                    className="flex items-center gap-2 px-3 py-1.5 bg-black/30 border border-white/15 rounded-lg text-xs text-slate-200"
                  >
                    {mime.startsWith('image/') ? (
                      <ImageIcon className="w-4 h-4 text-slate-300 shrink-0" />
                    ) : mime.includes('code') ||
                      mime.includes('json') ||
                      (att.name && att.name.match(/\.(ts|tsx|js|jsx|py|json|html|css)$/i)) ? (
                      <FileCode className="w-4 h-4 text-sky-300 shrink-0" />
                    ) : (
                      <FileText className="w-4 h-4 text-slate-300 shrink-0" />
                    )}
                    <span className="truncate max-w-[180px]">{att.name || 'Attachment'}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex w-full mb-6 justify-start group">
      <div
        className={cn(
          'max-w-[95%] sm:max-w-[85%] rounded-2xl rounded-bl-sm px-5 py-4 text-[15px] leading-relaxed transition-colors',
          message.isError
            ? 'bg-red-950/30 text-red-200 border border-red-500/30'
            : 'bg-[#15171E] border border-white/8 text-slate-200'
        )}
      >
        <div className="flex items-center justify-between gap-3 mb-2">
          <span className="text-xs font-semibold text-slate-300">Larua</span>

          {message.content && (
            <div
              className={cn(
                'flex items-center gap-1 transition-opacity',
                isSpeaking || isSpeechLoading
                  ? 'opacity-100'
                  : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
              )}
            >
              {!message.isError && onSpeakMessage && (
                <button
                  type="button"
                  onClick={() => onSpeakMessage(message.id, message.content)}
                  disabled={isSpeechLoading}
                  className={cn(
                    'flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors cursor-pointer whitespace-nowrap',
                    isSpeaking
                      ? 'text-indigo-200 bg-indigo-500/20 border border-indigo-400/35'
                      : isSpeechLoading
                      ? 'text-indigo-300 bg-indigo-500/10'
                      : 'text-slate-400 hover:text-white hover:bg-white/8'
                  )}
                  title={isSpeaking ? 'Stop speaking' : isSpeechLoading ? 'Generating neural voice...' : 'Read aloud'}
                  aria-label={isSpeaking ? 'Stop speaking' : 'Read reply aloud'}
                >
                  {isSpeechLoading ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Voice...</span>
                    </>
                  ) : isSpeaking ? (
                    <>
                      <Square className="w-3 h-3 fill-current" />
                      <span>Stop</span>
                    </>
                  ) : (
                    <>
                      <Volume2 className="w-3.5 h-3.5" />
                      <span>Listen</span>
                    </>
                  )}
                </button>
              )}

              {!message.isError && onPinToMemory && (
                <button
                  type="button"
                  onClick={handlePin}
                  disabled={isPinning || isPinned}
                  className={cn(
                    'flex items-center gap-1 px-2 py-1 rounded-lg text-xs transition-colors cursor-pointer whitespace-nowrap',
                    isPinned
                      ? 'text-emerald-300 bg-emerald-500/10'
                      : 'text-slate-400 hover:text-white hover:bg-white/8'
                  )}
                  title={isPinned ? 'Saved to memory' : 'Save this reply to memory'}
                >
                  {isPinned ? (
                    <>
                      <BookmarkCheck className="w-3.5 h-3.5 text-emerald-400" />
                      <span>Saved</span>
                    </>
                  ) : (
                    <>
                      <BookmarkPlus className="w-3.5 h-3.5" />
                      <span>{isPinning ? 'Saving...' : 'Remember'}</span>
                    </>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={handleCopy}
                className="p-1.5 hover:bg-white/8 rounded-lg transition-colors text-slate-400 hover:text-white cursor-pointer"
                title="Copy reply"
                aria-label="Copy reply"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>
          )}
        </div>

        <div className="space-y-3">
          {activeSpeechError && (
            <div className="text-[11px] text-amber-200 bg-amber-950/35 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
              Voice unavailable: {activeSpeechError}
            </div>
          )}
          {message.reminderCreated && (
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-200">
              <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span className="truncate">
                Reminder saved: {message.reminderCreated.title} ·{' '}
                <span className="tabular-nums">
                  {new Date(message.reminderCreated.dueAt).toLocaleString()}
                </span>
              </span>
            </div>
          )}

          {message.content ? (
            <div className="markdown-body prose prose-sm max-w-none prose-invert prose-p:leading-relaxed prose-a:text-indigo-400 hover:prose-a:text-indigo-300 text-slate-200">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  pre({ children }) {
                    const childArray = React.Children.toArray(children);
                    const codeElement = childArray[0];
                    let language = 'code';
                    if (React.isValidElement(codeElement)) {
                      const cls = (codeElement.props as { className?: string }).className || '';
                      const match = /language-([\w-]+)/.exec(cls);
                      if (match) language = match[1];
                    }
                    const rawCode = extractReactText(children).replace(/\n$/, '');
                    return <CodeBlock language={language} code={rawCode} />;
                  },
                  code({ className, children, ...props }) {
                    return (
                      <code
                        className={cn(
                          'px-1.5 py-0.5 rounded bg-white/10 text-indigo-200 font-mono text-[13px]',
                          className
                        )}
                        {...props}
                      >
                        {children}
                      </code>
                    );
                  },
                  a({ href, children }) {
                    const safeHref = sanitizeSafeUrl(href, true);
                    if (!safeHref) {
                      return <span className="text-slate-300 underline decoration-dotted">{children}</span>;
                    }
                    return (
                      <a href={safeHref} target="_blank" rel="noopener noreferrer">
                        {children}
                      </a>
                    );
                  },
                  img({ src, alt }) {
                    const safeSrc = sanitizeMarkdownImageSrc(src);
                    if (!safeSrc) return null;
                    return (
                      <img
                        src={safeSrc}
                        alt={alt || 'Image'}
                        className="max-w-full rounded-lg border border-white/10"
                      />
                    );
                  }
                }}
              >
                {message.content}
              </ReactMarkdown>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-sm text-slate-400 animate-pulse py-0.5">
              <span>{message.pendingStatus || 'Thinking...'}</span>
            </div>
          )}

          {message.pendingOutboundApprovals && message.pendingOutboundApprovals.length > 0 && (
            <div className="space-y-2.5 pt-2">
              {message.pendingOutboundApprovals.map((proposal) => {
                const isBusy = busyProposalId === proposal.id;
                const isEmail = proposal.channel === 'email';
                const recipientDisplay = proposal.exactParams.recipientName
                  ? `${proposal.exactParams.recipientName} <${proposal.exactParams.resolvedRecipient || proposal.exactParams.to}>`
                  : proposal.exactParams.resolvedRecipient || proposal.exactParams.to;
                const blockedSend = !proposal.safety.recipientResolved || Boolean(proposal.safety.sensitiveDisclosure);
                const contextParts: string[] = [];
                if (proposal.contextUsed.threadMessages.length > 0) {
                  contextParts.push(`${proposal.contextUsed.threadMessages.length} thread message(s)`);
                }
                if (proposal.contextUsed.relevantMemories.length > 0) {
                  contextParts.push(`${proposal.contextUsed.relevantMemories.length} memory hit(s)`);
                }
                if (proposal.contextUsed.priorConversationTurns.length > 0) {
                  contextParts.push(`${proposal.contextUsed.priorConversationTurns.length} conversation turn(s)`);
                }
                if (proposal.contextUsed.recentParticipantHistory.length > 0) {
                  contextParts.push(`${proposal.contextUsed.recentParticipantHistory.length} prior contact log(s)`);
                }

                return (
                  <div
                    key={proposal.id}
                    className="rounded-xl border border-indigo-400/30 bg-[#11131C] p-3.5 text-xs space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 font-medium text-indigo-200">
                        {isEmail ? (
                          <Mail className="w-3.5 h-3.5 text-indigo-300 shrink-0" />
                        ) : (
                          <MessageSquare className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                        )}
                        <span>
                          Confirm {isEmail ? 'email' : 'text message'} before {proposal.action === 'reply' ? 'replying' : 'sending'}
                        </span>
                      </div>
                      <span
                        className={cn(
                          'px-2 py-0.5 rounded text-[10px] font-mono uppercase border',
                          proposal.status === 'approved_sent'
                            ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                            : proposal.status === 'saved_draft'
                            ? 'bg-sky-500/15 border-sky-500/30 text-sky-300'
                            : proposal.status === 'cancelled'
                            ? 'bg-white/5 border-white/15 text-slate-400'
                            : 'bg-amber-500/15 border-amber-500/30 text-amber-200'
                        )}
                      >
                        {proposal.status.replace('_', ' ')}
                      </span>
                    </div>

                    <div className="rounded-lg bg-black/30 border border-white/8 p-2.5 space-y-1.5 text-[11px]">
                      <div className="text-slate-300">
                        <span className="text-slate-400">To: </span>
                        <span className="font-medium text-white break-all">{recipientDisplay}</span>
                      </div>
                      {isEmail && (
                        <div className="text-slate-300">
                          <span className="text-slate-400">Subject: </span>
                          <span className="font-medium text-white">{proposal.exactParams.subject || '(No Subject)'}</span>
                        </div>
                      )}
                      {proposal.exactParams.threadId && (
                        <div className="text-slate-400 font-mono text-[10px]">
                          Thread ID: {proposal.exactParams.threadId}
                        </div>
                      )}
                      {proposal.exactParams.attachments.length > 0 && (
                        <div className="text-slate-300">
                          <span className="text-slate-400">Attachments: </span>
                          <span>{proposal.exactParams.attachments.join(', ')}</span>
                        </div>
                      )}
                      <div className="pt-1 border-t border-white/8 text-slate-100 whitespace-pre-wrap leading-relaxed">
                        {proposal.exactParams.body}
                      </div>
                    </div>



                    {proposal.safety.warnings.length > 0 && (
                      <div className="rounded-lg bg-amber-500/10 border border-amber-500/25 p-2 space-y-1 text-[11px] text-amber-200">
                        {proposal.safety.warnings.map((w, idx) => (
                          <div key={idx} className="flex items-start gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
                            <span>{w}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {proposal.resultMessage && (
                      <div className="text-[11px] text-emerald-300">
                        {proposal.resultMessage}
                        {proposal.providerMessageId ? ` (Provider ID: ${proposal.providerMessageId})` : ''}
                      </div>
                    )}

                    {proposal.status === 'pending_approval' && (
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <button
                          type="button"
                          disabled={isBusy || blockedSend}
                          onClick={async () => {
                            if (!onApproveOutboundSend || isBusy || blockedSend) return;
                            setBusyProposalId(proposal.id);
                            try {
                              await onApproveOutboundSend(message.id, proposal);
                            } finally {
                              setBusyProposalId(null);
                            }
                          }}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white font-medium cursor-pointer"
                        >
                          <Send className="w-3.5 h-3.5" />
                          <span>{isBusy ? 'Sending...' : 'Approve & Send'}</span>
                        </button>

                        {isEmail && onSaveOutboundDraft && (
                          <button
                            type="button"
                            disabled={isBusy || !proposal.safety.recipientResolved}
                            onClick={async () => {
                              if (isBusy) return;
                              setBusyProposalId(proposal.id);
                              try {
                                await onSaveOutboundDraft(message.id, proposal);
                              } finally {
                                setBusyProposalId(null);
                              }
                            }}
                            className="px-3 py-1.5 rounded-lg bg-white/8 hover:bg-white/15 disabled:opacity-40 text-slate-200 border border-white/10 cursor-pointer"
                          >
                            Save as Draft
                          </button>
                        )}

                        {onCancelOutboundSend && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => onCancelOutboundSend(message.id, proposal.id)}
                            className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/8 cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                            <span>Cancel</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}



          {message.citations && message.citations.length > 0 && (
            <div className="pt-2.5 border-t border-white/8 text-xs text-slate-400 space-y-1">
              <span className="block font-medium text-slate-300">Sources</span>
              <div className="flex flex-wrap gap-3">
                {message.citations.map((cite, idx) => {
                  const safeUrl = sanitizeSafeUrl(cite.url, false);
                  if (!safeUrl) {
                    return (
                      <span key={idx} className="inline-flex items-center gap-1 text-slate-400">
                        <span className="truncate max-w-[220px]">{cite.title}</span>
                      </span>
                    );
                  }
                  return (
                    <a
                      key={idx}
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200 underline underline-offset-2"
                    >
                      <span className="truncate max-w-[220px]">{cite.title}</span>
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
