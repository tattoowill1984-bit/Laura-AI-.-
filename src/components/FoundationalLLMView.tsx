import React, { useState, useEffect } from 'react';
import {
  Cpu,
  Layers,
  Database,
  Sparkles,
  Zap,
  Play,
  RefreshCw,
  Sliders,
  CheckCircle2,
  ChevronRight,
  ShieldCheck,
  Server,
  Activity,
  GitBranch,
  Terminal,
  Search,
  BookOpen
} from 'lucide-react';
import {
  LLMArchitectureSpec,
  FoundationalRunResult,
  DataAcquisitionStage,
  TrainingStrategySpec,
  AttentionHeadMatrix,
  TransformerForwardStep
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

export function FoundationalLLMView() {
  const [activeTab, setActiveTab] = useState<'playground' | 'architecture' | 'data_strategy' | 'training_strategy'>('playground');
  const [architecture, setArchitecture] = useState<LLMArchitectureSpec | null>(null);
  const [dataStages, setDataStages] = useState<DataAcquisitionStage[]>([]);
  const [trainingSpec, setTrainingSpec] = useState<TrainingStrategySpec | null>(null);
  const [loading, setLoading] = useState(true);

  // Playground state
  const [prompt, setPrompt] = useState('If a particle enters a uniform magnetic field perpendicular to its velocity vector, what is the geometric trajectory and energy exchange?');
  const [mode, setMode] = useState<'reasoning' | 'generation' | 'understanding'>('reasoning');
  const [temperature, setTemperature] = useState(0.7);
  const [maxTokens, setMaxTokens] = useState(16);
  const [inferring, setInferring] = useState(false);
  const [runResult, setRunResult] = useState<FoundationalRunResult | null>(null);
  const [selectedHeadIdx, setSelectedHeadIdx] = useState(0);
  const [selectedStepIdx, setSelectedStepIdx] = useState<number | null>(null);

  // Architecture scaling calculator state
  const [calcParamsB, setCalcParamsB] = useState<number>(8);
  const [calcContextK, setCalcContextK] = useState<number>(128);

  useEffect(() => {
    const fetchArchitecture = async () => {
      try {
        const res = await fetch('/api/foundational/architecture', {
          credentials: 'include',
          headers: getLaruaAuthHeaders()
        });
        if (res.ok) {
          const data = await res.json();
          if (data.success) {
            setArchitecture(data.architecture);
            setDataStages(data.dataAcquisitionStages);
            setTrainingSpec(data.trainingStrategy);
          }
        }
      } catch (err) {
        console.error('Failed to load foundational architecture:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchArchitecture();
  }, []);

  const handleRunInference = async () => {
    if (!prompt.trim()) return;
    setInferring(true);
    try {
      const res = await fetch('/api/foundational/infer', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          prompt,
          temperature,
          maxTokens,
          mode
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setRunResult(data.result);
          setSelectedStepIdx(0);
        }
      }
    } catch (err) {
      console.error('Inference error:', err);
    } finally {
      setInferring(false);
    }
  };

  // Run default inference on mount once architecture loads
  useEffect(() => {
    if (!runResult && !inferring) {
      handleRunInference();
    }
  }, []);

  if (loading && !architecture) {
    return (
      <div className="flex flex-col items-center justify-center p-12 text-slate-400 space-y-3">
        <RefreshCw className="w-6 h-6 animate-spin text-cyan-400" />
        <span className="text-sm">Initializing Foundational LLM Engine...</span>
      </div>
    );
  }

  // Parameter Memory Calculations
  const calcMemoryBF16GB = Math.round(((calcParamsB * 1e9 * 2) / (1024 ** 3)) * 10) / 10;
  const calcMemoryFP8GB = Math.round(((calcParamsB * 1e9 * 1) / (1024 ** 3)) * 10) / 10;
  const calcKvCachePerUserMB = Math.round((2 * 32 * 8 * 128 * (calcContextK * 1024) * 2 / (1024 ** 2)) * 10) / 10;
  const calcChinchillaTokensT = Math.round(calcParamsB * 20 * 10) / 100; // 20 tokens per param

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-r from-cyan-950/40 via-slate-900/80 to-purple-950/40 border border-cyan-500/20 backdrop-blur-md">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="p-1.5 rounded-lg bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">
                <Cpu className="w-4 h-4" />
              </span>
              <h2 className="text-base font-bold text-white tracking-wide">
                Foundational AI Model & Transformer Architecture Engine
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-mono uppercase tracking-wider bg-cyan-500/10 text-cyan-400 border border-cyan-500/30">
                {architecture?.modelName || 'Laura-Foundation-8B'}
              </span>
            </div>
            <p className="text-xs text-slate-300 max-w-2xl leading-relaxed">
              Live reasoning runs through Larua&apos;s swappable model cascade paired with deterministic lexical &amp; sequence telemetry. Architecture specs below represent the 8.03B reference topology table.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="px-3 py-1.5 bg-black/40 border border-white/10 rounded-xl text-right">
              <div className="text-[10px] text-slate-400">Context Window</div>
              <div className="text-xs font-mono font-bold text-cyan-300">
                {(architecture?.maxContextTokens || 131072) / 1024}K Tokens
              </div>
            </div>
            <div className="px-3 py-1.5 bg-black/40 border border-white/10 rounded-xl text-right">
              <div className="text-[10px] text-slate-400">Precision</div>
              <div className="text-xs font-mono font-bold text-purple-300">
                {architecture?.quantizationPrecision || 'BF16/FP8'}
              </div>
            </div>
          </div>
        </div>

        {/* Quick Specs Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 pt-4 border-t border-white/10">
          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Parameter Class
            </span>
            <span className="text-base font-bold text-white font-mono">
              {architecture?.totalParametersFormatted || '8.03B Dense'}
            </span>
          </div>

          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Attention Topology
            </span>
            <span className="text-base font-bold text-cyan-400 font-mono">
              GQA (32 Q / 8 KV)
            </span>
          </div>

          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Hidden Dimension (d_model)
            </span>
            <span className="text-base font-bold text-purple-400 font-mono">
              {architecture?.dModel || 4096} (32 Layers)
            </span>
          </div>

          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Vocabulary Size
            </span>
            <span className="text-base font-bold text-emerald-400 font-mono">
              {architecture?.vocabSize.toLocaleString() || '128,256'}
            </span>
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-white/10 pb-2">
        {[
          { id: 'playground', label: '1. Core Functionalities Playground', icon: Play },
          { id: 'architecture', label: '2. Architecture Specs & Scaler', icon: Layers },
          { id: 'data_strategy', label: '3. Data Acquisition Strategy', icon: Database },
          { id: 'training_strategy', label: '4. Initial Training & Alignment', icon: Activity }
        ].map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as any)}
              className={`flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                isActive
                  ? 'bg-cyan-600 text-white shadow-md shadow-cyan-600/20'
                  : 'bg-white/5 text-slate-400 hover:text-white hover:bg-white/10'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* ========================================================================= */}
      {/* TAB 1: CORE FUNCTIONALITIES PLAYGROUND */}
      {/* ========================================================================= */}
      {activeTab === 'playground' && (
        <div className="space-y-6">
          {/* Controls Bar */}
          <div className="p-4 rounded-xl bg-slate-900/70 border border-white/10 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sliders className="w-4 h-4 text-cyan-400" />
                <span className="text-xs font-bold text-white uppercase tracking-wider">
                  Transformer Forward Pass Configuration
                </span>
              </div>

              {/* Mode Selection */}
              <div className="flex items-center gap-1 bg-black/40 p-1 rounded-lg border border-white/10">
                {[
                  { id: 'reasoning', label: 'Step-by-Step Reasoning' },
                  { id: 'generation', label: 'Autoregressive Generation' },
                  { id: 'understanding', label: 'Semantic Representation' }
                ].map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setMode(m.id as any)}
                    className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer ${
                      mode === m.id
                        ? 'bg-cyan-600 text-white shadow-sm'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Prompt Input */}
            <div className="space-y-1.5">
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={2}
                placeholder="Enter prompt for transformer inference (text generation, understanding, or reasoning)..."
                className="w-full bg-black/40 text-xs text-slate-100 placeholder-slate-500 p-3 rounded-lg border border-white/10 focus:outline-none focus:border-cyan-500/50"
              />
            </div>

            {/* Hyperparameters & Run Button */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-4 text-xs text-slate-300">
                <div className="flex items-center gap-2">
                  <span className="text-slate-400">Temperature:</span>
                  <input
                    type="range"
                    min="0.1"
                    max="1.2"
                    step="0.1"
                    value={temperature}
                    onChange={(e) => setTemperature(parseFloat(e.target.value))}
                    className="w-20 accent-cyan-500 cursor-pointer"
                  />
                  <span className="font-mono text-cyan-300 w-6">{temperature}</span>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-slate-400">Max Tokens:</span>
                  <input
                    type="range"
                    min="8"
                    max="32"
                    step="4"
                    value={maxTokens}
                    onChange={(e) => setMaxTokens(parseInt(e.target.value))}
                    className="w-16 accent-cyan-500 cursor-pointer"
                  />
                  <span className="font-mono text-cyan-300 w-6">{maxTokens}</span>
                </div>
              </div>

              <button
                type="button"
                onClick={handleRunInference}
                disabled={inferring}
                className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white text-xs font-bold rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 shadow-sm"
              >
                {inferring ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Computing Forward Pass...</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    <span>Execute Inference</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Inference Results Section */}
          {runResult && (
            <div className="space-y-4">
              {/* Generated Text & Reasoning Trace */}
              <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-cyan-300 uppercase tracking-wider flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Generated Output ({runResult.executionTimeMs}ms)</span>
                  </span>
                  <div className="flex items-center gap-2 text-[11px] text-slate-400 font-mono">
                    <span>Avg Entropy: <strong className="text-emerald-400">{runResult.avgEntropy}</strong></span>
                    <span>Tokens: <strong className="text-purple-400">{runResult.tokensGenerated}</strong></span>
                  </div>
                </div>

                <p className="text-xs sm:text-sm text-slate-100 font-sans leading-relaxed bg-black/40 p-3.5 rounded-lg border border-white/5">
                  {runResult.generatedText}
                </p>

                {/* Reasoning Chain-of-Thought Trace */}
                {runResult.reasoningTrace && runResult.reasoningTrace.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-white/5">
                    <span className="text-[11px] font-semibold text-purple-300 uppercase tracking-wider block">
                      Internal Chain-of-Thought Reasoning Trajectory:
                    </span>
                    <div className="space-y-1 font-mono text-[11px] text-slate-300 bg-purple-950/20 p-3 rounded-lg border border-purple-500/20">
                      {runResult.reasoningTrace.map((trace, tIdx) => (
                        <div key={tIdx} className="flex items-start gap-2">
                          <span className="text-purple-400 shrink-0 font-bold">›</span>
                          <span>{trace}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Token-by-Token Autoregressive Prediction Inspection */}
              <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
                    <Terminal className="w-3.5 h-3.5 text-cyan-400" />
                    <span>Deterministic Sequence &amp; Lexical Step Viewer</span>
                  </span>
                  <span className="text-[11px] text-slate-400">
                    Inspect deterministic token distribution and normalized lexical telemetry
                  </span>
                </div>

                {/* Token Timeline */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-2 scrollbar-thin">
                  {runResult.forwardSteps.map((step, idx) => {
                    const isSelected = selectedStepIdx === idx;
                    return (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setSelectedStepIdx(idx)}
                        className={`px-2.5 py-1.5 rounded-lg text-xs font-mono shrink-0 transition-all cursor-pointer flex flex-col items-center border ${
                          isSelected
                            ? 'bg-cyan-600 text-white border-cyan-400 shadow-md'
                            : 'bg-white/5 text-slate-300 hover:bg-white/10 border-white/5'
                        }`}
                      >
                        <span className="font-bold">{step.predictedToken}</span>
                        <span className="text-[9px] opacity-75 font-sans">
                          p={(step.probability * 100).toFixed(0)}%
                        </span>
                      </button>
                    );
                  })}
                </div>

                {/* Selected Step Logits Breakdown */}
                {selectedStepIdx !== null && runResult.forwardSteps[selectedStepIdx] && (
                  <div className="p-3 bg-black/40 rounded-lg border border-white/5 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                    <div className="space-y-1.5">
                      <span className="text-[11px] font-semibold text-slate-300 block">
                        Top Candidate Tokens (Step #{runResult.forwardSteps[selectedStepIdx].step})
                      </span>
                      <div className="space-y-1">
                        {runResult.forwardSteps[selectedStepIdx].topCandidates.map((cand, cIdx) => (
                          <div
                            key={cIdx}
                            className="flex items-center justify-between p-1.5 rounded bg-white/5 text-[11px] font-mono"
                          >
                            <div className="flex items-center gap-2">
                              <span className="text-slate-500 font-bold">#{cand.rank}</span>
                              <span className="text-white font-semibold">"{cand.token}"</span>
                              <span className="text-[10px] text-slate-400">ID: {cand.tokenId}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-cyan-300">Logit: {cand.logit.toFixed(1)}</span>
                              <span className="text-emerald-400 font-bold">
                                {(cand.prob * 100).toFixed(1)}%
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <span className="text-[11px] font-semibold text-slate-300 block">
                        Deterministic Lexical &amp; Sequence Profile
                      </span>
                      <div className="space-y-1">
                        {runResult.forwardSteps[selectedStepIdx].layerActivations.map((layer, lIdx) => (
                          <div
                            key={lIdx}
                            className="flex items-center justify-between p-1.5 rounded bg-white/5 text-[11px] font-mono"
                          >
                            <span className="text-slate-400">Layer {layer.layer}</span>
                            <span className="text-purple-300">RMS: {layer.rmsNormMean.toFixed(2)}</span>
                            <span className="text-cyan-300">Sparsity: {(layer.attentionSparsity * 100).toFixed(0)}%</span>
                            <span className="text-amber-300">SwiGLU Peak: {layer.swigluPeak.toFixed(1)}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Multi-Head Attention Matrix Visualizer */}
              {runResult.attentionHeads && runResult.attentionHeads.length > 0 && (
                <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <span className="text-xs font-bold text-white uppercase tracking-wider flex items-center gap-1.5">
                      <Layers className="w-3.5 h-3.5 text-purple-400" />
                      <span>Multi-Head Self-Attention Matrix Visualizer</span>
                    </span>

                    {/* Head Selector */}
                    <div className="flex items-center gap-1 overflow-x-auto pb-1">
                      {runResult.attentionHeads.map((head, hIdx) => (
                        <button
                          key={hIdx}
                          type="button"
                          onClick={() => setSelectedHeadIdx(hIdx)}
                          className={`px-2.5 py-1 rounded text-[11px] font-medium transition-colors cursor-pointer shrink-0 ${
                            selectedHeadIdx === hIdx
                              ? 'bg-purple-600 text-white shadow-sm'
                              : 'bg-white/5 text-slate-400 hover:text-white'
                          }`}
                        >
                          {head.headName.split(':')[0]}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Head Description */}
                  <div className="p-2.5 bg-purple-950/30 rounded-lg border border-purple-500/20 text-xs">
                    <span className="font-semibold text-purple-300">
                      {runResult.attentionHeads[selectedHeadIdx].headName}:
                    </span>{' '}
                    <span className="text-slate-300">
                      {runResult.attentionHeads[selectedHeadIdx].specialization}
                    </span>
                  </div>

                  {/* Attention Heatmap Grid */}
                  <div className="overflow-x-auto p-3 bg-black/50 rounded-lg border border-white/5">
                    <div className="text-[10px] text-slate-400 mb-2 font-mono">
                      Query Token (Row) attending to Key Token (Column)
                    </div>
                    <table className="border-collapse text-[10px] font-mono">
                      <thead>
                        <tr>
                          <th className="p-1 text-slate-500 text-left">Q \ K</th>
                          {runResult.attentionHeads[selectedHeadIdx].tokens.map((token, colIdx) => (
                            <th key={colIdx} className="p-1 text-slate-400 text-center max-w-[60px] truncate">
                              {token}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {runResult.attentionHeads[selectedHeadIdx].weights.map((row, rowIdx) => (
                          <tr key={rowIdx}>
                            <td className="p-1 text-slate-400 font-semibold pr-2 max-w-[60px] truncate">
                              {runResult.attentionHeads[selectedHeadIdx].tokens[rowIdx]}
                            </td>
                            {row.map((val, colIdx) => {
                              const opacity = Math.min(1, Math.max(0.08, val));
                              return (
                                <td
                                  key={colIdx}
                                  className="p-1 text-center"
                                  title={`Attention weight: ${val}`}
                                >
                                  <div
                                    className="w-7 h-6 rounded flex items-center justify-center text-[9px] font-bold text-white transition-all"
                                    style={{
                                      backgroundColor: `rgba(168, 85, 247, ${opacity})`
                                    }}
                                  >
                                    {val > 0.05 ? val.toFixed(2) : ''}
                                  </div>
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: ARCHITECTURAL SPECIFICATION & SCALER */}
      {/* ========================================================================= */}
      {activeTab === 'architecture' && (
        <div className="space-y-6">
          {/* Key Components Architectural Table */}
          <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-4">
            <h3 className="text-sm font-bold text-white tracking-wide flex items-center gap-2">
              <Layers className="w-4 h-4 text-cyan-400" />
              <span>Decoder-Only Transformer Block Specification</span>
            </h3>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div className="p-3.5 bg-black/40 rounded-xl border border-white/5 space-y-2">
                <span className="font-bold text-cyan-300 block">1. Tokenization & Positional Encoding</span>
                <ul className="list-disc pl-4 space-y-1 text-slate-300 leading-relaxed">
                  <li><strong>Tokenizer</strong>: Byte-Pair Encoding (BPE) with 128,256 subword vocabulary.</li>
                  <li><strong>Positional Encoding</strong>: Rotary Position Embeddings (RoPE) with YaRN context extension (theta_base = 500,000).</li>
                  <li><strong>No Absolute Positional Bias</strong>: Allows seamless zero-shot context scaling up to 128K tokens.</li>
                </ul>
              </div>

              <div className="p-3.5 bg-black/40 rounded-xl border border-white/5 space-y-2">
                <span className="font-bold text-purple-300 block">2. Grouped-Query Attention (GQA)</span>
                <ul className="list-disc pl-4 space-y-1 text-slate-300 leading-relaxed">
                  <li><strong>Query Heads (H_Q)</strong>: 32 heads (d_head = 128).</li>
                  <li><strong>Key-Value Heads (H_KV)</strong>: 8 heads (4:1 compression ratio).</li>
                  <li><strong>KV-Cache Efficiency</strong>: Reduces inference memory footprint by 75% compared to Multi-Head Attention (MHA).</li>
                </ul>
              </div>

              <div className="p-3.5 bg-black/40 rounded-xl border border-white/5 space-y-2">
                <span className="font-bold text-emerald-300 block">3. Feed-Forward SwiGLU Network</span>
                <ul className="list-disc pl-4 space-y-1 text-slate-300 leading-relaxed">
                  <li><strong>Activation</strong>: Swish-Gated Linear Unit SwiGLU(x) = (xW_1 * swish(xW_2))W_3.</li>
                  <li><strong>Intermediate Dimension</strong>: d_ffn = 14,336 (~3.5 * d_model).</li>
                  <li><strong>Expressive Capacity</strong>: Higher non-linear expressiveness per FLOP than standard GeLU MLPs.</li>
                </ul>
              </div>

              <div className="p-3.5 bg-black/40 rounded-xl border border-white/5 space-y-2">
                <span className="font-bold text-amber-300 block">4. Pre-RMSNorm Normalization</span>
                <ul className="list-disc pl-4 space-y-1 text-slate-300 leading-relaxed">
                  <li><strong>Root Mean Square Layer Normalization</strong> applied before each attention and FFN sub-layer.</li>
                  <li><strong>Residual Accumulation</strong>: Unscaled residual stream maintains constant gradient highway through 32 layers.</li>
                  <li><strong>Weight Initialization</strong>: Scaled by 1 / sqrt(2 * n_layers) for deep residual stability.</li>
                </ul>
              </div>
            </div>
          </div>

          {/* Interactive Hardware & Parameter Scaling Calculator */}
          <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-4">
            <h3 className="text-sm font-bold text-white tracking-wide flex items-center gap-2">
              <Cpu className="w-4 h-4 text-cyan-400" />
              <span>Interactive Model Parameter & Compute Scaler</span>
            </h3>
            <p className="text-xs text-slate-400">
              Adjust parameters and context length to dynamically compute inference VRAM footprint, KV-cache requirements, and Chinchilla training token budgets.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
              <div className="space-y-1.5">
                <div className="flex justify-between text-xs text-slate-300">
                  <span>Parameter Count:</span>
                  <span className="font-mono font-bold text-cyan-400">{calcParamsB} Billion Parameters</span>
                </div>
                <input
                  type="range"
                  min="1"
                  max="70"
                  step="1"
                  value={calcParamsB}
                  onChange={(e) => setCalcParamsB(parseInt(e.target.value))}
                  className="w-full accent-cyan-500 cursor-pointer"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex justify-between text-xs text-slate-300">
                  <span>Context Window:</span>
                  <span className="font-mono font-bold text-purple-400">{calcContextK}K Tokens</span>
                </div>
                <input
                  type="range"
                  min="8"
                  max="256"
                  step="8"
                  value={calcContextK}
                  onChange={(e) => setCalcContextK(parseInt(e.target.value))}
                  className="w-full accent-purple-500 cursor-pointer"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-white/5">
              <div className="p-3 bg-black/40 rounded-lg border border-white/5">
                <span className="text-[10px] text-slate-400 uppercase font-semibold block">Model VRAM (BF16)</span>
                <span className="text-base font-bold text-white font-mono">{calcMemoryBF16GB} GB</span>
              </div>
              <div className="p-3 bg-black/40 rounded-lg border border-white/5">
                <span className="text-[10px] text-slate-400 uppercase font-semibold block">Model VRAM (FP8)</span>
                <span className="text-base font-bold text-cyan-400 font-mono">{calcMemoryFP8GB} GB</span>
              </div>
              <div className="p-3 bg-black/40 rounded-lg border border-white/5">
                <span className="text-[10px] text-slate-400 uppercase font-semibold block">KV Cache / User</span>
                <span className="text-base font-bold text-purple-400 font-mono">{calcKvCachePerUserMB} MB</span>
              </div>
              <div className="p-3 bg-black/40 rounded-lg border border-white/5">
                <span className="text-[10px] text-slate-400 uppercase font-semibold block">Chinchilla Tokens</span>
                <span className="text-base font-bold text-emerald-400 font-mono">{calcChinchillaTokensT}T Tokens</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: DATA ACQUISITION STRATEGY */}
      {/* ========================================================================= */}
      {activeTab === 'data_strategy' && (
        <div className="space-y-6">
          <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-2">
            <h3 className="text-sm font-bold text-white tracking-wide flex items-center gap-2">
              <Database className="w-4 h-4 text-emerald-400" />
              <span>Comprehensive Data Acquisition & Corpus Refinement Pipeline</span>
            </h3>
            <p className="text-xs text-slate-300 leading-relaxed">
              Achieving high-density reasoning without hallucination demands a multi-phase curation curriculum: from multi-stage web filtering and exact deduplication to sandboxed code execution verification.
            </p>
          </div>

          <div className="space-y-4">
            {dataStages.map((stage) => (
              <div
                key={stage.stageId}
                className="p-4 rounded-xl bg-slate-900/60 border border-white/10 space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-white/5 pb-2">
                  <div>
                    <h4 className="text-sm font-bold text-white">{stage.stageName}</h4>
                    <p className="text-xs text-slate-400 mt-0.5">{stage.description}</p>
                  </div>
                  <span className="px-2.5 py-1 rounded-full text-xs font-mono font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 shrink-0">
                    {stage.targetTokens}
                  </span>
                </div>

                {/* Sources Breakdown */}
                <div className="space-y-1.5">
                  <span className="text-[11px] font-semibold text-slate-300 uppercase tracking-wider block">
                    Source Composition & Ingestion Targets:
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {stage.sources.map((src, idx) => (
                      <div key={idx} className="p-2.5 bg-black/40 rounded-lg border border-white/5 text-xs">
                        <div className="flex justify-between items-center">
                          <span className="font-semibold text-white">{src.name}</span>
                          <span className="font-mono text-cyan-400 font-bold">{src.percentage}%</span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-1">{src.domain}</div>
                        <div className="text-[10px] text-slate-500 mt-1">Filter: {src.qualityFilter}</div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Filtering Heuristics */}
                <div className="space-y-1 text-xs">
                  <span className="text-[11px] font-semibold text-slate-300 uppercase tracking-wider block">
                    Filtration & Quality Guardrails:
                  </span>
                  <ul className="list-disc pl-4 space-y-1 text-slate-300">
                    {stage.filteringStrategy.map((rule, rIdx) => (
                      <li key={rIdx}>{rule}</li>
                    ))}
                  </ul>
                </div>

                {/* Deduplication & Safety Badges */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-white/5 text-xs">
                  <div className="p-2 bg-white/5 rounded-lg">
                    <strong className="text-cyan-300 block text-[11px]">Deduplication Strategy:</strong>
                    <span className="text-slate-300 text-[11px]">{stage.deduplicationMethod}</span>
                  </div>
                  <div className="p-2 bg-white/5 rounded-lg">
                    <strong className="text-emerald-300 block text-[11px]">Safety & Licensing Scrubbing:</strong>
                    <span className="text-slate-300 text-[11px]">{stage.safetyAndLicensing}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: INITIAL TRAINING STRATEGY & ALIGNMENT */}
      {/* ========================================================================= */}
      {activeTab === 'training_strategy' && trainingSpec && (
        <div className="space-y-6">
          {/* Pre-Training Objectives */}
          <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
            <h3 className="text-sm font-bold text-white tracking-wide flex items-center gap-2">
              <Activity className="w-4 h-4 text-purple-400" />
              <span>Pre-Training Objective & Hyperparameter Schedule</span>
            </h3>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div className="p-3 bg-black/40 rounded-lg border border-white/5 space-y-1.5">
                <span className="text-[11px] font-semibold text-purple-300 block">Training Objective</span>
                <p className="text-slate-200">{trainingSpec.pretraining.objective}</p>
                <div className="pt-2 text-[11px] text-slate-400">
                  Total Tokens: <strong className="text-white">{trainingSpec.pretraining.totalTrainingTokens}</strong>
                </div>
                <div className="text-[11px] text-slate-400">
                  Global Batch Size: <strong className="text-white">{trainingSpec.pretraining.tokensPerBatch}</strong>
                </div>
              </div>

              <div className="p-3 bg-black/40 rounded-lg border border-white/5 space-y-1.5">
                <span className="text-[11px] font-semibold text-cyan-300 block">Optimizer & Precision</span>
                <p className="text-slate-200">{trainingSpec.pretraining.optimizer}</p>
                <div className="pt-2 text-[11px] text-slate-400">
                  Peak Learning Rate: <strong className="text-white">{trainingSpec.pretraining.learningRate.peak}</strong> ({trainingSpec.pretraining.learningRate.warmupSteps} warmup steps)
                </div>
                <div className="text-[11px] text-slate-400">
                  Precision: <strong className="text-white">{trainingSpec.pretraining.precision}</strong>
                </div>
              </div>
            </div>
          </div>

          {/* Distributed Parallelism Infrastructure */}
          <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
            <h3 className="text-sm font-bold text-white tracking-wide flex items-center gap-2">
              <Server className="w-4 h-4 text-cyan-400" />
              <span>3D Distributed Parallelism & Cluster Topology</span>
            </h3>

            <div className="p-3 bg-black/40 rounded-lg border border-white/5 text-xs space-y-2">
              <div className="flex justify-between items-center">
                <span className="font-semibold text-white">{trainingSpec.distributedHardware.clusterTopology}</span>
                <span className="px-2 py-0.5 rounded bg-cyan-500/10 text-cyan-300 border border-cyan-500/30 font-mono">
                  MFU: {trainingSpec.distributedHardware.mfuEfficiencyPercentage}%
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2">
                <div className="p-2 bg-white/5 rounded">
                  <span className="text-[10px] text-slate-400 block">Tensor Parallel</span>
                  <span className="font-mono font-bold text-white">TP = {trainingSpec.distributedHardware.parallelismScheme.tensorParallel}</span>
                </div>
                <div className="p-2 bg-white/5 rounded">
                  <span className="text-[10px] text-slate-400 block">Pipeline Parallel</span>
                  <span className="font-mono font-bold text-white">PP = {trainingSpec.distributedHardware.parallelismScheme.pipelineParallel}</span>
                </div>
                <div className="p-2 bg-white/5 rounded">
                  <span className="text-[10px] text-slate-400 block">Context Parallel</span>
                  <span className="font-mono font-bold text-white">CP = {trainingSpec.distributedHardware.parallelismScheme.contextParallel}</span>
                </div>
                <div className="p-2 bg-white/5 rounded">
                  <span className="text-[10px] text-slate-400 block">Data Sharding</span>
                  <span className="font-mono font-bold text-white">ZeRO-3 FSDP</span>
                </div>
              </div>
            </div>
          </div>

          {/* Post-Training Alignment (SFT + DPO + Reasoning Scaling) */}
          <div className="p-4 rounded-xl bg-slate-900/80 border border-white/10 space-y-3">
            <h3 className="text-sm font-bold text-white tracking-wide flex items-center gap-2">
              <GitBranch className="w-4 h-4 text-emerald-400" />
              <span>Post-Training Alignment & Test-Time Reasoning Scaling</span>
            </h3>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="p-3 bg-black/40 rounded-lg border border-white/5 space-y-1">
                <span className="font-bold text-emerald-300 block">1. Supervised Fine-Tuning (SFT)</span>
                <p className="text-slate-300 text-[11px] leading-relaxed">
                  {trainingSpec.alignmentPipeline.sft.datasetDescription} ({trainingSpec.alignmentPipeline.sft.tokenCount}) across {trainingSpec.alignmentPipeline.sft.epochs} epochs.
                </p>
              </div>

              <div className="p-3 bg-black/40 rounded-lg border border-white/5 space-y-1">
                <span className="font-bold text-purple-300 block">2. Direct Preference Optimization</span>
                <p className="text-slate-300 text-[11px] leading-relaxed">
                  {trainingSpec.alignmentPipeline.preferenceOptimization.rewardModel} with {trainingSpec.alignmentPipeline.preferenceOptimization.selfCorrectionCycles} iterative cycles.
                </p>
              </div>

              <div className="p-3 bg-black/40 rounded-lg border border-white/5 space-y-1">
                <span className="font-bold text-cyan-300 block">3. Test-Time Compute Scaling</span>
                <p className="text-slate-300 text-[11px] leading-relaxed">
                  {trainingSpec.alignmentPipeline.reasoningReinforcement.testTimeComputeScaling} using step-level process reward models (PRMs).
                </p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
