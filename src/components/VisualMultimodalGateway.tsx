import React, { useState } from 'react';
import {
  Eye,
  Video,
  Image as ImageIcon,
  Layers,
  Sparkles,
  ShieldCheck,
  Search,
  ArrowRight,
  RefreshCw,
  FileText,
  AlertCircle,
  CheckCircle2,
  Clock,
  Globe,
  Sliders,
  Maximize2,
  Cpu,
  BarChart2,
  ListFilter,
  Play
} from 'lucide-react';
import {
  ImageAnalysisResult,
  VideoAnalysisResult,
  PageMediaAnalysisResult
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

const SAMPLE_IMAGES = [
  {
    label: 'NASA Web Image (Earth Observation)',
    url: 'https://images-assets.nasa.gov/image/PIA12348/PIA12348~thumb.jpg',
    prompt: 'Identify geographical features, cloud patterns, and atmospheric elements.'
  },
  {
    label: 'Wikipedia Diagram (Neural Network)',
    url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/e/e4/Artificial_neural_network_neural_network_architecture.svg/500px-Artificial_neural_network_neural_network_architecture.svg.png',
    prompt: 'Extract layer topology, node connections, and mathematical representation.'
  },
  {
    label: 'Wikimedia Tech Chart',
    url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/1/1b/Moore%27s_Law_Transistor_Count_1970-2020.png/640px-Moore%27s_Law_Transistor_Count_1970-2020.png',
    prompt: 'Analyze data trends, axes, transistor growth trajectory, and key milestones.'
  }
];

const SAMPLE_VIDEOS = [
  {
    label: 'Wikimedia Big Buck Bunny MP4',
    url: 'https://upload.wikimedia.org/wikipedia/commons/transcoded/f/f1/Big_Buck_Bunny_3D_wide.ogv/Big_Buck_Bunny_3D_wide.ogv.360p.vp9.webm',
    prompt: 'Analyze character animation, motion dynamics, lighting, and key actions.'
  },
  {
    label: 'Wikipedia WebM Demo',
    url: 'https://upload.wikimedia.org/wikipedia/commons/c/c0/Big_Buck_Bunny_4K_60fps_real_nature_clip.webm',
    prompt: 'Inspect frame transitions, object tracking, and scene composition.'
  }
];

const SAMPLE_PAGES = [
  {
    label: 'Wikipedia: Artificial General Intelligence',
    url: 'https://en.wikipedia.org/wiki/Artificial_general_intelligence'
  },
  {
    label: 'Wikipedia: Deep learning',
    url: 'https://en.wikipedia.org/wiki/Deep_learning'
  }
];

export function VisualMultimodalGateway() {
  const [activeSubTab, setActiveSubTab] = useState<'image' | 'video' | 'page_media'>('image');

  // Image state
  const [imageUrl, setImageUrl] = useState(SAMPLE_IMAGES[0].url);
  const [imagePrompt, setImagePrompt] = useState(SAMPLE_IMAGES[0].prompt);
  const [isAnalyzingImage, setIsAnalyzingImage] = useState(false);
  const [imageResult, setImageResult] = useState<ImageAnalysisResult | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);

  // Video state
  const [videoUrl, setVideoUrl] = useState(SAMPLE_VIDEOS[0].url);
  const [videoPrompt, setVideoPrompt] = useState(SAMPLE_VIDEOS[0].prompt);
  const [isAnalyzingVideo, setIsAnalyzingVideo] = useState(false);
  const [videoResult, setVideoResult] = useState<VideoAnalysisResult | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);

  // Page Media state
  const [pageUrl, setPageUrl] = useState(SAMPLE_PAGES[0].url);
  const [mediaTypeFilter, setMediaTypeFilter] = useState<'all' | 'images' | 'videos'>('all');
  const [isAnalyzingPage, setIsAnalyzingPage] = useState(false);
  const [pageResult, setPageResult] = useState<PageMediaAnalysisResult | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);

  // Handlers
  const handleAnalyzeImage = async (overrideUrl?: string, overridePrompt?: string) => {
    const targetUrl = (overrideUrl || imageUrl).trim();
    if (!targetUrl) return;

    setIsAnalyzingImage(true);
    setImageError(null);
    setImageResult(null);

    try {
      const res = await fetch('/api/web/visual-image', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          imageUrl: targetUrl,
          customPrompt: (overridePrompt || imagePrompt).trim() || undefined
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setImageError(data.error || 'Visual image analysis failed');
      } else {
        setImageResult(data);
      }
    } catch (err: any) {
      setImageError(err?.message || 'Network request failed');
    } finally {
      setIsAnalyzingImage(false);
    }
  };

  const handleAnalyzeVideo = async (overrideUrl?: string, overridePrompt?: string) => {
    const targetUrl = (overrideUrl || videoUrl).trim();
    if (!targetUrl) return;

    setIsAnalyzingVideo(true);
    setVideoError(null);
    setVideoResult(null);

    try {
      const res = await fetch('/api/web/visual-video', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          videoUrl: targetUrl,
          customPrompt: (overridePrompt || videoPrompt).trim() || undefined
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setVideoError(data.error || 'Video analysis failed');
      } else {
        setVideoResult(data);
      }
    } catch (err: any) {
      setVideoError(err?.message || 'Network request failed');
    } finally {
      setIsAnalyzingVideo(false);
    }
  };

  const handleAnalyzePageMedia = async (overrideUrl?: string) => {
    const targetUrl = (overrideUrl || pageUrl).trim();
    if (!targetUrl) return;

    setIsAnalyzingPage(true);
    setPageError(null);
    setPageResult(null);

    try {
      const res = await fetch('/api/web/visual-page-media', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          pageUrl: targetUrl,
          mediaType: mediaTypeFilter,
          maxItems: 4
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setPageError(data.error || 'Page media extraction failed');
      } else {
        setPageResult(data);
      }
    } catch (err: any) {
      setPageError(err?.message || 'Network request failed');
    } finally {
      setIsAnalyzingPage(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-6 backdrop-blur-md shadow-xl relative overflow-hidden">
        <div className="absolute top-0 right-0 p-8 opacity-10 pointer-events-none">
          <Eye className="w-48 h-48 text-cyan-400" />
        </div>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 relative z-10">
          <div>
            <div className="flex items-center gap-2 text-cyan-400 text-xs font-mono uppercase tracking-wider mb-2">
              <Sparkles className="w-4 h-4 animate-pulse" />
              Advanced Visual & Multimodal Media Suite
            </div>
            <h2 className="text-2xl font-bold text-slate-100 flex items-center gap-3">
              Internet Visual Perception Engine
            </h2>
            <p className="text-slate-400 text-sm mt-1 max-w-2xl">
              Autonomous visual inspection for internet images, temporal video streams, and web page visual assets powered by Gemini 3.8 Flash multimodal reasoning.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <div className="px-3 py-1.5 rounded-lg bg-cyan-950/60 border border-cyan-800/50 text-cyan-300 text-xs font-mono flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              SSRF Protection Active
            </div>
            <div className="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 text-xs font-mono flex items-center gap-2">
              <Cpu className="w-4 h-4 text-cyan-400" />
              Gemini 3.8 Flash Vision
            </div>
          </div>
        </div>

        {/* Sub-tabs navigation */}
        <div className="flex flex-wrap gap-2 mt-6 pt-4 border-t border-slate-800/80">
          <button
            onClick={() => setActiveSubTab('image')}
            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all ${
              activeSubTab === 'image'
                ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 shadow-lg shadow-cyan-950/50'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <ImageIcon className="w-4 h-4" />
            Internet Image Inspection
          </button>
          <button
            onClick={() => setActiveSubTab('video')}
            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all ${
              activeSubTab === 'video'
                ? 'bg-purple-500/20 text-purple-300 border border-purple-500/40 shadow-lg shadow-purple-950/50'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <Video className="w-4 h-4" />
            Temporal Video Perception
          </button>
          <button
            onClick={() => setActiveSubTab('page_media')}
            className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium transition-all ${
              activeSubTab === 'page_media'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shadow-lg shadow-emerald-950/50'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
            }`}
          >
            <Layers className="w-4 h-4" />
            Web Page Visual Extractor
          </button>
        </div>
      </div>

      {/* SUB-TAB 1: INTERNET IMAGE INSPECTION */}
      {activeSubTab === 'image' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Controls & Input Panel */}
          <div className="lg:col-span-5 space-y-4">
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 backdrop-blur-md space-y-4">
              <h3 className="text-base font-semibold text-slate-200 flex items-center gap-2">
                <ImageIcon className="w-5 h-5 text-cyan-400" />
                Image Media Input
              </h3>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-mono uppercase text-slate-400 mb-1">
                    Internet Image URL
                  </label>
                  <div className="relative">
                    <input
                      type="url"
                      value={imageUrl}
                      onChange={(e) => setImageUrl(e.target.value)}
                      placeholder="https://example.com/image.jpg"
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200 placeholder-slate-600 focus:outline-none focus:border-cyan-500/50 focus:ring-1 focus:ring-cyan-500/50 font-mono"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-mono uppercase text-slate-400 mb-1">
                    Visual Perception Prompt
                  </label>
                  <textarea
                    rows={2}
                    value={imagePrompt}
                    onChange={(e) => setImagePrompt(e.target.value)}
                    placeholder="Describe specific visual elements to analyze..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200 placeholder-slate-600 focus:outline-none focus:border-cyan-500/50 focus:ring-1 focus:ring-cyan-500/50"
                  />
                </div>

                <button
                  onClick={() => handleAnalyzeImage()}
                  disabled={isAnalyzingImage || !imageUrl.trim()}
                  className="w-full py-2.5 px-4 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-slate-950 font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-cyan-950/50 transition-all"
                >
                  {isAnalyzingImage ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Analyzing Multimodal Image...
                    </>
                  ) : (
                    <>
                      <Eye className="w-4 h-4" />
                      Inspect Internet Image
                    </>
                  )}
                </button>
              </div>

              {/* Curated Sample Images */}
              <div className="pt-3 border-t border-slate-800/80">
                <div className="text-xs font-mono uppercase text-slate-400 mb-2">
                  Sample Internet Images
                </div>
                <div className="space-y-1.5">
                  {SAMPLE_IMAGES.map((sample, idx) => (
                    <button
                      key={idx}
                      onClick={() => {
                        setImageUrl(sample.url);
                        setImagePrompt(sample.prompt);
                        handleAnalyzeImage(sample.url, sample.prompt);
                      }}
                      className="w-full text-left px-3 py-2 rounded-lg bg-slate-950 hover:bg-slate-800/80 border border-slate-800/60 transition-all flex items-center justify-between group"
                    >
                      <span className="text-xs text-slate-300 font-medium truncate group-hover:text-cyan-300">
                        {sample.label}
                      </span>
                      <ArrowRight className="w-3.5 h-3.5 text-slate-500 group-hover:text-cyan-400 group-hover:translate-x-0.5 transition-all" />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Live Image Preview */}
            {imageUrl && (
              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4 backdrop-blur-md">
                <div className="text-xs font-mono uppercase text-slate-400 mb-2 flex items-center justify-between">
                  <span>Target Image Preview</span>
                  <span className="text-slate-500 text-[10px]">Direct Stream</span>
                </div>
                <div className="relative rounded-xl overflow-hidden bg-slate-950 border border-slate-800 max-h-64 flex items-center justify-center">
                  <img
                    src={imageUrl}
                    alt="Target preview"
                    className="max-h-60 w-auto object-contain"
                    onError={(e) => {
                      (e.target as HTMLElement).style.display = 'none';
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Results Panel */}
          <div className="lg:col-span-7">
            {isAnalyzingImage && (
              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-12 text-center flex flex-col items-center justify-center gap-4">
                <div className="relative">
                  <div className="w-16 h-16 rounded-full border-4 border-cyan-500/20 border-t-cyan-400 animate-spin" />
                  <Eye className="w-8 h-8 text-cyan-400 absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2" />
                </div>
                <div>
                  <h4 className="text-slate-200 font-semibold text-lg">Executing Multimodal Vision Inspection</h4>
                  <p className="text-slate-400 text-sm mt-1">Downloading media safely, extracting OCR text, and processing visual features via Gemini 3.8 Flash...</p>
                </div>
              </div>
            )}

            {imageError && (
              <div className="bg-rose-950/30 border border-rose-800/50 rounded-2xl p-5 text-rose-300 text-sm flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-rose-200">Image Perception Interrupted</div>
                  <div className="mt-1 text-rose-300/80">{imageError}</div>
                </div>
              </div>
            )}

            {!isAnalyzingImage && !imageResult && !imageError && (
              <div className="bg-slate-900/50 border border-dashed border-slate-800 rounded-2xl p-12 text-center text-slate-500 flex flex-col items-center justify-center gap-3">
                <Eye className="w-12 h-12 text-slate-700" />
                <p className="text-sm">Select a sample image or enter a target URL to trigger autonomous visual inspection.</p>
              </div>
            )}

            {imageResult && (
              <div className="space-y-4">
                {/* Visual Overview Card */}
                <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 backdrop-blur-md space-y-4">
                  <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                      <span className="font-semibold text-slate-200 text-base">Multimodal Perception Output</span>
                    </div>
                    <div className="flex items-center gap-3 font-mono text-xs text-slate-400">
                      <span>{(imageResult.sizeBytes / 1024).toFixed(1)} KB</span>
                      <span>•</span>
                      <span>{imageResult.latencyMs}ms</span>
                      <span>•</span>
                      <span className="text-cyan-400">{(imageResult.confidenceScore * 100).toFixed(0)}% Confidence</span>
                    </div>
                  </div>

                  <div>
                    <h4 className="text-xs font-mono uppercase text-slate-400 mb-1">Visual Summary</h4>
                    <p className="text-slate-200 text-sm leading-relaxed">{imageResult.summary}</p>
                  </div>

                  {/* Technical & Aesthetic Attributes */}
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-3 pt-2">
                    <div className="bg-slate-950 p-3 rounded-xl border border-slate-800/80">
                      <div className="text-[10px] font-mono text-slate-500 uppercase">Visual Classification</div>
                      <div className="text-xs font-semibold text-cyan-300 capitalize mt-0.5">
                        {imageResult.aestheticAndTechnical.visualType}
                      </div>
                    </div>
                    <div className="bg-slate-950 p-3 rounded-xl border border-slate-800/80">
                      <div className="text-[10px] font-mono text-slate-500 uppercase">Objects Detected</div>
                      <div className="text-xs font-semibold text-purple-300 mt-0.5">
                        {imageResult.detectedObjects.length} identified
                      </div>
                    </div>
                    <div className="bg-slate-950 p-3 rounded-xl border border-slate-800/80">
                      <div className="text-[10px] font-mono text-slate-500 uppercase">OCR Text Lines</div>
                      <div className="text-xs font-semibold text-emerald-300 mt-0.5">
                        {imageResult.ocrText.length} lines extracted
                      </div>
                    </div>
                  </div>

                  {/* OCR Text Box */}
                  {imageResult.ocrText.length > 0 && (
                    <div>
                      <h4 className="text-xs font-mono uppercase text-slate-400 mb-2 flex items-center gap-1.5">
                        <FileText className="w-4 h-4 text-emerald-400" />
                        Extracted Optical Character Recognition (OCR) Text
                      </h4>
                      <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 max-h-40 overflow-y-auto font-mono text-xs text-slate-300 space-y-1">
                        {imageResult.ocrText.map((line, i) => (
                          <div key={i} className="flex items-start gap-2">
                            <span className="text-slate-600 select-none">{i + 1}.</span>
                            <span>{line}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Detected Objects List */}
                  {imageResult.detectedObjects.length > 0 && (
                    <div>
                      <h4 className="text-xs font-mono uppercase text-slate-400 mb-2">Detected Visual Entities</h4>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        {imageResult.detectedObjects.map((obj, i) => (
                          <div key={i} className="bg-slate-950 p-2.5 rounded-xl border border-slate-800/80 flex items-center justify-between">
                            <span className="text-xs font-medium text-slate-200">{obj.label}</span>
                            <div className="flex items-center gap-2">
                              <div className="w-16 bg-slate-800 h-1.5 rounded-full overflow-hidden">
                                <div
                                  className="bg-cyan-400 h-full rounded-full"
                                  style={{ width: `${Math.round(obj.confidence * 100)}%` }}
                                />
                              </div>
                              <span className="text-[10px] font-mono text-cyan-400">
                                {Math.round(obj.confidence * 100)}%
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Diagram Analysis */}
                  {imageResult.diagramAnalysis?.isDiagramOrChart && (
                    <div className="bg-cyan-950/20 border border-cyan-800/40 rounded-xl p-4 space-y-2">
                      <div className="text-xs font-semibold text-cyan-300 flex items-center gap-2">
                        <BarChart2 className="w-4 h-4" />
                        Diagram & Chart Structural Breakdown
                      </div>
                      {imageResult.diagramAnalysis.chartType && (
                        <div className="text-xs text-slate-300">
                          <span className="text-slate-400">Chart Type:</span> {imageResult.diagramAnalysis.chartType}
                        </div>
                      )}
                      {imageResult.diagramAnalysis.keyDataPoints && imageResult.diagramAnalysis.keyDataPoints.length > 0 && (
                        <div>
                          <div className="text-[11px] font-mono text-slate-400">Key Data Points:</div>
                          <ul className="list-disc list-inside text-xs text-slate-300 mt-1 space-y-0.5">
                            {imageResult.diagramAnalysis.keyDataPoints.map((dp, i) => (
                              <li key={i}>{dp}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: TEMPORAL VIDEO PERCEPTION */}
      {activeSubTab === 'video' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Controls Panel */}
          <div className="lg:col-span-5 space-y-4">
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 backdrop-blur-md space-y-4">
              <h3 className="text-base font-semibold text-slate-200 flex items-center gap-2">
                <Video className="w-5 h-5 text-purple-400" />
                Internet Video Input
              </h3>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-mono uppercase text-slate-400 mb-1">
                    Internet Video / WebM / MP4 Stream URL
                  </label>
                  <input
                    type="url"
                    value={videoUrl}
                    onChange={(e) => setVideoUrl(e.target.value)}
                    placeholder="https://example.com/stream.mp4"
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200 placeholder-slate-600 focus:outline-none focus:border-purple-500/50 focus:ring-1 focus:ring-purple-500/50 font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-mono uppercase text-slate-400 mb-1">
                    Video Analysis Prompt
                  </label>
                  <textarea
                    rows={2}
                    value={videoPrompt}
                    onChange={(e) => setVideoPrompt(e.target.value)}
                    placeholder="Analyze scenes, motion, dialogue..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200 placeholder-slate-600 focus:outline-none focus:border-purple-500/50 focus:ring-1 focus:ring-purple-500/50"
                  />
                </div>

                <button
                  onClick={() => handleAnalyzeVideo()}
                  disabled={isAnalyzingVideo || !videoUrl.trim()}
                  className="w-full py-2.5 px-4 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-lg shadow-purple-950/50 transition-all"
                >
                  {isAnalyzingVideo ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Analyzing Video Stream...
                    </>
                  ) : (
                    <>
                      <Video className="w-4 h-4" />
                      Analyze Internet Video
                    </>
                  )}
                </button>
              </div>

              {/* Sample Videos */}
              <div className="pt-3 border-t border-slate-800/80">
                <div className="text-xs font-mono uppercase text-slate-400 mb-2">
                  Sample Internet Video Streams
                </div>
                <div className="space-y-1.5">
                  {SAMPLE_VIDEOS.map((sample, idx) => (
                    <button
                      key={idx}
                      onClick={() => {
                        setVideoUrl(sample.url);
                        setVideoPrompt(sample.prompt);
                        handleAnalyzeVideo(sample.url, sample.prompt);
                      }}
                      className="w-full text-left px-3 py-2 rounded-lg bg-slate-950 hover:bg-slate-800/80 border border-slate-800/60 transition-all flex items-center justify-between group"
                    >
                      <span className="text-xs text-slate-300 font-medium truncate group-hover:text-purple-300">
                        {sample.label}
                      </span>
                      <ArrowRight className="w-3.5 h-3.5 text-slate-500 group-hover:text-purple-400 group-hover:translate-x-0.5 transition-all" />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Video Player Preview */}
            {videoUrl && (
              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4 backdrop-blur-md">
                <div className="text-xs font-mono uppercase text-slate-400 mb-2 flex items-center justify-between">
                  <span>Stream Player Preview</span>
                  <span className="text-slate-500 text-[10px]">HTML5 Player</span>
                </div>
                <div className="rounded-xl overflow-hidden bg-slate-950 border border-slate-800">
                  <video
                    controls
                    src={videoUrl}
                    className="w-full max-h-56 object-contain"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Results Panel */}
          <div className="lg:col-span-7">
            {isAnalyzingVideo && (
              <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-12 text-center flex flex-col items-center justify-center gap-4">
                <div className="relative">
                  <div className="w-16 h-16 rounded-full border-4 border-purple-500/20 border-t-purple-400 animate-spin" />
                  <Video className="w-8 h-8 text-purple-400 absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2" />
                </div>
                <div>
                  <h4 className="text-slate-200 font-semibold text-lg">Executing Temporal Video Multimodal Analysis</h4>
                  <p className="text-slate-400 text-sm mt-1">Processing video stream, keyframes, audio narration, and dialogue via Gemini 3.8 Flash...</p>
                </div>
              </div>
            )}

            {videoError && (
              <div className="bg-rose-950/30 border border-rose-800/50 rounded-2xl p-5 text-rose-300 text-sm flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-rose-200">Video Perception Interrupted</div>
                  <div className="mt-1 text-rose-300/80">{videoError}</div>
                </div>
              </div>
            )}

            {!isAnalyzingVideo && !videoResult && !videoError && (
              <div className="bg-slate-900/50 border border-dashed border-slate-800 rounded-2xl p-12 text-center text-slate-500 flex flex-col items-center justify-center gap-3">
                <Video className="w-12 h-12 text-slate-700" />
                <p className="text-sm">Select a sample video stream or input a URL to analyze temporal scenes and spoken audio.</p>
              </div>
            )}

            {videoResult && (
              <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 backdrop-blur-md space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                    <span className="font-semibold text-slate-200 text-base">{videoResult.videoTitle}</span>
                  </div>
                  <div className="flex items-center gap-3 font-mono text-xs text-slate-400">
                    <span>{(videoResult.sizeBytes / (1024 * 1024)).toFixed(1)} MB</span>
                    <span>•</span>
                    <span>{videoResult.latencyMs}ms</span>
                    <span>•</span>
                    <span className="text-purple-400">{Math.round(videoResult.confidenceScore * 100)}% Confidence</span>
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-mono uppercase text-slate-400 mb-1">Video Narrative Summary</h4>
                  <p className="text-slate-200 text-sm leading-relaxed">{videoResult.summary}</p>
                </div>

                {/* Spoken Transcript / Audio Narration */}
                {videoResult.transcript && (
                  <div>
                    <h4 className="text-xs font-mono uppercase text-slate-400 mb-2 flex items-center gap-1.5">
                      <FileText className="w-4 h-4 text-purple-400" />
                      Extracted Audio Transcript & Dialogue
                    </h4>
                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 font-mono text-xs text-slate-300 leading-relaxed max-h-32 overflow-y-auto">
                      {videoResult.transcript}
                    </div>
                  </div>
                )}

                {/* Temporal Scene Timeline */}
                {videoResult.temporalTimeline.length > 0 && (
                  <div>
                    <h4 className="text-xs font-mono uppercase text-slate-400 mb-2 flex items-center gap-1.5">
                      <Clock className="w-4 h-4 text-purple-400" />
                      Temporal Scene Timeline & Key Action Sequence
                    </h4>
                    <div className="space-y-2">
                      {videoResult.temporalTimeline.map((frame, i) => (
                        <div key={i} className="bg-slate-950 p-3 rounded-xl border border-slate-800 flex items-start gap-3">
                          <span className="px-2 py-0.5 rounded bg-purple-950 border border-purple-800/60 text-purple-300 font-mono text-[10px] shrink-0 mt-0.5">
                            {frame.timestamp}
                          </span>
                          <div className="space-y-1 text-xs">
                            <div className="text-slate-200 font-medium">{frame.sceneDescription}</div>
                            <div className="text-slate-400"><span className="text-slate-500">Action:</span> {frame.detectedAction}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 3: WEB PAGE MEDIA EXTRACTOR */}
      {activeSubTab === 'page_media' && (
        <div className="space-y-6">
          {/* Controls Bar */}
          <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 backdrop-blur-md">
            <h3 className="text-base font-semibold text-slate-200 mb-3 flex items-center gap-2">
              <Layers className="w-5 h-5 text-emerald-400" />
              Crawl & Extract All Embedded Web Page Visual Media
            </h3>

            <div className="flex flex-col md:flex-row gap-3">
              <div className="flex-1">
                <input
                  type="url"
                  value={pageUrl}
                  onChange={(e) => setPageUrl(e.target.value)}
                  placeholder="https://en.wikipedia.org/wiki/Artificial_general_intelligence"
                  className="w-full bg-slate-950 border border-slate-800 rounded-xl px-3.5 py-2.5 text-sm text-slate-200 font-mono focus:outline-none focus:border-emerald-500/50"
                />
              </div>

              <div className="flex items-center gap-2">
                <select
                  value={mediaTypeFilter}
                  onChange={(e) => setMediaTypeFilter(e.target.value as any)}
                  className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2.5 text-sm text-slate-300 font-medium focus:outline-none"
                >
                  <option value="all">All Visual Media</option>
                  <option value="images">Images Only</option>
                  <option value="videos">Videos Only</option>
                </select>

                <button
                  onClick={() => handleAnalyzePageMedia()}
                  disabled={isAnalyzingPage || !pageUrl.trim()}
                  className="py-2.5 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-slate-950 font-semibold text-sm flex items-center gap-2 shadow-lg shadow-emerald-950/50 transition-all shrink-0"
                >
                  {isAnalyzingPage ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Scanning Page Media...
                    </>
                  ) : (
                    <>
                      <Search className="w-4 h-4" />
                      Scan & Analyze Media
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Quick Sample Pages */}
            <div className="flex items-center gap-2 mt-3 pt-3 border-t border-slate-800/80 text-xs text-slate-400">
              <span className="font-mono text-[11px] uppercase text-slate-500">Sample Pages:</span>
              {SAMPLE_PAGES.map((sp, i) => (
                <button
                  key={i}
                  onClick={() => {
                    setPageUrl(sp.url);
                    handleAnalyzePageMedia(sp.url);
                  }}
                  className="text-emerald-400 hover:underline font-medium"
                >
                  {sp.label}
                </button>
              ))}
            </div>
          </div>

          {/* Results Grid */}
          {isAnalyzingPage && (
            <div className="bg-slate-900/80 border border-slate-800 rounded-2xl p-12 text-center flex flex-col items-center justify-center gap-4">
              <div className="w-16 h-16 rounded-full border-4 border-emerald-500/20 border-t-emerald-400 animate-spin flex items-center justify-center">
                <Layers className="w-8 h-8 text-emerald-400" />
              </div>
              <div>
                <h4 className="text-slate-200 font-semibold text-lg">Extracting & Inspecting Web Page Assets</h4>
                <p className="text-slate-400 text-sm mt-1">Parsing HTML DOM, resolving relative asset links, and performing parallel multimodal analysis...</p>
              </div>
            </div>
          )}

          {pageError && (
            <div className="bg-rose-950/30 border border-rose-800/50 rounded-2xl p-5 text-rose-300 text-sm flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-rose-200">Page Media Extraction Failed</div>
                <div className="mt-1 text-rose-300/80">{pageError}</div>
              </div>
            </div>
          )}

          {pageResult && (
            <div className="space-y-4">
              <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-5 backdrop-blur-md flex items-center justify-between">
                <div>
                  <h4 className="text-base font-semibold text-slate-200">{pageResult.pageTitle}</h4>
                  <p className="text-slate-400 text-xs mt-0.5">{pageResult.overallVisualSummary}</p>
                </div>
                <div className="flex items-center gap-3 text-xs font-mono text-slate-400">
                  <span className="px-2.5 py-1 rounded bg-slate-800 text-cyan-300">{pageResult.totalImagesFound} Images Found</span>
                  <span className="px-2.5 py-1 rounded bg-slate-800 text-purple-300">{pageResult.totalVideosFound} Videos Found</span>
                  <span>{pageResult.latencyMs}ms</span>
                </div>
              </div>

              {/* Grid of Extracted Media Cards */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {pageResult.analyzedMedia.map((item, idx) => (
                  <div key={idx} className="bg-slate-900/80 border border-slate-800 rounded-2xl p-4 backdrop-blur-md space-y-3 flex flex-col justify-between">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-mono uppercase font-semibold ${
                          item.type === 'image' ? 'bg-cyan-950 text-cyan-300 border border-cyan-800/50' : 'bg-purple-950 text-purple-300 border border-purple-800/50'
                        }`}>
                          {item.type}
                        </span>
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs text-slate-400 hover:text-cyan-400 truncate max-w-[200px]"
                        >
                          {item.url}
                        </a>
                      </div>

                      {item.type === 'image' && (
                        <div className="bg-slate-950 rounded-xl p-2 border border-slate-800/80 max-h-48 overflow-hidden flex items-center justify-center">
                          <img
                            src={item.url}
                            alt="Extracted"
                            className="max-h-44 object-contain rounded"
                            onError={(e) => { (e.target as HTMLElement).style.display = 'none'; }}
                          />
                        </div>
                      )}

                      {item.analysis && (
                        <div className="text-xs text-slate-300 space-y-1 pt-1">
                          <div className="font-medium text-slate-200">
                            {'summary' in item.analysis ? item.analysis.summary : ''}
                          </div>
                          {'ocrText' in item.analysis && item.analysis.ocrText.length > 0 && (
                            <div className="text-[11px] font-mono text-emerald-400 bg-slate-950 p-2 rounded border border-slate-800/80">
                              OCR Text: {item.analysis.ocrText.join(' ')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
