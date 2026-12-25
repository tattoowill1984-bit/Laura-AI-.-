/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  Message,
  ChatSession,
  ReminderItem,
  AssistantNotice,
  AssistantCommitment,
  AssistantBriefingSnapshot,
  OutboundApprovalProposal,
  CapabilityProviderDescriptor,
  CapabilityPreferences,
  GeminiSpeechVoice,
  ProviderCapability,
  CapabilityProviderId
} from './types';
import { ChatMessage } from './components/ChatMessage';
import { ChatInput } from './components/ChatInput';
import { AssistantHubPanel } from './components/AssistantHubPanel';
import { fetchWithRetry, getLaruaAuthHeaders } from './lib/fetchWithRetry';
import { setInMemorySessionId } from './lib/authSession';
import {
  initGoogleAuth,
  googleSignIn,
  googleSignOut,
  getGoogleAuthHeaders,
  clearGoogleAccessToken
} from './lib/googleWorkspaceAuth';
import {
  RotateCcw,
  Download,
  X,
  Check,
  Trash2,
  Plus,
  PanelLeft,
  PanelRight,
  Pencil,
  Bell,
  MoreHorizontal,
  Database,
  Fingerprint,
  ClipboardCheck,
  KeyRound,
  Sparkles,
  AlertTriangle,
  Mail,
  Volume2,
  VolumeX,
  Sliders,
  BookOpen,
  Zap,
  Shield
} from 'lucide-react';
import { UnifiedMemoryVaultView } from './components/UnifiedMemoryVaultView';
import { PortableContinuityView } from './components/PortableContinuityView';
import { BoundedOperationsView } from './components/BoundedOperationsView';
import { NightwatchView } from './components/NightwatchView';

const STORAGE_KEY_CHAT = 'larua_chat_history';
const STORAGE_KEY_SESSIONS = 'larua_chat_sessions_v1';
const STORAGE_KEY_ACTIVE_SESSION = 'larua_active_session_id';

function buildSessionTitleFromMessages(msgs: Message[]): string {
  const firstUser = msgs.find(
    (m) => m.role === 'user' && (m.content?.trim() || (m.attachments && m.attachments.length > 0))
  );
  if (!firstUser) return 'New Conversation';
  const rawText = firstUser.content?.trim();
  if (!rawText) {
    const attName = firstUser.attachments?.[0]?.name || 'Uploaded File';
    return `Attached: ${attName}`.slice(0, 46);
  }
  const clean = rawText.replace(/\s+/g, ' ');
  return clean.length > 46 ? `${clean.slice(0, 46)}...` : clean;
}

function createEmptySession(seedMessages: Message[] = []): ChatSession {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    title: seedMessages.length > 0 ? buildSessionTitleFromMessages(seedMessages) : 'New Conversation',
    specialistId: 'general',
    messages: seedMessages,
    createdAt: now,
    updatedAt: now
  };
}

/**
 * Sanitizes messages to strip heavy base64 payloads before local storage serialization.
 */
export function sanitizeMessagesForStorage(msgs: Message[]): Message[] {
  return msgs.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    isError: m.isError,
    citations: m.citations?.slice(0, 10),
    pinnedMemoryId: m.pinnedMemoryId,
    reminderCreated: m.reminderCreated,
    pendingOutboundApprovals: m.pendingOutboundApprovals?.slice(0, 5),
    coordinatedActions: m.coordinatedActions?.slice(0, 8),
    ...(m.attachments && m.attachments.length > 0
      ? {
          attachments: m.attachments.map((att) => ({
            mimeType: att.mimeType,
            name: att.name,
            size: att.size,
            data: att.data && att.data.length < 4096 ? att.data : ''
          }))
        }
      : {})
  }));
}

/**
 * Persists messages safely to localStorage with progressive compaction to prevent quota exceed errors.
 */
export function persistChatLocally(msgs: Message[]): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;

  try {
    const sanitized = sanitizeMessagesForStorage(msgs);
    const sliceToSave = sanitized.slice(-80);
    localStorage.setItem(STORAGE_KEY_CHAT, JSON.stringify(sliceToSave));
    return true;
  } catch (err: any) {
    console.warn('LocalStorage quota limit reached, executing emergency compaction:', err?.message || err);
    try {
      const emergencySlice = msgs.slice(-30).map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content ? m.content.slice(0, 10000) : '',
        engine: m.engine,
        mode: m.mode,
        citations: m.citations?.slice(0, 5),
        attachments: m.attachments?.map((a) => ({ mimeType: a.mimeType, name: a.name, size: a.size, data: '' }))
      }));
      localStorage.setItem(STORAGE_KEY_CHAT, JSON.stringify(emergencySlice));
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Validates whether the serialized localStorage content matches the in-memory active messages state.
 */
export function validateChatStorageConsistency(currentMessages: Message[]): boolean {
  try {
    const rawStorage = localStorage.getItem(STORAGE_KEY_CHAT);
    if (!rawStorage && currentMessages.length === 0) return true;
    if (!rawStorage && currentMessages.length > 0) return false;

    const parsedStorage = JSON.parse(rawStorage || '[]');
    if (!Array.isArray(parsedStorage)) return false;

    const sliceLen = Math.min(parsedStorage.length, currentMessages.length);
    const recent = currentMessages.slice(-sliceLen);
    const storedRecent = parsedStorage.slice(-sliceLen);

    for (let i = 0; i < sliceLen; i++) {
      if (recent[i].id !== storedRecent[i].id) return false;
      if (recent[i].role !== storedRecent[i].role) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function loadInitialSessions(): { sessions: ChatSession[]; activeId: string } {
  try {
    const rawSessions = localStorage.getItem(STORAGE_KEY_SESSIONS);
    if (rawSessions) {
      const parsed = JSON.parse(rawSessions);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const savedActive = localStorage.getItem(STORAGE_KEY_ACTIVE_SESSION);
        const activeMatch = parsed.find((s: ChatSession) => s.id === savedActive);
        return {
          sessions: parsed,
          activeId: activeMatch ? activeMatch.id : parsed[0].id
        };
      }
    }
  } catch (e) {
    console.error('Failed to load chat sessions from localStorage', e);
  }

  let legacyMessages: Message[] = [];
  try {
    const saved = localStorage.getItem(STORAGE_KEY_CHAT);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) legacyMessages = parsed;
    }
  } catch (e) {
    console.error('Failed to load legacy chat history from localStorage', e);
  }

  const initialSession = createEmptySession(legacyMessages);
  return { sessions: [initialSession], activeId: initialSession.id };
}

