import { useState } from 'react';
import { Message } from '../types';
import { cn } from '../lib/utils';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Sparkles,
  User,
  Copy,
  Check,
  FileText,
  FileCode,
  Globe,
  ExternalLink,
  Cpu,
  Image as ImageIcon,
  Compass,
  Search,
  Scale,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  Activity,
  Target,
  Wrench,
  Bot,
  Zap,
  Brain
} from 'lucide-react';

interface ChatMessageProps {
  message: Message;
}

export function ChatMessage({ message }: ChatMessageProps) {
  const isUser = message.role === 'user';
  const [copied, setCopied] = useState(false);
  const [showDetails, setShowDetails] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  
  return (
    <div className={cn('flex w-full mb-5 group', isUser ? 'justify-end' : 'justify-start')}>
      <div 
        className={cn(
          'max-w-[92%] sm:max-w-[85%] rounded-2xl p-4 sm:p-5 text-sm relative transition-all shadow-sm',
          isUser 
            ? 'bg-purple-600 text-white rounded-br-sm' 
            : message.isError 
              ? 'bg-red-950/30 text-red-300 border border-red-500/30 rounded-bl-sm'
              : 'bg-[#151518] border border-white/10 text-slate-200 rounded-bl-sm',
        )}
      >
        {/* Message Header */}
        <div className="flex items-center justify-between gap-2 mb-3 pb-2 border-b border-white/10">
          <div className="flex items-center gap-2">
            {isUser ? (
              <>
                <User className="w-3.5 h-3.5 text-purple-200" />
                <span className="text-xs font-semibold text-purple-100">You</span>
              </>
            ) : (
              <>
                <div className="w-5 h-5 rounded-md bg-gradient-to-tr from-purple-500 to-indigo-500 flex items-center justify-center shadow-sm">
                  <Sparkles className="w-3 h-3 text-white" />
                </div>
                <span className="text-xs font-semibold text-white">Larua</span>
                <span className="px-1.5 py-0.5 rounded text-[10px] bg-purple-500/15 border border-purple-500/25 text-purple-200 font-medium flex items-center gap-1">
                  <Cpu className="w-2.5 h-2.5 text-purple-400" />
                  Gemini 3.8
                </span>
                {message.mode && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-purple-500/10 border border-purple-500/20 text-purple-300 font-medium">
                    {message.mode}
                  </span>
                )}
              </>
            )}
          </div>

          {message.content && (
            <div className="flex items-center gap-1 opacity-60 hover:opacity-100 transition-opacity">
              <button
                onClick={handleCopy}
                className="p-1 hover:bg-white/10 rounded transition-colors text-xs text-slate-300 hover:text-white cursor-pointer"
                title="Copy message"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>
          )}
        </div>

        {/* User Content */}
        {isUser ? (
           <div className="flex flex-col gap-2.5">
             <p className="whitespace-pre-wrap leading-relaxed text-sm">{message.content}</p>
             {message.attachments && message.attachments.length > 0 && (
               <div className="flex flex-wrap gap-2 mt-1">
                 {message.attachments.map((att, i) => (
                   att.mimeType.startsWith('image/') && att.data ? (
                     <img key={i} src={`data:${att.mimeType};base64,${att.data}`} className="max-w-[200px] max-h-[200px] object-cover rounded-lg border border-white/20 shadow" alt="attachment" />
                   ) : att.mimeType.startsWith('image/') ? (
                     <div key={i} className="flex items-center gap-2 px-3 py-1.5 bg-black/40 border border-white/20 rounded-lg text-xs text-purple-200">
                       <ImageIcon className="w-4 h-4 text-pink-300 shrink-0" />
                       <span className="truncate max-w-[180px] font-medium text-white">{att.name || 'Image'}</span>
                     </div>
                   ) : (
                     <div key={i} className="flex items-center gap-2 px-3 py-1.5 bg-black/40 border border-white/20 rounded-lg text-xs text-purple-200">
                       {att.mimeType.includes('code') || att.mimeType.includes('json') || (att.name && att.name.match(/\.(ts|tsx|js|jsx|py|json|html|css)$/i)) ? (
                         <FileCode className="w-4 h-4 text-blue-300 shrink-0" />
                       ) : (
                         <FileText className="w-4 h-4 text-purple-300 shrink-0" />
                       )}
                       <span className="truncate max-w-[180px] font-medium text-white">{att.name || 'Document'}</span>
                     </div>
                   )
                 ))}
               </div>
             )}
           </div>
        ) : (
          /* Assistant Content */
          <div className="space-y-3">
            {/* Primary Markdown Text Response */}
            <div className="markdown-body prose prose-sm max-w-none prose-invert prose-p:leading-relaxed prose-pre:bg-black/60 prose-pre:border prose-pre:border-white/10 prose-pre:rounded-xl prose-a:text-purple-400 hover:prose-a:text-purple-300 text-slate-200">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>
                {message.content}
              </ReactMarkdown>
            </div>

            {/* Google Search Grounding Citations */}
            {message.citations && message.citations.length > 0 && (
              <div className="pt-2.5 border-t border-white/10 mt-3 space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-purple-300">
                  <Globe className="w-3.5 h-3.5 text-purple-400" />
                  <span>Verified Sources:</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {message.citations.map((cite, idx) => (
                    <a
                      key={idx}
                      href={cite.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] text-slate-300 hover:text-white flex items-center gap-1.5 transition-colors"
                    >
                      <span className="truncate max-w-[200px]">{cite.title}</span>
                      <ExternalLink className="w-2.5 h-2.5 opacity-60" />
                    </a>
                  ))}
                </div>
              </div>
            )}

            {/* Subtle Autonomous Telemetry / Insights Pill (Only if cognitive or web actions exist) */}
            {(message.agentPillars || message.unifiedCognitiveCycle || message.contradictionRecord || message.webAction || message.proactiveTasks?.length) && (
              <div className="pt-2 border-t border-white/5">
                <button
                  onClick={() => setShowDetails(!showDetails)}
                  className="flex items-center justify-between w-full py-1 text-[11px] text-slate-400 hover:text-purple-300 transition-colors cursor-pointer group"
                >
                  <span className="flex items-center gap-1.5">
                    <Zap className="w-3 h-3 text-purple-400 group-hover:text-purple-300" />
                    <span className="font-medium text-slate-300 group-hover:text-purple-200">
                      Gemini 3.8 Autonomous Deliberation (6 Pillars Active)
                    </span>
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-emerald-400/80 font-mono hidden sm:inline">
                      Objective • Capability • Autonomy • Access • Proactive • Reasoning
                    </span>
                    {showDetails ? <ChevronUp className="w-3 h-3 text-slate-400" /> : <ChevronDown className="w-3 h-3 text-slate-400" />}
                  </div>
                </button>

                {showDetails && (
                  <div className="mt-2 space-y-2.5 p-3 rounded-xl bg-black/40 border border-white/10 text-xs">
                    {/* 6 Agent Pillars Grid */}
                    {message.agentPillars && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                        {/* 1. Objective */}
                        <div className="p-2 rounded-lg bg-white/5 border border-white/5 space-y-1">
                          <div className="flex items-center gap-1.5 text-purple-300 font-semibold text-[11px]">
                            <Target className="w-3.5 h-3.5 text-purple-400" />
                            <span>1. Objective</span>
                          </div>
                          <p className="text-[11px] text-slate-200 font-medium truncate">{message.agentPillars.objective.primaryGoal}</p>
                          <p className="text-[10px] text-slate-400">{message.agentPillars.objective.successCriteria[0]}</p>
                        </div>

                        {/* 2. Capability */}
                        <div className="p-2 rounded-lg bg-white/5 border border-white/5 space-y-1">
                          <div className="flex items-center gap-1.5 text-indigo-300 font-semibold text-[11px]">
                            <Wrench className="w-3.5 h-3.5 text-indigo-400" />
                            <span>2. Capability</span>
                          </div>
                          <p className="text-[11px] text-slate-200 font-medium">{message.agentPillars.capability.executionScope}</p>
                          <p className="text-[10px] text-slate-400 truncate">{message.agentPillars.capability.activeTools.slice(0, 3).join(', ')}</p>
                        </div>

                        {/* 3. Autonomy */}
                        <div className="p-2 rounded-lg bg-white/5 border border-white/5 space-y-1">
                          <div className="flex items-center gap-1.5 text-emerald-300 font-semibold text-[11px]">
                            <Bot className="w-3.5 h-3.5 text-emerald-400" />
                            <span>3. Autonomy</span>
                          </div>
                          <p className="text-[11px] text-slate-200 font-medium">Decisive Agentic Loop</p>
                          <p className="text-[10px] text-slate-400 truncate">{message.agentPillars.autonomy.decisionsExecuted[0] || 'Autonomous execution verified'}</p>
                        </div>

                        {/* 4. Access */}
                        <div className="p-2 rounded-lg bg-white/5 border border-white/5 space-y-1">
                          <div className="flex items-center gap-1.5 text-cyan-300 font-semibold text-[11px]">
                            <Globe className="w-3.5 h-3.5 text-cyan-400" />
                            <span>4. Access</span>
                          </div>
                          <p className="text-[11px] text-slate-200 font-medium">
                            {message.agentPillars.access.webGrounded ? `Web Grounded (${message.agentPillars.access.sourcesCount} Sources)` : 'Epistemic Memory & Telemetry'}
                          </p>
                          <p className="text-[10px] text-slate-400">Vault & Telemetry Synced</p>
                        </div>

                        {/* 5. Proactive Abilities */}
                        <div className="p-2 rounded-lg bg-white/5 border border-white/5 space-y-1">
                          <div className="flex items-center gap-1.5 text-amber-300 font-semibold text-[11px]">
                            <Zap className="w-3.5 h-3.5 text-amber-400" />
                            <span>5. Proactive Abilities</span>
                          </div>
                          <p className="text-[11px] text-slate-200 font-medium">Anticipatory Execution</p>
                          <p className="text-[10px] text-slate-400 truncate">{message.agentPillars.proactiveAbilities.anticipatedNeeds[0]}</p>
                        </div>

                        {/* 6. Autonomous Reasoning */}
                        <div className="p-2 rounded-lg bg-white/5 border border-white/5 space-y-1">
                          <div className="flex items-center gap-1.5 text-pink-300 font-semibold text-[11px]">
                            <Brain className="w-3.5 h-3.5 text-pink-400" />
                            <span>6. Autonomous Reasoning</span>
                          </div>
                          <p className="text-[11px] text-slate-200 font-medium">Non-Averaging Dialectics</p>
                          <p className="text-[10px] text-slate-400 truncate">{message.agentPillars.autonomousReasoning.dialecticalResolution || 'Semantic verification'}</p>
                        </div>
                      </div>
                    )}
                    {/* Web Browse / Search Action */}
                    {message.webAction && (
                      <div className="flex items-center gap-1.5 text-[11px] text-emerald-300">
                        {message.webAction.action === 'browse' ? (
                          <Compass className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Search className="w-3.5 h-3.5 text-cyan-400" />
                        )}
                        <span className="truncate">{message.webAction.url || message.webAction.query}</span>
                      </div>
                    )}

                    {/* Contradiction Kernel Protocol */}
                    {message.contradictionRecord && (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1.5 font-medium text-purple-300 text-[11px]">
                          <Scale className="w-3.5 h-3.5" />
                          <span>Protocol {message.contradictionRecord.protocol}: {message.contradictionRecord.conflictSummary}</span>
                        </div>
                        <p className="text-[10px] text-amber-300/90">{message.contradictionRecord.antiConsensusDirective}</p>
                      </div>
                    )}

                    {/* Proactive Tasks */}
                    {message.proactiveTasks && message.proactiveTasks.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-medium text-purple-300">
                          Proactive Tasks Prepared ({message.proactiveTasks.length}):
                        </div>
                        {message.proactiveTasks.map((task) => (
                          <div key={task.id} className="text-[10px] text-slate-300 flex items-center gap-1.5">
                            <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                            <span>{task.title}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Cognitive Stages Grid */}
                    {message.unifiedCognitiveCycle && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 pt-1">
                        {message.unifiedCognitiveCycle.stages.map((stage) => (
                          <div
                            key={stage.stageKey}
                            className="p-1.5 rounded bg-white/5 border border-white/5 text-[10px]"
                          >
                            <div className="flex items-center justify-between text-slate-300 font-medium">
                              <span>{stage.label}</span>
                              <span className="text-slate-500 font-mono">{stage.latencyMs}ms</span>
                            </div>
                            <p className="text-slate-400 truncate mt-0.5">{stage.details}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