export default function App() {
  const initialData = useMemo(() => loadInitialSessions(), []);
  const [sessions, setSessions] = useState<ChatSession[]>(initialData.sessions);
  const [activeSessionId, setActiveSessionId] = useState<string>(initialData.activeId);
  const [showSessionsSidebar, setShowSessionsSidebar] = useState(false);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionTitle, setEditingSessionTitle] = useState('');

  const [showMenu, setShowMenu] = useState(false);
  const [showMemoryVault, setShowMemoryVault] = useState(false);
  const [drawerPanel, setDrawerPanel] = useState<'continuity' | 'operations' | 'nightwatch' | null>(null);
  const [hasOpenedOperations, setHasOpenedOperations] = useState(false);
  const [operationsInitialTab, setOperationsInitialTab] = useState<'tasks' | 'logistics' | 'reminders' | 'comms' | 'receipts' | 'review' | 'runtime' | 'learning'>('comms');
  const [operationsOpenNonce, setOperationsOpenNonce] = useState(0);
  const [isRunningHeartbeat, setIsRunningHeartbeat] = useState(false);
  const [googleUserEmail, setGoogleUserEmail] = useState<string | null>(null);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);
  const [gmailServerConnected, setGmailServerConnected] = useState(false);
  const [dueReminders, setDueReminders] = useState<ReminderItem[]>([]);
  const [assistantNotices, setAssistantNotices] = useState<AssistantNotice[]>([]);
  const [openCommitments, setOpenCommitments] = useState<AssistantCommitment[]>([]);
  const [briefingSnapshot, setBriefingSnapshot] = useState<AssistantBriefingSnapshot | null>(null);
  const [showCoordinatorHub, setShowCoordinatorHub] = useState<boolean>(false);
  const [isCoordinating, setIsCoordinating] = useState(false);
  const [resolvingProposalId, setResolvingProposalId] = useState<string | null>(null);
  const [lastCoordSummary, setLastCoordSummary] = useState<string | null>(null);
  const [expandedNoticeId, setExpandedNoticeId] = useState<string | null>(null);
  const [copiedExport, setCopiedExport] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [droppedBatch, setDroppedBatch] = useState<{ id: number; files: File[] } | null>(null);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [authStatus, setAuthStatus] = useState<{
    authenticated: boolean;
    role?: string;
    needsFirstRunClaim?: boolean;
    envPasscodeConfigured?: boolean;
    ownerClaimed?: boolean;
  }>({
    authenticated: false
  });
  const [authResolved, setAuthResolved] = useState(false);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authMode, setAuthMode] = useState<'passcode' | 'token'>('passcode');
  const [passcodeInput, setPasscodeInput] = useState('');
  const [confirmPasscodeInput, setConfirmPasscodeInput] = useState('');
  const [bridgeTokenInput, setBridgeTokenInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [handsOffMode, setHandsOffMode] = useState<boolean>(true);
  const [isUpdatingHandsOff, setIsUpdatingHandsOff] = useState<boolean>(false);
  const [pwaInstallPrompt, setPwaInstallPrompt] = useState<{
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  } | null>(null);
  const [isStandalonePwa, setIsStandalonePwa] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return (
        window.matchMedia('(display-mode: standalone)').matches ||
        (window.navigator as unknown as { standalone?: boolean }).standalone === true
      );
    } catch {
      return false;
    }
  });

  const [autoSpeakReplies, setAutoSpeakReplies] = useState<boolean>(() => {
    try {
      return localStorage.getItem('larua_auto_speak_replies') === 'true';
    } catch {
      return false;
    }
  });
  const [selectedVoice, setSelectedVoice] = useState<GeminiSpeechVoice>(() => {
    try {
      const saved = localStorage.getItem('larua_selected_voice');
      if (saved === 'Kore' || saved === 'Zephyr' || saved === 'Puck' || saved === 'Charon' || saved === 'Fenrir') {
        return saved;
      }
    } catch {}
    return 'Kore';
  });
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [speechLoadingMessageId, setSpeechLoadingMessageId] = useState<string | null>(null);
  const [speechError, setSpeechError] = useState<{ messageId: string; error: string } | null>(null);
  const [showVoiceProviderModal, setShowVoiceProviderModal] = useState(false);
  const [capabilityProviders, setCapabilityProviders] = useState<CapabilityProviderDescriptor[]>([]);
  const [capabilityPrefs, setCapabilityPrefs] = useState<CapabilityPreferences | null>(null);
  const [providerSaveNote, setProviderSaveNote] = useState<string | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const hasHydratedFromServerRef = useRef(false);
  const lastSyncedGoogleTokenRef = useRef<string | null>(null);
  const dragDepthRef = useRef(0);
  const activeSpeechAudioRef = useRef<HTMLAudioElement | null>(null);
  const speechUrlCacheRef = useRef<Map<string, string>>(new Map());
  const autoSpeakRef = useRef(autoSpeakReplies);
  const selectedVoiceRef = useRef(selectedVoice);

  useEffect(() => {
    autoSpeakRef.current = autoSpeakReplies;
    try {
      localStorage.setItem('larua_auto_speak_replies', autoSpeakReplies ? 'true' : 'false');
    } catch {}
  }, [autoSpeakReplies]);

  useEffect(() => {
    selectedVoiceRef.current = selectedVoice;
    try {
      localStorage.setItem('larua_selected_voice', selectedVoice);
    } catch {}
  }, [selectedVoice]);

  const stopActiveSpeech = useCallback(() => {
    if (activeSpeechAudioRef.current) {
      try {
        activeSpeechAudioRef.current.pause();
        activeSpeechAudioRef.current.currentTime = 0;
      } catch {}
      activeSpeechAudioRef.current = null;
    }
    setSpeakingMessageId(null);
  }, []);

  useEffect(() => {
    const cache = speechUrlCacheRef.current;
    return () => {
      stopActiveSpeech();
      cache.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      });
      cache.clear();
    };
  }, [stopActiveSpeech]);

  const refreshCapabilityProviders = useCallback(async () => {
    try {
      const res = await fetch('/api/providers/capabilities', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        if (Array.isArray(data.providers)) setCapabilityProviders(data.providers);
        if (data.preferences) {
          setCapabilityPrefs(data.preferences);
          if (data.preferences.ttsVoice) {
            setSelectedVoice(data.preferences.ttsVoice);
          }
        }
      }
    } catch {}
  }, []);

  const handleUpdateCapabilityPref = useCallback(
    async (updates: {
      providers?: Partial<Record<ProviderCapability, CapabilityProviderId>>;
      ttsVoice?: GeminiSpeechVoice;
      ttsModel?: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts';
    }) => {
      setProviderSaveNote(null);
      try {
        const res = await fetch('/api/providers/capabilities', {
          method: 'POST',
          credentials: 'include',
          headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(updates)
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.success) {
          if (Array.isArray(data.providers)) setCapabilityProviders(data.providers);
          if (data.preferences) setCapabilityPrefs(data.preferences);
          if (updates.ttsVoice) setSelectedVoice(updates.ttsVoice);
          setProviderSaveNote('Preferences updated.');
        } else {
          setProviderSaveNote(data?.error || 'Could not update preferences.');
        }
      } catch {
        setProviderSaveNote('Network error updating provider preferences.');
      }
    },
    []
  );

  const handleSpeakMessage = useCallback(
    async (messageId: string, text: string) => {
      const clean = (text || '').trim();
      if (!clean) return;

      if (speakingMessageId === messageId) {
        stopActiveSpeech();
        return;
      }

      stopActiveSpeech();
      setSpeechError(null);
      const voice = selectedVoiceRef.current;
      const cacheKey = `${messageId}:${voice}`;

      try {
        let objectUrl = speechUrlCacheRef.current.get(cacheKey);
        if (!objectUrl) {
          setSpeechLoadingMessageId(messageId);
          const res = await fetch('/api/audio/speak', {
            method: 'POST',
            credentials: 'include',
            headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ text: clean, voice })
          });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.success || !data?.audioBase64) {
            setSpeechError({
              messageId,
              error: data?.error || `Speech synthesis failed (HTTP ${res.status})`
            });
            return;
          }
          const binStr = atob(data.audioBase64);
          const bytes = new Uint8Array(binStr.length);
          for (let i = 0; i < binStr.length; i++) {
            bytes[i] = binStr.charCodeAt(i);
          }
          const blob = new Blob([bytes], { type: data.mimeType || 'audio/wav' });
          objectUrl = URL.createObjectURL(blob);
          speechUrlCacheRef.current.set(cacheKey, objectUrl);
        }

        const audio = new Audio(objectUrl);
        activeSpeechAudioRef.current = audio;
        setSpeakingMessageId(messageId);
        audio.onended = () => {
          if (activeSpeechAudioRef.current === audio) {
            activeSpeechAudioRef.current = null;
          }
          setSpeakingMessageId((curr) => (curr === messageId ? null : curr));
        };
        audio.onerror = () => {
          if (activeSpeechAudioRef.current === audio) {
            activeSpeechAudioRef.current = null;
          }
          setSpeakingMessageId((curr) => (curr === messageId ? null : curr));
          setSpeechError({ messageId, error: 'Audio playback blocked or failed by browser.' });
        };
        await audio.play();
      } catch (err: any) {
        setSpeakingMessageId(null);
        setSpeechError({
          messageId,
          error: err?.message || 'Unable to play neural speech.'
        });
      } finally {
        setSpeechLoadingMessageId((curr) => (curr === messageId ? null : curr));
      }
    },
    [speakingMessageId, stopActiveSpeech]
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || sessions[0],
    [sessions, activeSessionId]
  );
  const messages = useMemo(() => activeSession?.messages || [], [activeSession]);

  const setMessages = useCallback(
    (updater: Message[] | ((prev: Message[]) => Message[])) => {
      setSessions((prevSessions) =>
        prevSessions.map((session) => {
          if (session.id !== (activeSession?.id || activeSessionId)) return session;
          const nextMessages = typeof updater === 'function' ? updater(session.messages) : updater;
          let nextTitle = session.title;
          if (
            (session.title === 'New Conversation' || session.title === 'Untitled Session') &&
            nextMessages.length > 0
          ) {
            nextTitle = buildSessionTitleFromMessages(nextMessages);
          }
          return {
            ...session,
            title: nextTitle,
            messages: nextMessages,
            updatedAt: Date.now()
          };
        })
      );
    },
    [activeSession?.id, activeSessionId]
  );

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isLoading]);

  // Close overflow menu when clicking outside
  useEffect(() => {
    if (!showMenu) return;
    const handleOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowMenu(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showMenu]);

  useEffect(() => {
    const onSessionChanged = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          authenticated?: boolean;
          role?: string;
          needsFirstRunClaim?: boolean;
          envPasscodeConfigured?: boolean;
          ownerClaimed?: boolean;
        }>
      ).detail;
      if (detail) {
        setAuthStatus({
          authenticated: Boolean(detail.authenticated),
          role: detail.role,
          needsFirstRunClaim: detail.needsFirstRunClaim,
          envPasscodeConfigured: detail.envPasscodeConfigured,
          ownerClaimed: detail.ownerClaimed
        });
        setAuthResolved(true);
      }
    };
    window.addEventListener('larua-session-changed', onSessionChanged);
    fetch('/api/auth/session', { credentials: 'include', headers: getLaruaAuthHeaders() })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!data) return;
        if (res.ok && data.authenticated && typeof data.sessionId === 'string' && data.sessionId) {
          setInMemorySessionId(data.sessionId);
        }
        setGmailServerConnected(Boolean(res.ok && data.gmailSessionConnected));
        setAuthStatus({
          authenticated: Boolean(res.ok && data.authenticated),
          role: data.role,
          needsFirstRunClaim: Boolean(data.needsFirstRunClaim),
          envPasscodeConfigured: Boolean(data.envPasscodeConfigured),
          ownerClaimed: Boolean(data.ownerClaimed)
        });
      })
      .catch(() => {})
      .finally(() => setAuthResolved(true));
    return () => window.removeEventListener('larua-session-changed', onSessionChanged);
  }, []);

  useEffect(() => {
    fetch('/api/runtime/policy', { credentials: 'include', headers: getLaruaAuthHeaders() })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.policy) {
          setHandsOffMode(data.policy.handsOffMode !== false);
        }
      })
      .catch(() => {});
    const onPolicyUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ handsOffMode?: boolean }>).detail;
      if (detail && typeof detail.handsOffMode === 'boolean') {
        setHandsOffMode(detail.handsOffMode);
      }
    };
    window.addEventListener('larua-policy-updated', onPolicyUpdated);
    return () => window.removeEventListener('larua-policy-updated', onPolicyUpdated);
  }, []);

  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setPwaInstallPrompt(
        e as unknown as {
          prompt: () => Promise<void>;
          userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
        }
      );
    };
    const onAppInstalled = () => {
      setIsStandalonePwa(true);
      setPwaInstallPrompt(null);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, []);

  const handleInstallPwa = async () => {
    if (!pwaInstallPrompt) return;
    setShowMenu(false);
    try {
      await pwaInstallPrompt.prompt();
      const { outcome } = await pwaInstallPrompt.userChoice;
      if (outcome === 'accepted') {
        setIsStandalonePwa(true);
      }
      setPwaInstallPrompt(null);
    } catch {
      setPwaInstallPrompt(null);
    }
  };

  const handleToggleHandsOffMode = async () => {
    if (isUpdatingHandsOff) return;
    const nextValue = !handsOffMode;
    setIsUpdatingHandsOff(true);
    setHandsOffMode(nextValue);
    try {
      const res = await fetch('/api/runtime/policy', {
        method: 'PATCH',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ handsOffMode: nextValue })
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.policy) {
        setHandsOffMode(data.policy.handsOffMode !== false);
        window.dispatchEvent(new CustomEvent('larua-runtime-update'));
      } else {
        setHandsOffMode(!nextValue);
      }
    } catch {
      setHandsOffMode(!nextValue);
    } finally {
      setIsUpdatingHandsOff(false);
    }
  };

  useEffect(() => {
    const unsubscribe = initGoogleAuth((user, token) => {
      setGoogleUserEmail(user?.email || null);
      setGoogleAccessToken(token);
    });
    return unsubscribe;
  }, []);

  const handleGoogleSignIn = async () => {
    try {
      const { user, accessToken } = await googleSignIn();
      setGoogleUserEmail(user.email || null);
      setGoogleAccessToken(accessToken);
      const syncTokenToServer = async () =>
        fetch('/api/auth/google-token', {
          method: 'POST',
          credentials: 'include',
          headers: getLaruaAuthHeaders({
            'Content-Type': 'application/json',
            'x-google-access-token': accessToken
          }),
          body: JSON.stringify({ googleAccessToken: accessToken, email: user.email })
        }).catch(() => null);

      let syncRes = await syncTokenToServer();
      if (syncRes && (syncRes.status === 401 || syncRes.status === 403) && (await tryAutoReconnectSession())) {
        syncRes = await syncTokenToServer();
      }
      if (syncRes && syncRes.ok) {
        const syncData = await syncRes.json().catch(() => null);
        setGmailServerConnected(Boolean(syncData?.sessionConnected));
      }
    } catch (err) {
      console.warn('Google sign-in canceled or failed:', err);
    }
  };

  const handleGoogleSignOut = async () => {
    try {
      await fetch('/api/auth/google-token', {
        method: 'DELETE',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      }).catch(() => {});
      await googleSignOut();
    } finally {
      setGoogleUserEmail(null);
      setGoogleAccessToken(null);
      setGmailServerConnected(false);
    }
  };

  // Prevent browser file-drop navigation/reset anywhere in the window (capture phase) and forward dropped files into ChatInput
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Boolean(
        e.dataTransfer &&
          (Array.from(e.dataTransfer.types || []).some((t) => t === 'Files' || t === 'application/x-moz-file') ||
            (e.dataTransfer.files && e.dataTransfer.files.length > 0))
      );

    const handleDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current += 1;
      setIsDraggingFile(true);
    };

    const handleDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDraggingFile(false);
      }
    };

    const handleDrop = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsDraggingFile(false);
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length > 0) {
        setDroppedBatch({ id: Date.now(), files });
      }
    };

    window.addEventListener('dragenter', handleDragEnter, true);
    window.addEventListener('dragover', handleDragOver, true);
    window.addEventListener('dragleave', handleDragLeave, true);
    window.addEventListener('drop', handleDrop, true);
    return () => {
      window.removeEventListener('dragenter', handleDragEnter, true);
      window.removeEventListener('dragover', handleDragOver, true);
      window.removeEventListener('dragleave', handleDragLeave, true);
      window.removeEventListener('drop', handleDrop, true);
    };
  }, []);

  // Persist active messages & multi-sessions locally and sync with server storage (debounced & skipped mid-stream)
  useEffect(() => {
    if (isLoading) return;

    const persistTimer = setTimeout(() => {
      persistChatLocally(messages);
      validateChatStorageConsistency(messages);

      try {
        const sanitizedSessions = sessions.slice(0, 40).map((s) => ({
          ...s,
          messages: sanitizeMessagesForStorage(s.messages).slice(-80)
        }));
        localStorage.setItem(STORAGE_KEY_SESSIONS, JSON.stringify(sanitizedSessions));
        localStorage.setItem(STORAGE_KEY_ACTIVE_SESSION, activeSessionId);
      } catch (err: any) {
        console.warn('LocalStorage session sync notice:', err?.message || err);
      }

      if (hasHydratedFromServerRef.current || sessions.some((s) => s.messages.length > 0)) {
        const sanitizedMessages = sanitizeMessagesForStorage(messages);
        if (sanitizedMessages.length > 0) {
          fetch('/api/chat/history', {
            method: 'POST',
            headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ messages: sanitizedMessages })
          }).catch(() => {});
        }

        const sanitizedSessionsForServer = sessions.slice(0, 40).map((s) => ({
          ...s,
          messages: sanitizeMessagesForStorage(s.messages).slice(-120)
        }));
        fetch('/api/chat/sessions', {
          method: 'POST',
          headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ sessions: sanitizedSessionsForServer })
        }).catch(() => {});
      }
    }, 250);

    return () => clearTimeout(persistTimer);
  }, [messages, sessions, activeSessionId, isLoading]);

  useEffect(() => {
    (window as any).validateChatStorage = () => validateChatStorageConsistency(messages);
    return () => {
      delete (window as any).validateChatStorage;
    };
  }, [messages]);

  const refreshReminders = useCallback(async () => {
    try {
      const res = await fetch('/api/reminders', { headers: getLaruaAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.reminders)) {
          setDueReminders(data.reminders.filter((r: ReminderItem) => r.status === 'triggered'));
        }
      }
    } catch {
      // ignore transient poll failures
    }
  }, []);

  const handleReminderBannerAction = async (
    id: string,
    action: 'completed' | 'dismissed' | 'snooze_15'
  ) => {
    try {
      await fetch(`/api/reminders/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(action === 'snooze_15' ? { snoozeMinutes: 15 } : { status: action })
      });
      await refreshReminders();
    } catch {
      // ignore
    }
  };

  const refreshBriefing = useCallback(async () => {
    try {
      const res = await fetch('/api/assistant/briefing', {
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders())
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.briefing) {
          setBriefingSnapshot(data.briefing);
          setAssistantNotices(
            Array.isArray(data.briefing.unreadNotices)
              ? data.briefing.unreadNotices.filter(
                  (n: AssistantNotice) =>
                    n.category !== 'reminder_due' &&
                    n.category !== 'autonomous_learning_report' &&
                    n.category !== 'task_completed' &&
                    n.category !== 'proactive_deliverable' &&
                    n.severity !== 'info'
                )
              : []
          );
          setOpenCommitments(
            Array.isArray(data.briefing.openCommitments) ? data.briefing.openCommitments : []
          );
        }
      }
    } catch {
      // ignore transient poll failures
    }
  }, []);

  const tryAutoReconnectSession = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/auth/session', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.authenticated) {
        if (typeof data.sessionId === 'string' && data.sessionId) {
          setInMemorySessionId(data.sessionId);
        }
        setGmailServerConnected(Boolean(data.gmailSessionConnected));
        setAuthStatus({
          authenticated: true,
          role: data.role,
          needsFirstRunClaim: Boolean(data.needsFirstRunClaim),
          envPasscodeConfigured: Boolean(data.envPasscodeConfigured),
          ownerClaimed: Boolean(data.ownerClaimed)
        });
        return true;
      }
    } catch {}
    return false;
  }, []);

  const handleNoticeAction = async (id: string, action: 'acknowledged' | 'dismissed') => {
    try {
      let res = await fetch(`/api/assistant/notices/${encodeURIComponent(id)}/ack`, {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action })
      });
      if ((res.status === 401 || res.status === 403) && (await tryAutoReconnectSession())) {
        res = await fetch(`/api/assistant/notices/${encodeURIComponent(id)}/ack`, {
          method: 'POST',
          headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action })
        });
      }
      if (res.status === 401 || res.status === 403) {
        setAuthError('Owner sign-in is required to acknowledge or dismiss assistant notices.');
        setShowAuthModal(true);
        return;
      }
      if (expandedNoticeId === id) setExpandedNoticeId(null);
      await refreshBriefing();
    } catch {
      // ignore
    }
  };

  const handleDismissAllNotices = async () => {
    try {
      let res = await fetch('/api/assistant/notices/ack-all', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'dismissed' })
      });
      if ((res.status === 401 || res.status === 403) && (await tryAutoReconnectSession())) {
        res = await fetch('/api/assistant/notices/ack-all', {
          method: 'POST',
          headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ action: 'dismissed' })
        });
      }
      setExpandedNoticeId(null);
      await refreshBriefing();
    } catch {
      // ignore
    }
  };

  const handleCommitmentDone = async (id: string) => {
    try {
      let res = await fetch(`/api/assistant/commitments/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status: 'completed', evidenceSummary: 'Marked completed by operator' })
      });
      if ((res.status === 401 || res.status === 403) && (await tryAutoReconnectSession())) {
        res = await fetch(`/api/assistant/commitments/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ status: 'completed', evidenceSummary: 'Marked completed by operator' })
        });
      }
      if (res.status === 401 || res.status === 403) {
        setAuthError('Owner sign-in is required to update follow-up commitments.');
        setShowAuthModal(true);
        return;
      }
      await refreshBriefing();
    } catch {
      // ignore
    }
  };

  const handleRunCoordinate = useCallback(async (
    workflow: 'daily_briefing' | 'triage_communications' | 'resolve_schedule'
  ) => {
    setIsCoordinating(true);
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const offset = new Date().getTimezoneOffset();
      let res = await fetch('/api/assistant/coordinate', {
        method: 'POST',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({ workflow, timezone: tz, utcOffsetMinutes: offset })
      });
      if ((res.status === 401 || res.status === 403) && (await tryAutoReconnectSession())) {
        res = await fetch('/api/assistant/coordinate', {
          method: 'POST',
          headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
          body: JSON.stringify({ workflow, timezone: tz, utcOffsetMinutes: offset })
        });
      }
      if (res.status === 401 || res.status === 403) {
        setAuthError('Owner sign-in is required to coordinate assistant workflows.');
        setShowAuthModal(true);
        return;
      }
      const data = await res.json().catch(() => null);
      if (data?.success) {
        if (data.briefing) setBriefingSnapshot(data.briefing);
        setLastCoordSummary(data.summary || 'Coordinated active workflows.');
        await Promise.all([refreshReminders(), refreshBriefing()]);
      }
    } catch {
      setLastCoordSummary('Unable to complete coordination pass right now.');
    } finally {
      setIsCoordinating(false);
    }
  }, [refreshBriefing, refreshReminders, tryAutoReconnectSession]);

  const handleResolveStagedProposal = useCallback(async (
    proposalId: string,
    action: 'approve_send' | 'save_draft' | 'dismiss',
    edits?: { to?: string; subject?: string; body?: string }
  ) => {
    setResolvingProposalId(proposalId);
    try {
      let res = await fetch(`/api/assistant/proposals/${encodeURIComponent(proposalId)}/resolve`, {
        method: 'POST',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({ action, ...(edits || {}) })
      });
      if ((res.status === 401 || res.status === 403) && (await tryAutoReconnectSession())) {
        res = await fetch(`/api/assistant/proposals/${encodeURIComponent(proposalId)}/resolve`, {
          method: 'POST',
          headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
          body: JSON.stringify({ action, ...(edits || {}) })
        });
      }
      const data = await res.json().catch(() => null);
      if (data?.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
        setGoogleAccessToken(null);
        setGmailServerConnected(false);
      }
      if (res.status === 401 || res.status === 403) {
        setAuthError('Owner sign-in is required to approve staged drafts.');
        setShowAuthModal(true);
        return;
      }
      if (data?.briefing) {
        setBriefingSnapshot(data.briefing);
      } else {
        await refreshBriefing();
      }
      if (data?.resultMessage || data?.error) {
        setLastCoordSummary(data.resultMessage || data.error);
      }
    } catch {
      setLastCoordSummary('Network error while resolving staged draft.');
    } finally {
      setResolvingProposalId(null);
    }
  }, [refreshBriefing, tryAutoReconnectSession]);

  const handleAdvanceLogisticsPlan = useCallback(async (planId: string) => {
    setIsCoordinating(true);
    try {
      let res = await fetch(`/api/logistics/plans/${encodeURIComponent(planId)}/coordinate`, {
        method: 'POST',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({ autoAdvanceLarua: true, provisionMissingReminders: true })
      });
      if ((res.status === 401 || res.status === 403) && (await tryAutoReconnectSession())) {
        res = await fetch(`/api/logistics/plans/${encodeURIComponent(planId)}/coordinate`, {
          method: 'POST',
          headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
          body: JSON.stringify({ autoAdvanceLarua: true, provisionMissingReminders: true })
        });
      }
      const data = await res.json().catch(() => null);
      if (data?.success) {
        const actionsList = Array.isArray(data.autoActionsTaken) ? data.autoActionsTaken : [];
        setLastCoordSummary(
          actionsList[0] || `Advanced "${data.plan?.title || 'plan'}" (${data.plan?.readinessScore ?? 0}% ready).`
        );
        await Promise.all([refreshReminders(), refreshBriefing()]);
      }
    } catch {
      setLastCoordSummary('Unable to advance logistics plan right now.');
    } finally {
      setIsCoordinating(false);
    }
  }, [refreshBriefing, refreshReminders, tryAutoReconnectSession]);

  // Auto-sync hydrated browser Google OAuth token to server session once after reload/restart
  useEffect(() => {
    if (!authResolved || !authStatus.authenticated) return;
    if (!googleAccessToken || gmailServerConnected) return;
    if (lastSyncedGoogleTokenRef.current === googleAccessToken) return;
    lastSyncedGoogleTokenRef.current = googleAccessToken;
    fetch('/api/auth/google-token', {
      method: 'POST',
      credentials: 'include',
      headers: getLaruaAuthHeaders({
        'Content-Type': 'application/json',
        'x-google-access-token': googleAccessToken
      }),
      body: JSON.stringify({
        googleAccessToken,
        email: googleUserEmail || undefined
      })
    })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((data) => {
        if (data?.sessionConnected) {
          setGmailServerConnected(true);
        }
      })
      .catch(() => {});
  }, [authResolved, authStatus.authenticated, googleAccessToken, googleUserEmail, gmailServerConnected]);

  const handleRunHeartbeatTick = async () => {
    if (isRunningHeartbeat) return;
    setIsRunningHeartbeat(true);
    try {
      let res = await fetch('/api/runtime/heartbeat', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ force: true })
      });
      if ((res.status === 401 || res.status === 403) && (await tryAutoReconnectSession())) {
        res = await fetch('/api/runtime/heartbeat', {
          method: 'POST',
          headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ force: true })
        });
      }
      if (res.status === 401 || res.status === 403) {
        setAuthError('Owner sign-in is required to trigger a runtime heartbeat tick.');
        setShowAuthModal(true);
        return;
      }
      await Promise.all([refreshReminders(), refreshBriefing()]);
    } catch {
      // keep UI resilient
    } finally {
      setIsRunningHeartbeat(false);
    }
  };

  useEffect(() => {
    if (!authStatus.authenticated) {
      return;
    }
    refreshReminders();
    refreshBriefing();
    const reminderInterval = setInterval(() => {
      refreshReminders();
      refreshBriefing();
    }, 30000);

    let eventSource: EventSource | null = null;
    try {
      eventSource = new EventSource('/api/executive/stream', { withCredentials: true });
      eventSource.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload?.type === 'reminders_triggered' && Array.isArray(payload.reminders)) {
            setDueReminders((prev) => {
              const map = new Map(prev.map((r) => [r.id, r]));
              for (const item of payload.reminders as ReminderItem[]) {
                if (item.status === 'triggered') map.set(item.id, item);
              }
              return Array.from(map.values());
            });
            refreshBriefing();
            window.dispatchEvent(new CustomEvent('larua-runtime-update', { detail: payload }));
          } else if (
            payload?.type === 'assistant_notice' ||
            payload?.type === 'cycle_completed' ||
            payload?.type === 'engine_disconnection' ||
            payload?.type === 'heartbeat_recorded' ||
            payload?.type === 'autonomous_learning_cycle'
          ) {
            refreshBriefing();
            if (payload?.type === 'cycle_completed') {
              refreshReminders();
            }
            window.dispatchEvent(new CustomEvent('larua-runtime-update', { detail: payload }));
          }
        } catch {
          // keep SSE resilient
        }
      };
    } catch {
      // EventSource unsupported or unavailable; 30s polling remains active
    }

    return () => {
      clearInterval(reminderInterval);
      if (eventSource) {
        eventSource.close();
      }
    };
  }, [authStatus.authenticated, refreshReminders, refreshBriefing]);

  // Hydrate conversation history from server if local storage is empty once authenticated
  useEffect(() => {
    if (!authStatus.authenticated || hasHydratedFromServerRef.current) return;
    const hasLocalMessages = sessions.some((s) => s.messages.length > 0);
    if (!hasLocalMessages) {
      fetch('/api/chat/sessions', { credentials: 'include', headers: getLaruaAuthHeaders() })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data && Array.isArray(data.sessions) && data.sessions.length > 0) {
            setSessions(data.sessions);
            setActiveSessionId(data.sessions[0].id);
            hasHydratedFromServerRef.current = true;
            return;
          }
          return fetch('/api/chat/history', { credentials: 'include', headers: getLaruaAuthHeaders() })
            .then((res) => (res.ok ? res.json() : null))
            .then((hist) => {
              if (hist && Array.isArray(hist.messages) && hist.messages.length > 0) {
                setMessages(hist.messages);
              }
              hasHydratedFromServerRef.current = true;
            });
        })
        .catch(() => {
          hasHydratedFromServerRef.current = true;
        });
    } else {
      hasHydratedFromServerRef.current = true;
    }
  }, [authStatus.authenticated]);

  const handleCreateNewSession = () => {
    const nextSession = createEmptySession();
    setSessions((prev) => [nextSession, ...prev]);
    setActiveSessionId(nextSession.id);
    setEditingSessionId(null);
    setShowMenu(false);
  };

  const handleSelectSession = (id: string) => {
    setActiveSessionId(id);
    setEditingSessionId(null);
    setShowSessionsSidebar(false);
  };

  const handleCommitRenameSession = (id: string) => {
    const trimmed = editingSessionTitle.trim();
    if (trimmed) {
      setSessions((prev) =>
        prev.map((s) => (s.id === id ? { ...s, title: trimmed, updatedAt: Date.now() } : s))
      );
    }
    setEditingSessionId(null);
  };

  const handleDeleteSession = (id: string) => {
    fetch(`/api/chat/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getLaruaAuthHeaders()
    }).catch(() => {});
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      if (remaining.length === 0) {
        const fresh = createEmptySession();
        setActiveSessionId(fresh.id);
        return [fresh];
      }
      if (activeSessionId === id) {
        setActiveSessionId(remaining[0].id);
      }
      return remaining;
    });
  };

  const handleClearHistory = () => {
    setShowMenu(false);
    if (messages.length === 0) return;
    setConfirmClearHistory(true);
  };

  const handleConfirmClearHistory = () => {
    setConfirmClearHistory(false);
    setMessages([]);
    try {
      localStorage.removeItem(STORAGE_KEY_CHAT);
    } catch (e) {
      console.error('Failed to clear localStorage', e);
    }
    fetch('/api/chat/history', {
      method: 'DELETE',
      headers: getLaruaAuthHeaders()
    }).catch(() => {});
  };

  const handleOwnerSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    const isClaimFlow = Boolean(authStatus.needsFirstRunClaim) && authMode === 'passcode';

    if (authMode === 'token') {
      const token = bridgeTokenInput.trim();
      if (!token) {
        setAuthError('Enter a bridge token to sign in.');
        return;
      }
      setAuthSubmitting(true);
      setAuthError(null);
      try {
        const res = await fetch('/api/auth/session', {
          method: 'POST',
          credentials: 'include',
          headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ token })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.authenticated) {
          setAuthError(data?.error || data?.message || 'Invalid credentials');
          return;
        }
        if (typeof data?.sessionId === 'string') {
          setInMemorySessionId(data.sessionId);
        }
        const nextStatus = {
          authenticated: true,
          role: data.role,
          needsFirstRunClaim: Boolean(data.needsFirstRunClaim),
          envPasscodeConfigured: Boolean(data.envPasscodeConfigured),
          ownerClaimed: Boolean(data.ownerClaimed)
        };
        setAuthStatus(nextStatus);
        setBridgeTokenInput('');
        setShowAuthModal(false);
        window.dispatchEvent(new CustomEvent('larua-session-changed', { detail: nextStatus }));
      } catch {
        setAuthError('Unable to reach server authentication endpoint.');
      } finally {
        setAuthSubmitting(false);
      }
      return;
    }

    const passcode = passcodeInput.trim();
    if (passcode.length < (isClaimFlow ? 4 : 1)) {
      setAuthError(isClaimFlow ? 'Choose a passcode with at least 4 characters.' : 'Enter your owner passcode.');
      return;
    }
    if (isClaimFlow && passcode !== confirmPasscodeInput.trim()) {
      setAuthError('Passcodes do not match.');
      return;
    }

    setAuthSubmitting(true);
    setAuthError(null);
    try {
      const endpoint = isClaimFlow ? '/api/auth/claim-owner' : '/api/auth/session';
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ passcode })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.authenticated) {
        setAuthError(data?.message || data?.error || 'Authentication failed.');
        if (data?.error === 'ALREADY_CLAIMED') {
          setAuthStatus((prev) => ({ ...prev, needsFirstRunClaim: false, ownerClaimed: true }));
        }
        return;
      }
      if (typeof data?.sessionId === 'string') {
        setInMemorySessionId(data.sessionId);
      }
      const nextStatus = {
        authenticated: true,
        role: data.role,
        needsFirstRunClaim: Boolean(data.needsFirstRunClaim),
        envPasscodeConfigured: Boolean(data.envPasscodeConfigured),
        ownerClaimed: Boolean(data.ownerClaimed)
      };
      setAuthStatus(nextStatus);
      setPasscodeInput('');
      setConfirmPasscodeInput('');
      setShowAuthModal(false);
      window.dispatchEvent(new CustomEvent('larua-session-changed', { detail: nextStatus }));
    } catch {
      setAuthError('Unable to reach server authentication endpoint.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleOwnerSignOut = async () => {
    let latestConfig: Partial<typeof authStatus> = {};
    try {
      const res = await fetch('/api/auth/session', {
        method: 'DELETE',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json().catch(() => null);
      if (data) {
        latestConfig = {
          needsFirstRunClaim: Boolean(data.needsFirstRunClaim),
          envPasscodeConfigured: Boolean(data.envPasscodeConfigured),
          ownerClaimed: Boolean(data.ownerClaimed)
        };
      }
    } catch {}
    setInMemorySessionId('');
    setGmailServerConnected(false);
    const nextStatus = { authenticated: false, ...latestConfig };
    setAuthStatus(nextStatus);
    setShowMenu(false);
    window.dispatchEvent(new CustomEvent('larua-session-changed', { detail: nextStatus }));
  };

  const handleExportChat = () => {
    setShowMenu(false);
    if (messages.length === 0) return;
    const title = activeSession?.title || 'Larua Conversation';
    const header = `# ${title}\nExported: ${new Date().toISOString()}\n\n---\n\n`;
    const body = messages
      .map((m) => `### ${m.role === 'user' ? 'You' : 'Larua'}\n\n${m.content}\n`)
      .join('\n---\n\n');
    const formatted = header + body;

    try {
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'session';
      const blob = new Blob([formatted], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `larua-${slug}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      // Clipboard fallback below
    }

    navigator.clipboard?.writeText(formatted).catch(() => {});
    setCopiedExport(true);
    setTimeout(() => setCopiedExport(false), 2500);
  };

  const handlePinMessageToMemory = async (msg: Message) => {
    if (!msg.content || msg.pinnedMemoryId) return;
    const cleanKey = `pinned_${msg.id.replace(/[^a-z0-9]/gi, '').slice(0, 10)}`;
    const targetSessionId = activeSession?.id || activeSessionId;
    try {
      const res = await fetchWithRetry('/api/memory', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          type: 'VERIFIED_FACT',
          key: cleanKey,
          content: msg.content.slice(0, 1500),
          confidence: 0.96,
          tags: ['pinned_chat'],
          pinned: true,
          provenance: {
            source: `Chat (${activeSession?.title || 'Larua'})`,
            sourceType: 'user'
          }
        })
      }, { maxRetries: 0 });
      if (res.ok) {
        const data = await res.json();
        const savedId = data?.item?.id || data?.id || cleanKey;
        setSessions((prev) =>
          prev.map((s) =>
            s.id !== targetSessionId
              ? s
              : {
                  ...s,
                  messages: s.messages.map((m) =>
                    m.id === msg.id ? { ...m, pinnedMemoryId: savedId } : m
                  )
                }
          )
        );
      }
    } catch (err) {
      console.error('Failed to save message to memory:', err);
    }
  };

  const patchProposalInSessions = (
    messageId: string,
    proposalId: string,
    patch: Partial<OutboundApprovalProposal>
  ) => {
    setSessions((prev) =>
      prev.map((s) => ({
        ...s,
        messages: s.messages.map((m) =>
          m.id !== messageId
            ? m
            : {
                ...m,
                pendingOutboundApprovals: (m.pendingOutboundApprovals || []).map((p) =>
                  p.id === proposalId ? { ...p, ...patch } : p
                )
              }
        )
      }))
    );
  };

  const handleApproveOutboundSend = async (messageId: string, proposal: OutboundApprovalProposal) => {
    const isEmail = proposal.channel === 'email';
    const endpoint = isEmail ? '/api/comms/email/send' : '/api/comms/sms/send';
    const recipient = proposal.exactParams.resolvedRecipient || proposal.exactParams.to;
    const payload = isEmail
      ? {
          to: recipient,
          subject: proposal.exactParams.subject || '(No Subject)',
          body: proposal.exactParams.body,
          threadId: proposal.exactParams.threadId,
          inReplyTo: proposal.exactParams.inReplyTo,
          ...(proposal.exactParams.attachmentPayloads ? { attachments: proposal.exactParams.attachmentPayloads } : {}),
          idempotencyKey: proposal.id
        }
      : {
          to: recipient,
          body: proposal.exactParams.body,
          ...(proposal.exactParams.provider ? { provider: proposal.exactParams.provider } : {}),
          idempotencyKey: proposal.id
        };
    const buildHeaders = () =>
      isEmail
        ? getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' }))
        : getLaruaAuthHeaders({ 'Content-Type': 'application/json' });

    try {
      let res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: buildHeaders(),
        body: JSON.stringify(payload)
      });
      let data = await res.json().catch(() => ({}));
      if ((res.status === 401 || res.status === 403) && data?.errorCode !== 'GMAIL_AUTH_EXPIRED' && data?.errorCode !== 'GMAIL_AUTH_REQUIRED') {
        if (await tryAutoReconnectSession()) {
          res = await fetch(endpoint, {
            method: 'POST',
            credentials: 'include',
            headers: buildHeaders(),
            body: JSON.stringify(payload)
          });
          data = await res.json().catch(() => ({}));
        }
      }
      if (data?.errorCode === 'GMAIL_AUTH_EXPIRED' || (isEmail && res.status === 401)) {
        clearGoogleAccessToken();
        setGoogleAccessToken(null);
        setGmailServerConnected(false);
      }
      if (!res.ok || !data?.success) {
        if (res.status === 403 && data?.error === 'FORBIDDEN') {
          setAuthError('Owner sign-in is required to approve outbound sends.');
          setShowAuthModal(true);
        }
        patchProposalInSessions(messageId, proposal.id, {
          resultMessage: data?.error || data?.message || `Dispatch failed (${res.status})`
        });
        return;
      }
      patchProposalInSessions(messageId, proposal.id, {
        status: 'approved_sent',
        providerMessageId: data.providerMessageId,
        receiptId: data.receiptId,
        resultMessage: isEmail
          ? `Email sent via ${data.executionPath || 'direct_gmail_api'} (${data.deliveryState || 'provider_accepted'}).`
          : `SMS ${data.deliveryState || data.status || 'queued'} via ${data.executionPath || 'android_companion'}.`
      });
      refreshBriefing();
    } catch (err: any) {
      patchProposalInSessions(messageId, proposal.id, {
        resultMessage: err?.message || 'Network error while dispatching message'
      });
    }
  };

  const handleSaveOutboundDraft = async (messageId: string, proposal: OutboundApprovalProposal) => {
    if (proposal.channel !== 'email') return;
    const recipient = proposal.exactParams.resolvedRecipient || proposal.exactParams.to;
    try {
      const res = await fetch('/api/comms/email/draft', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({
          to: recipient,
          subject: proposal.exactParams.subject || '(No Subject)',
          body: proposal.exactParams.body,
          threadId: proposal.exactParams.threadId,
          inReplyTo: proposal.exactParams.inReplyTo,
          ...(proposal.exactParams.attachmentPayloads ? { attachments: proposal.exactParams.attachmentPayloads } : {}),
          idempotencyKey: `draft_${proposal.id}`
        })
      });
      const data = await res.json().catch(() => ({}));
      if (data?.errorCode === 'GMAIL_AUTH_EXPIRED' || res.status === 401) {
        clearGoogleAccessToken();
        setGoogleAccessToken(null);
        setGmailServerConnected(false);
      }
      if (!res.ok || !data?.success) {
        patchProposalInSessions(messageId, proposal.id, {
          resultMessage: data?.error || `Failed to save draft (${res.status})`
        });
        return;
      }
      patchProposalInSessions(messageId, proposal.id, {
        status: 'saved_draft',
        providerMessageId: data.providerMessageId,
        receiptId: data.receiptId,
        resultMessage: `Saved Gmail draft (${data.executionPath || 'direct_gmail_api'}).`
      });
    } catch (err: any) {
      patchProposalInSessions(messageId, proposal.id, {
        resultMessage: err?.message || 'Failed to save Gmail draft'
      });
    }
  };

  const handleCancelOutboundSend = (messageId: string, proposalId: string) => {
    patchProposalInSessions(messageId, proposalId, {
      status: 'cancelled',
      resultMessage: 'Cancelled before sending.'
    });
  };

  const handleSendMessage = async (
    content: string,
    attachments?: { mimeType: string; data: string; name?: string; size?: number; stagedId?: string }[]
  ) => {
    const requestAttachments =
      attachments && attachments.length > 0
        ? attachments.map((att) =>
            att.stagedId
              ? { mimeType: att.mimeType, name: att.name, size: att.size, stagedId: att.stagedId, data: '' }
              : { mimeType: att.mimeType, name: att.name, size: att.size, data: att.data }
          )
        : undefined;

    // Never pin multi-MB PDF/document base64 strings inside React sessions state once dispatched.
    const uiAttachments =
      attachments && attachments.length > 0
        ? attachments.map((att) => {
            const isSmallInlineImage =
              /^image\/(?:png|jpeg|jpg|webp|gif|bmp)$/i.test((att.mimeType || '').split(';')[0].trim()) &&
              att.data &&
              att.data.length <= 256 * 1024;
            return {
              mimeType: att.mimeType,
              name: att.name,
              size: att.size,
              data: isSmallInlineImage ? att.data : ''
            };
          })
        : undefined;

    const userMessage: Message = {
      id: crypto.randomUUID(),
      role: 'user',
      content,
      attachments: uiAttachments
    };

    const targetSessionId = activeSession?.id || activeSessionId;
    const updateTargetMessages = (updater: (prev: Message[]) => Message[]) => {
      setSessions((prevSessions) =>
        prevSessions.map((session) => {
          if (session.id !== targetSessionId) return session;
          const nextMessages = updater(session.messages);
          let nextTitle = session.title;
          if (
            (session.title === 'New Conversation' || session.title === 'Untitled Session') &&
            nextMessages.length > 0
          ) {
            nextTitle = buildSessionTitleFromMessages(nextMessages);
          }
          return {
            ...session,
            title: nextTitle,
            messages: nextMessages,
            updatedAt: Date.now()
          };
        })
      );
    };

    updateTargetMessages((prev) => [...prev, userMessage]);
    setIsLoading(true);

    const botMessageId = crypto.randomUUID();
    updateTargetMessages((prev) => [
      ...prev,
      { id: botMessageId, role: 'model', content: '' }
    ]);

    try {
      const chatPayloadBody = JSON.stringify({
        prompt: content,
        history: sanitizeMessagesForStorage(messages)
          .slice(-16)
          .map((m) => ({
            role: m.role,
            content: (m.content || '').slice(0, 4000)
          })),
        attachments: requestAttachments,
        specialistId: 'auto',
        useSearchGrounding: 'auto',
        includeMemoryContext: true,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        utcOffsetMinutes: new Date().getTimezoneOffset()
      });

      let response = await fetchWithRetry('/api/chat', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: chatPayloadBody
      }, { maxRetries: 0 });

      if ((response.status === 401 || response.status === 403) && (await tryAutoReconnectSession())) {
        response = await fetchWithRetry('/api/chat', {
          method: 'POST',
          credentials: 'include',
          headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
          body: chatPayloadBody
        }, { maxRetries: 0 });
      }

      if (!response.ok) {
        let errorMsg = `Server error (${response.status})`;
        try {
          const errorData = await response.json();
          if (errorData.error) errorMsg = errorData.error;
        } catch {}
        throw new Error(errorMsg);
      }

      if (!response.body) throw new Error('No response body');

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let done = false;
      let fullBotResponse = '';
      let buffer = '';
      let accumulatedCitations: any[] = [];

      const processSseBlock = (block: string): boolean => {
        if (!block.trim()) return false;
        const lines = block.split(/\r?\n/);
        const dataLines: string[] = [];
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith('data:')) {
            dataLines.push(trimmed.slice(5).trim());
          }
        }
        if (dataLines.length === 0) return false;
        const dataStr = dataLines.join('\n');

        if (dataStr === '[DONE]') {
          setIsLoading(false);
          return true;
        }

        try {
          const data = JSON.parse(dataStr);

          if (data.type === 'ack') {
            updateTargetMessages((prev) =>
              prev.map((msg) =>
                msg.id === botMessageId
                  ? { ...msg, pendingStatus: 'Received — assembling context...', engine: data.engine || msg.engine }
                  : msg
              )
            );
          } else if (data.type === 'status') {
            updateTargetMessages((prev) =>
              prev.map((msg) =>
                msg.id === botMessageId && !msg.content
                  ? { ...msg, pendingStatus: data.label || 'Working...' }
                  : msg
              )
            );
          } else if (data.type === 'text') {
            fullBotResponse += data.text || '';
            updateTargetMessages((prev) =>
              prev.map((msg) =>
                msg.id === botMessageId
                  ? { ...msg, content: fullBotResponse, pendingStatus: undefined, citations: accumulatedCitations }
                  : msg
              )
            );
          } else if (data.type === 'citations') {
            accumulatedCitations = [...accumulatedCitations, ...(data.citations || [])];
            updateTargetMessages((prev) =>
              prev.map((msg) =>
                msg.id === botMessageId
                  ? { ...msg, citations: accumulatedCitations }
                  : msg
              )
            );
          } else if (data.type === 'reminder_created') {
            updateTargetMessages((prev) =>
              prev.map((msg) =>
                msg.id === botMessageId
                  ? { ...msg, reminderCreated: data.reminder }
                  : msg
              )
            );
            refreshReminders();
          } else if (data.type === 'outbound_approval_required' && data.proposal) {
            updateTargetMessages((prev) =>
              prev.map((msg) => {
                if (msg.id !== botMessageId) return msg;
                const existing = msg.pendingOutboundApprovals || [];
                if (existing.some((p) => p.id === data.proposal.id)) return msg;
                return {
                  ...msg,
                  pendingOutboundApprovals: [...existing, data.proposal as OutboundApprovalProposal]
                };
              })
            );
          } else if (data.type === 'coordinated_actions' && Array.isArray(data.actions)) {
            updateTargetMessages((prev) =>
              prev.map((msg) =>
                msg.id === botMessageId ? { ...msg, coordinatedActions: data.actions } : msg
              )
            );
          } else if (data.type === 'runtime_meta') {
            // Structured runtime metadata handled separately from user chat prose
          } else if (data.type === 'tool_result') {
            const errStr = typeof data.error === 'string' ? data.error : '';
            if (errStr.includes('GMAIL_AUTH_EXPIRED') || data.data?.errorCode === 'GMAIL_AUTH_EXPIRED') {
              clearGoogleAccessToken();
              setGmailServerConnected(false);
            }
          } else if (data.type === 'error') {
            updateTargetMessages((prev) =>
              prev.map((msg) =>
                msg.id === botMessageId
                  ? { ...msg, content: `Error: ${data.error || 'Server error'}`, pendingStatus: undefined, isError: true }
                  : msg
              )
            );
          }
        } catch {
          // ignore partial JSON frames
        }
        return false;
      };

      while (!done) {
        const { value, done: readerDone } = await reader.read();
        done = readerDone;

        if (value) {
          buffer += decoder.decode(value, { stream: !done });
          const eventBlocks = buffer.split(/\r?\n\r?\n/);
          buffer = eventBlocks.pop() || '';

          for (const block of eventBlocks) {
            if (processSseBlock(block)) {
              break;
            }
          }
        }
      }

      if (buffer.trim()) {
        processSseBlock(buffer);
      }

      if (!fullBotResponse.trim()) {
        updateTargetMessages((prev) =>
          prev.map((msg) =>
            msg.id === botMessageId && !msg.content.trim()
              ? {
                  ...msg,
                  content: 'I did not receive a complete reply before the stream closed. Please send your message again.'
                }
              : msg
          )
        );
      } else if (autoSpeakRef.current) {
        void handleSpeakMessage(botMessageId, fullBotResponse);
      }

      refreshReminders();
      setTimeout(() => {
        refreshBriefing();
      }, 600);
    } catch (error: any) {
      updateTargetMessages((prev) =>
        prev.map((msg) =>
          msg.id === botMessageId
            ? { ...msg, content: `Error: ${error.message}`, isError: true }
            : msg
        )
      );
    } finally {
      setIsLoading(false);
    }
  };

  const starterPrompts = [
    'Give me a coordinated briefing across my reminders, schedule, and messages',
    'Remind me tomorrow at 9am to call the vet and prepare a quick checklist',
    'What do you remember about me and our open follow-ups?'
  ];

  const attentionCount =
    dueReminders.length +
    assistantNotices.length +
    (briefingSnapshot?.scheduleConflictsCount || 0) +
    openCommitments.length;

  return (
    <div className="flex flex-col h-screen bg-[#0E0F13] text-slate-100 overflow-hidden">
      {/* Clean Single-Row Top Bar */}
      <header className="flex-none h-14 border-b border-white/8 px-4 sm:px-6 flex items-center justify-between gap-4 bg-[#121318] z-20">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setShowSessionsSidebar((v) => !v)}
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-300 hover:text-white hover:bg-white/8 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
            title="Conversations"
            aria-label="Toggle conversations list"
          >
            <PanelLeft className="w-4 h-4" />
          </button>
          <span className="text-base font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
            Larua
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {authResolved && !authStatus.authenticated && (
            <button
              type="button"
              onClick={() => {
                setAuthError(null);
                setAuthMode('passcode');
                setShowAuthModal(true);
              }}
              className="flex items-center gap-1.5 px-3 py-2 min-h-[40px] bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/30 text-indigo-200 rounded-xl transition-colors cursor-pointer text-xs font-medium whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
            >
              <KeyRound className="w-3.5 h-3.5 text-indigo-300" />
              <span>{authStatus.needsFirstRunClaim ? 'Set Owner Passcode' : 'Unlock Owner'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              if (autoSpeakReplies) {
                stopActiveSpeech();
              }
              setAutoSpeakReplies((v) => !v);
            }}
            className={`min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60 ${
              autoSpeakReplies
                ? 'bg-indigo-500/18 border-indigo-400/35 text-indigo-200'
                : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-300'
            }`}
            title={autoSpeakReplies ? `Auto-speak active (${selectedVoice}) — click to mute` : 'Enable automatic spoken replies'}
            aria-label={autoSpeakReplies ? 'Disable auto-speak replies' : 'Enable auto-speak replies'}
          >
            {autoSpeakReplies ? <Volume2 className="w-4 h-4 text-indigo-300" /> : <VolumeX className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={handleCreateNewSession}
            className="flex items-center gap-1.5 px-3.5 py-2 min-h-[40px] bg-white/6 hover:bg-white/12 text-slate-100 rounded-xl transition-colors cursor-pointer text-xs font-medium whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Chat</span>
          </button>

          <button
            type="button"
            onClick={() => setShowCoordinatorHub((v) => !v)}
            className={`flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-xl border transition-colors cursor-pointer text-xs font-medium whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60 ${
              showCoordinatorHub
                ? 'bg-indigo-500/18 border-indigo-400/35 text-indigo-100'
                : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-200'
            }`}
            title="Today's Overview"
            aria-label="Toggle Today Overview"
          >
            <PanelRight className="w-3.5 h-3.5 text-indigo-300" />
            <span className="hidden sm:inline">Today</span>
            {attentionCount > 0 && (
              <span className="text-[11px] font-mono text-indigo-300 tabular-nums">
                {attentionCount}
              </span>
            )}
          </button>

          <div className="relative" ref={menuRef}>
            <button
              type="button"
              onClick={() => setShowMenu((v) => !v)}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-300 hover:text-white hover:bg-white/8 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400/60"
              title="Options"
              aria-label="More options"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>

            {showMenu && (
              <div className="absolute right-0 mt-2 w-56 rounded-xl bg-[#181A22] border border-white/10 shadow-2xl py-1.5 z-50 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    setShowMemoryVault(true);
                  }}
                  className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                >
                  <Database className="w-3.5 h-3.5 text-slate-400" />
                  <span>Saved Memories</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    setDrawerPanel('continuity');
                  }}
                  className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                >
                  <Fingerprint className="w-3.5 h-3.5 text-slate-400" />
                  <span>Memory History &amp; Revisions</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    setOperationsInitialTab('comms');
                    setOperationsOpenNonce((n) => n + 1);
                    setHasOpenedOperations(true);
                    setDrawerPanel('operations');
                  }}
                  className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                >
                  <ClipboardCheck className="w-3.5 h-3.5 text-slate-400" />
                  <span>Channels &amp; Tasks</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    setDrawerPanel('nightwatch');
                  }}
                  className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                >
                  <Shield className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Nightwatch Security</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    setOperationsInitialTab('learning');
                    setOperationsOpenNonce((n) => n + 1);
                    setHasOpenedOperations(true);
                    setDrawerPanel('operations');
                  }}
                  className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                >
                  <BookOpen className="w-3.5 h-3.5 text-slate-400" />
                  <span>Autonomous Learning</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    setProviderSaveNote(null);
                    setShowVoiceProviderModal(true);
                    void refreshCapabilityProviders();
                  }}
                  className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                >
                  <Sliders className="w-3.5 h-3.5 text-slate-400" />
                  <span>Voice &amp; AI Providers</span>
                </button>
                <button
                  type="button"
                  disabled={isUpdatingHandsOff}
                  onClick={() => void handleToggleHandsOffMode()}
                  className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center justify-between gap-2 cursor-pointer whitespace-nowrap disabled:opacity-50"
                >
                  <span className="flex items-center gap-2.5">
                    <Zap className={`w-3.5 h-3.5 ${handsOffMode ? 'text-emerald-400' : 'text-slate-400'}`} />
                    <span>Hands-Off Autonomy</span>
                  </span>
                  <span className={`font-mono text-[10px] ${handsOffMode ? 'text-emerald-300' : 'text-slate-400'}`}>
                    {handsOffMode ? 'ON' : 'OFF'}
                  </span>
                </button>
                {!isStandalonePwa && pwaInstallPrompt && (
                  <button
                    type="button"
                    onClick={() => void handleInstallPwa()}
                    className="w-full px-3.5 py-2.5 text-left text-indigo-200 hover:bg-indigo-500/15 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5 text-indigo-300" />
                    <span>Install App (Enable Android Share)</span>
                  </button>
                )}
                <div className="my-1 border-t border-white/8" />
                {authStatus.authenticated ? (
                  <button
                    type="button"
                    onClick={handleOwnerSignOut}
                    className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                  >
                    <KeyRound className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Sign Out ({authStatus.role || 'OWNER'})</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setShowMenu(false);
                      setAuthError(null);
                      setShowAuthModal(true);
                    }}
                    className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                  >
                    <KeyRound className="w-3.5 h-3.5 text-slate-400" />
                    <span>Owner Sign-In</span>
                  </button>
                )}

                {messages.length > 0 && (
                  <>
                    <div className="my-1 border-t border-white/8" />
                    <button
                      type="button"
                      onClick={handleExportChat}
                      className="w-full px-3.5 py-2.5 text-left text-slate-200 hover:bg-white/8 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5 text-slate-400" />
                      <span>{copiedExport ? 'Copied & Downloaded' : 'Export Conversation'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleClearHistory}
                      className="w-full px-3.5 py-2.5 text-left text-red-300 hover:bg-red-500/10 flex items-center gap-2.5 cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Clear Conversation</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Active In-App Due Reminder Notice (Only shown when triggered) */}
      {dueReminders.length > 0 && (
        <div className="flex-none bg-amber-950/35 border-b border-amber-500/25 px-4 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-amber-100">
            <Bell className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="font-medium">Reminder:</span>
            <span>{dueReminders[0].title}</span>
            <span className="text-amber-300/80 tabular-nums">
              ({new Date(dueReminders[0].dueAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleReminderBannerAction(dueReminders[0].id, 'snooze_15')}
              className="px-3 py-1 bg-white/10 hover:bg-white/15 text-amber-100 rounded-lg text-xs cursor-pointer whitespace-nowrap"
            >
              Snooze 15m
            </button>
            <button
              type="button"
              onClick={() => handleReminderBannerAction(dueReminders[0].id, 'completed')}
              className="px-3 py-1 bg-white/10 hover:bg-white/15 text-slate-100 rounded-lg text-xs cursor-pointer whitespace-nowrap"
            >
              Done
            </button>
            <button
              type="button"
              onClick={() => handleReminderBannerAction(dueReminders[0].id, 'dismissed')}
              className="px-3 py-1 bg-white/5 hover:bg-white/10 text-slate-300 rounded-lg text-xs cursor-pointer whitespace-nowrap"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Active Unread Assistant Proactive Notice (Only shown when real runtime notices exist) */}
      {assistantNotices.length > 0 && (
        <div className="flex-none bg-indigo-950/30 border-b border-indigo-500/20 px-4 sm:px-6 py-2 text-xs space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-indigo-100 min-w-0">
              {assistantNotices[0].severity === 'critical' ? (
                <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 text-indigo-300 shrink-0" />
              )}
              <span className="font-medium truncate">{assistantNotices[0].title}</span>
              <span className="text-indigo-200/80 hidden sm:inline truncate">
                — {assistantNotices[0].summary}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {assistantNotices[0].detailText && (
                <button
                  type="button"
                  onClick={() =>
                    setExpandedNoticeId((prev) =>
                      prev === assistantNotices[0].id ? null : assistantNotices[0].id
                    )
                  }
                  className="px-2.5 py-1 bg-white/10 hover:bg-white/15 text-slate-100 rounded-lg text-xs cursor-pointer whitespace-nowrap"
                >
                  {expandedNoticeId === assistantNotices[0].id ? 'Hide details' : 'Details'}
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  handleSendMessage(`Walk me through this update: ${assistantNotices[0].title}. ${assistantNotices[0].summary}`)
                }
                className="px-2.5 py-1 bg-indigo-500/30 hover:bg-indigo-500/45 text-indigo-100 rounded-lg text-xs cursor-pointer whitespace-nowrap"
              >
                Review in chat
              </button>
              <button
                type="button"
                onClick={() => handleNoticeAction(assistantNotices[0].id, 'acknowledged')}
                className="px-2.5 py-1 bg-white/10 hover:bg-white/15 text-slate-100 rounded-lg text-xs cursor-pointer whitespace-nowrap"
              >
                Got it
              </button>
              <button
                type="button"
                onClick={() => handleNoticeAction(assistantNotices[0].id, 'dismissed')}
                className="px-2.5 py-1 bg-white/5 hover:bg-white/10 text-slate-300 rounded-lg text-xs cursor-pointer whitespace-nowrap"
              >
                Dismiss
              </button>
              {assistantNotices.length > 1 && (
                <button
                  type="button"
                  onClick={handleDismissAllNotices}
                  className="px-2.5 py-1 bg-white/5 hover:bg-white/10 text-slate-400 hover:text-slate-200 rounded-lg text-xs cursor-pointer whitespace-nowrap"
                >
                  Dismiss all ({assistantNotices.length})
                </button>
              )}
            </div>
          </div>
          {expandedNoticeId === assistantNotices[0].id && assistantNotices[0].detailText && (
            <div className="rounded-xl bg-black/30 border border-white/10 p-3 text-slate-200 whitespace-pre-wrap max-h-48 overflow-y-auto">
              {assistantNotices[0].detailText}
            </div>
          )}
        </div>
      )}

      {/* Main Conversational Body */}
      <div className="flex-1 flex overflow-hidden relative">
        {showSessionsSidebar && (
          <aside className="w-68 flex-none border-r border-white/8 bg-[#121318] flex flex-col z-20 absolute inset-y-0 left-0 md:relative">
            <div className="p-3.5 border-b border-white/8 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-300">Conversations</span>
              <button
                type="button"
                onClick={() => setShowSessionsSidebar(false)}
                className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-white/8 cursor-pointer"
                aria-label="Close conversations"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {sessions.map((session) => {
                const isSelected = session.id === (activeSession?.id || activeSessionId);
                const isEditing = editingSessionId === session.id;

                return (
                  <div
                    key={session.id}
                    className={`group rounded-xl px-3 py-2 transition-colors ${
                      isSelected ? 'bg-white/10 text-white' : 'hover:bg-white/5 text-slate-300'
                    }`}
                  >
                    {isEditing ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleCommitRenameSession(session.id);
                        }}
                        className="flex items-center gap-1"
                      >
                        <input
                          type="text"
                          autoFocus
                          value={editingSessionTitle}
                          onChange={(e) => setEditingSessionTitle(e.target.value)}
                          onBlur={() => handleCommitRenameSession(session.id)}
                          className="flex-1 bg-[#1B1D26] border border-white/15 rounded px-2 py-1 text-xs text-white focus:outline-none"
                        />
                        <button
                          type="submit"
                          className="p-1 text-emerald-400 hover:bg-white/10 rounded cursor-pointer"
                          aria-label="Save name"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      </form>
                    ) : (
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => handleSelectSession(session.id)}
                          className="flex-1 text-left min-w-0 cursor-pointer"
                        >
                          <p className="text-xs font-medium truncate text-slate-100">{session.title}</p>
                        </button>

                        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingSessionId(session.id);
                              setEditingSessionTitle(session.title);
                            }}
                            className="p-1 rounded hover:bg-white/10 text-slate-400 hover:text-white cursor-pointer"
                            aria-label="Rename conversation"
                          >
                            <Pencil className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteSession(session.id)}
                            className="p-1 rounded hover:bg-red-500/20 text-slate-400 hover:text-red-300 cursor-pointer"
                            aria-label="Delete conversation"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </aside>
        )}

        <main className="flex-1 flex flex-col relative overflow-hidden">
          <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6 flex flex-col max-w-3xl w-full mx-auto">
            {messages.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center max-w-lg mx-auto my-auto py-8">
                <h1 className="text-2xl sm:text-3xl font-semibold text-white mb-3 tracking-tight text-balance">
                  Hi, I&apos;m Larua.
                </h1>
                <p className="text-sm sm:text-[15px] text-slate-400 mb-6 leading-relaxed">
                  Tell me what you need handled across reminders, schedules, email, SMS, files, or memory — I&apos;ll coordinate the steps together on your behalf.
                </p>

                {(openCommitments.length > 0 ||
                  assistantNotices.length > 0 ||
                  (briefingSnapshot?.pendingProposals?.length || 0) > 0 ||
                  (briefingSnapshot?.activeLogisticsPlansCount || 0) > 0 ||
                  (briefingSnapshot?.pendingRemindersCount || 0) > 0 ||
                  (googleUserEmail && !googleAccessToken && !gmailServerConnected)) && (
                  <div className="w-full mb-5 rounded-xl bg-[#151722] border border-indigo-500/25 p-4 text-left space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-indigo-200">
                        Active Across Your Workspace
                      </span>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          disabled={isCoordinating}
                          onClick={() => handleRunCoordinate('daily_briefing')}
                          className="text-[11px] text-indigo-300 hover:text-indigo-200 cursor-pointer font-medium disabled:opacity-50"
                        >
                          {isCoordinating ? 'Running catch-up...' : 'Run Catch-Up'}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleSendMessage('Give me a coordinated briefing across my reminders, active plans, messages, and open follow-ups.')
                          }
                          className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                        >
                          Open in chat
                        </button>
                      </div>
                    </div>
                    {briefingSnapshot?.summaryLine && (
                      <p className="text-[11px] text-slate-400 tabular-nums">{briefingSnapshot.summaryLine}</p>
                    )}

                    {googleUserEmail && !googleAccessToken && !gmailServerConnected && (
                      <div className="flex items-center justify-between gap-2 rounded-lg bg-amber-950/30 border border-amber-500/30 px-3 py-2 text-xs">
                        <span className="text-amber-200 text-[11px] leading-snug">
                          Gmail access paused on reload ({googleUserEmail})
                        </span>
                        <button
                          type="button"
                          onClick={handleGoogleSignIn}
                          className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-100 text-[11px] font-medium shrink-0 cursor-pointer"
                        >
                          Reconnect Gmail
                        </button>
                      </div>
                    )}

                    {openCommitments.slice(0, 2).map((c) => (
                      <div
                        key={c.id}
                        className="flex items-start justify-between gap-2 rounded-lg bg-black/25 border border-white/8 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="text-slate-100 font-medium truncate">{c.title}</p>
                          {c.lastEvidenceSummary && (
                            <p className="text-slate-400 text-[11px] truncate">{c.lastEvidenceSummary}</p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCommitmentDone(c.id)}
                          className="px-2 py-1 rounded bg-white/8 hover:bg-white/15 text-slate-200 text-[11px] shrink-0 cursor-pointer"
                        >
                          Done
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex flex-col gap-2 w-full">
                  {starterPrompts.map((promptText, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handleSendMessage(promptText)}
                      className="px-4 py-3 bg-[#15171E] hover:bg-[#1B1E27] border border-white/8 hover:border-white/15 rounded-xl text-left text-sm text-slate-200 transition-colors cursor-pointer"
                    >
                      {promptText}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex flex-col py-2">
                {messages.map((message) => (
                  <ChatMessage
                    key={message.id}
                    message={message}
                    onPinToMemory={handlePinMessageToMemory}
                    onApproveOutboundSend={handleApproveOutboundSend}
                    onSaveOutboundDraft={handleSaveOutboundDraft}
                    onCancelOutboundSend={handleCancelOutboundSend}
                    onSpeakMessage={handleSpeakMessage}
                    speakingMessageId={speakingMessageId}
                    speechLoadingMessageId={speechLoadingMessageId}
                    speechError={speechError}
                  />
                ))}
                <div ref={messagesEndRef} className="h-2" />
              </div>
            )}
          </div>

          <div className="px-4 sm:px-6 pb-5 pt-2 max-w-3xl w-full mx-auto">
            <ChatInput
              onSend={handleSendMessage}
              isLoading={isLoading}
              pauseLiveListening={Boolean(speakingMessageId || speechLoadingMessageId)}
              droppedBatch={droppedBatch}
              onDroppedBatchHandled={() => setDroppedBatch(null)}
            />
          </div>
        </main>

        {showCoordinatorHub && (
          <AssistantHubPanel
            briefing={briefingSnapshot}
            dueReminders={dueReminders}
            googleUserEmail={googleUserEmail}
            gmailConnected={Boolean(googleAccessToken || gmailServerConnected)}
            isCoordinating={isCoordinating}
            isRunningHeartbeat={isRunningHeartbeat}
            resolvingProposalId={resolvingProposalId}
            lastCoordSummary={lastCoordSummary}
            onClose={() => setShowCoordinatorHub(false)}
            onRunCoordinate={handleRunCoordinate}
            onRunHeartbeatTick={handleRunHeartbeatTick}
            onResolveProposal={handleResolveStagedProposal}
            onAdvanceLogisticsPlan={handleAdvanceLogisticsPlan}
            onDelegateToChat={(p) => handleSendMessage(p)}
            onReminderAction={handleReminderBannerAction}
            onCommitmentDone={handleCommitmentDone}
            onNoticeAction={handleNoticeAction}
            onConnectGmail={handleGoogleSignIn}
            onOpenOperationsDrawer={(tab) => {
              if (tab === 'continuity') {
                setDrawerPanel('continuity');
                return;
              }
              setOperationsInitialTab(tab || 'comms');
              setOperationsOpenNonce((n) => n + 1);
              setHasOpenedOperations(true);
              setDrawerPanel('operations');
            }}
          />
        )}
      </div>

      {isDraggingFile && (
        <div className="fixed inset-0 z-50 bg-[#0E0F13]/85 backdrop-blur-sm flex items-center justify-center p-6 pointer-events-none">
          <div className="max-w-md w-full rounded-2xl border-2 border-dashed border-indigo-400/70 bg-[#16181F] p-8 text-center shadow-2xl space-y-2">
            <p className="text-base font-semibold text-white">Drop files to attach to Larua</p>
            <p className="text-xs text-slate-400">
              Text, code, PDFs, or images up to 10 MB will be attached to your current message.
            </p>
          </div>
        </div>
      )}

      {/* Optional On-Demand Continuity / Operations Modal (Kept mounted once opened so drafts & threads persist) */}
      {(drawerPanel || hasOpenedOperations) && (
        <div className={drawerPanel ? 'fixed inset-0 bg-black/75 flex items-center justify-center p-4 z-50' : 'hidden'}>
          <div className="bg-[#14151B] border border-white/10 rounded-2xl max-w-5xl w-full p-5 sm:p-6 shadow-2xl text-xs space-y-4 max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between border-b border-white/10 pb-3 flex-none">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDrawerPanel('continuity')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap ${
                    drawerPanel === 'continuity'
                      ? 'bg-indigo-600 text-white'
                      : 'bg-white/5 text-slate-300 hover:text-white'
                  }`}
                >
                  Memory History &amp; Revisions
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHasOpenedOperations(true);
                    setDrawerPanel('operations');
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap ${
                    drawerPanel === 'operations'
                      ? 'bg-indigo-600 text-white'
                      : 'bg-white/5 text-slate-300 hover:text-white'
                  }`}
                >
                  Reminders &amp; Activity
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerPanel('nightwatch')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap ${
                    drawerPanel === 'nightwatch'
                      ? 'bg-indigo-600 text-white'
                      : 'bg-white/5 text-slate-300 hover:text-white'
                  }`}
                >
                  Nightwatch Security
                </button>
              </div>
              <button
                type="button"
                onClick={() => setDrawerPanel(null)}
                className="p-2 hover:bg-white/10 rounded-lg text-slate-400 hover:text-white transition-colors cursor-pointer"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto flex-1 pr-1">
              {drawerPanel === 'continuity' && <PortableContinuityView />}
              {drawerPanel === 'nightwatch' && <NightwatchView />}
              {(drawerPanel === 'operations' || hasOpenedOperations) && (
                <div className={drawerPanel === 'operations' ? 'block' : 'hidden'}>
                  <BoundedOperationsView
                    initialSubTab={operationsInitialTab}
                    openRequestNonce={operationsOpenNonce}
                    googleUserEmail={googleUserEmail}
                    googleAccessToken={googleAccessToken}
                    gmailServerConnected={gmailServerConnected}
                    onGmailServerStatusChange={setGmailServerConnected}
                    onGoogleSignIn={handleGoogleSignIn}
                    onGoogleSignOut={handleGoogleSignOut}
                    onRemindersChanged={(all) =>
                      setDueReminders(all.filter((r) => r.status === 'triggered'))
                    }
                    onReviewInChat={(prompt) => {
                      setDrawerPanel(null);
                      void handleSendMessage(prompt);
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Saved Memories Modal (Only opened via More menu) */}
      <UnifiedMemoryVaultView
        isOpen={showMemoryVault}
        onClose={() => setShowMemoryVault(false)}
      />

      {/* In-UI Confirmation Modal for Clearing History */}
      {confirmClearHistory && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="max-w-sm w-full rounded-2xl bg-[#16181F] border border-white/10 p-5 space-y-4 shadow-2xl">
            <h3 className="text-sm font-semibold text-white">Clear current conversation?</h3>
            <p className="text-xs text-slate-400">
              This clears messages in the active conversation. Saved long-term memories stay intact.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmClearHistory(false)}
                className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmClearHistory}
                className="px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-medium cursor-pointer"
              >
                Clear
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Owner Authentication & First-Run Claim Modal */}
      {showAuthModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <form
            onSubmit={handleOwnerSignIn}
            className="max-w-md w-full rounded-2xl bg-[#16181F] border border-white/10 p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                {authMode === 'token'
                  ? 'Sign In with Bridge Token'
                  : authStatus.needsFirstRunClaim
                  ? 'Set Your Owner Passcode'
                  : 'Owner Unlock'}
              </h3>
              <button
                type="button"
                onClick={() => setShowAuthModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
                aria-label="Close sign-in"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              {authMode === 'token'
                ? 'Authenticate with a server bridge credential to enable persistent access.'
                : authStatus.needsFirstRunClaim
                ? 'One-time setup: choose a passcode to keep full Larua AI access active for 30 days across reloads and server restarts—no bridge token searching required.'
                : 'Enter your owner passcode once to stay signed in for 30 days across reloads and server restarts.'}
            </p>

            {authMode === 'token' ? (
              <input
                type="password"
                value={bridgeTokenInput}
                onChange={(e) => setBridgeTokenInput(e.target.value)}
                placeholder="Paste bridge token"
                autoFocus
                className="w-full px-3 py-2 rounded-xl bg-[#0E0F13] border border-white/15 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
              />
            ) : (
              <div className="space-y-2.5">
                <input
                  type="password"
                  value={passcodeInput}
                  onChange={(e) => setPasscodeInput(e.target.value)}
                  placeholder={authStatus.needsFirstRunClaim ? 'Choose passcode (min 4 characters)' : 'Enter owner passcode'}
                  autoFocus
                  className="w-full px-3 py-2 rounded-xl bg-[#0E0F13] border border-white/15 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                />
                {authStatus.needsFirstRunClaim && (
                  <input
                    type="password"
                    value={confirmPasscodeInput}
                    onChange={(e) => setConfirmPasscodeInput(e.target.value)}
                    placeholder="Confirm owner passcode"
                    className="w-full px-3 py-2 rounded-xl bg-[#0E0F13] border border-white/15 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-indigo-400"
                  />
                )}
              </div>
            )}

            {authError && <p className="text-xs text-red-300">{authError}</p>}

            <div className="flex items-center justify-between pt-1">
              <button
                type="button"
                onClick={() => {
                  setAuthError(null);
                  setAuthMode((prev) => (prev === 'passcode' ? 'token' : 'passcode'));
                }}
                className="text-[11px] text-slate-400 hover:text-indigo-300 underline underline-offset-2 cursor-pointer"
              >
                {authMode === 'passcode' ? 'Use Bridge Token instead' : 'Use Owner Passcode instead'}
              </button>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAuthModal(false)}
                  className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={authSubmitting}
                  className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                >
                  {authSubmitting
                    ? 'Unlocking...'
                    : authMode === 'token'
                    ? 'Sign In'
                    : authStatus.needsFirstRunClaim
                    ? 'Save & Unlock'
                    : 'Unlock'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Voice & Interchangeable AI Capability Providers Modal (No API Keys Exposed) */}
      {showVoiceProviderModal && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="max-w-lg w-full rounded-2xl bg-[#16181F] border border-white/10 p-5 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sliders className="w-4 h-4 text-indigo-300" />
                <h3 className="text-sm font-semibold text-white">Voice &amp; Capability Providers</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowVoiceProviderModal(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
                aria-label="Close voice settings"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl bg-black/25 border border-white/8 p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-slate-100 font-medium">Auto-Speak Replies</p>
                  <p className="text-[11px] text-slate-400">
                    Automatically read new assistant replies aloud with neural speech.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (autoSpeakReplies) stopActiveSpeech();
                    setAutoSpeakReplies((v) => !v);
                  }}
                  className={`px-3 py-1.5 rounded-lg font-medium cursor-pointer border ${
                    autoSpeakReplies
                      ? 'bg-indigo-600 border-indigo-400 text-white'
                      : 'bg-white/6 border-white/10 text-slate-300'
                  }`}
                >
                  {autoSpeakReplies ? 'On' : 'Off'}
                </button>
              </div>

              <div className="flex items-center justify-between gap-3 pt-2 border-t border-white/8">
                <div>
                  <p className="text-slate-100 font-medium">Neural Voice</p>
                  <p className="text-[11px] text-slate-400">Default voice for spoken responses.</p>
                </div>
                <select
                  value={selectedVoice}
                  onChange={(e) => {
                    const next = e.target.value as GeminiSpeechVoice;
                    setSelectedVoice(next);
                    void handleUpdateCapabilityPref({ ttsVoice: next });
                  }}
                  aria-label="Select neural voice"
                  className="bg-[#0E0F13] border border-white/15 rounded-lg px-2.5 py-1.5 text-slate-100"
                >
                  <option value="Kore">Kore (Warm / Clear)</option>
                  <option value="Zephyr">Zephyr (Bright / Crisp)</option>
                  <option value="Puck">Puck (Conversational)</option>
                  <option value="Charon">Charon (Deep / Grounded)</option>
                  <option value="Fenrir">Fenrir (Resonant)</option>
                </select>
              </div>
            </div>

            <div className="rounded-xl bg-black/25 border border-white/8 p-3.5 space-y-2">
              <div>
                <p className="text-slate-100 font-medium">Multimodal Capability Provider</p>
                <p className="text-[11px] text-slate-400">
                  Server-side capability status for Vision, Listening (STT), Speaking (TTS), and Image Generation.
                </p>
              </div>
              <div className="space-y-1.5 pt-1">
                {capabilityProviders.map((p) => (
                  <div key={p.id} className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-300">{p.displayName}</span>
                    <span
                      className={
                        p.configured
                          ? 'text-emerald-300 font-mono'
                          : 'text-slate-500 font-mono'
                      }
                    >
                      {p.configured ? 'Configured' : `Set ${p.envVarsRequired.join(', ')}`}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {providerSaveNote && (
              <p className="text-[11px] text-indigo-300">{providerSaveNote}</p>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowVoiceProviderModal(false)}
                className="px-4 py-2 rounded-xl bg-white/8 hover:bg-white/15 text-white text-xs font-medium cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
