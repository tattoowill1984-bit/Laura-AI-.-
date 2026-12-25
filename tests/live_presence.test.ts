import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  LivePresenceController,
  MediaStreamLike,
  MediaTrackLike,
  SpeechRecognitionLike,
  isExplicitSnapshotRequest
} from '../src/lib/livePresenceController';

function makeTrack(kind: 'audio' | 'video') {
  let stopped = false;
  const listeners = new Map<string, Set<() => void>>();
  const track: MediaTrackLike & { isStopped: () => boolean; fireEnded: () => void } = {
    kind,
    onended: null,
    stop() {
      stopped = true;
    },
    addEventListener(type: string, listener: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    isStopped: () => stopped,
    fireEnded() {
      track.onended?.(undefined as any);
      for (const fn of listeners.get('ended') || []) fn();
    }
  };
  return track;
}

function makeStream(audioTracks: MediaTrackLike[], videoTracks: MediaTrackLike[]): MediaStreamLike {
  const audios = [...audioTracks];
  const videos = [...videoTracks];
  return {
    getTracks: () => [...audios, ...videos],
    getAudioTracks: () => [...audios],
    getVideoTracks: () => [...videos],
    addTrack(t: MediaTrackLike) {
      if (t.kind === 'video') videos.push(t);
      else audios.push(t);
    }
  };
}

function makeRecognition() {
  let started = 0;
  let stopped = 0;
  const rec: SpeechRecognitionLike & {
    stats: () => { started: number; stopped: number };
    emitFinal: (text: string) => void;
    emitError: (code: string) => void;
    emitEnd: () => void;
  } = {
    continuous: false,
    interimResults: false,
    lang: 'en-US',
    onresult: null,
    onerror: null,
    onend: null,
    start() {
      started++;
    },
    stop() {
      stopped++;
    },
    stats: () => ({ started, stopped }),
    emitFinal(text: string) {
      rec.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: text } }]
      });
    },
    emitError(code: string) {
      rec.onerror?.({ error: code });
    },
    emitEnd() {
      rec.onend?.();
    }
  };
  return rec;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('LivePresenceController', () => {
  it('detects explicit snapshot requests and rejects ordinary speech', () => {
    assert.equal(isExplicitSnapshotRequest('Hey Larua what time is it'), false);
    assert.equal(isExplicitSnapshotRequest('Summarize my notes from today'), false);
    assert.equal(isExplicitSnapshotRequest('How are you doing'), false);
    assert.equal(isExplicitSnapshotRequest('Can you take a photo'), true);
    assert.equal(isExplicitSnapshotRequest('Look at this'), true);
    assert.equal(isExplicitSnapshotRequest('What do you see?'), true);
    assert.equal(isExplicitSnapshotRequest('Snap a picture of this label'), true);
    assert.equal(isExplicitSnapshotRequest('Check this out please'), true);
  });

  it('starts camera+mic, never captures frames automatically, and captures only when explicitly asked', async () => {
    const audioTrack = makeTrack('audio');
    const videoTrack = makeTrack('video');
    const rec = makeRecognition();
    const sent: Array<{ text: string; hasSnap: boolean }> = [];
    let captureCalls = 0;

    const ctrl = new LivePresenceController({
      getUserMedia: async () => makeStream([audioTrack], [videoTrack]),
      createRecognition: () => rec,
      silenceMs: 25,
      captureFrame: () => {
        captureCalls++;
        return { mimeType: 'image/jpeg', data: 'ZmFrZQ==', name: 'snap.jpg', size: 4 };
      },
      onUtterance: (text, snap) => sent.push({ text, hasSnap: Boolean(snap) }),
      onStateChange: () => {}
    });

    const state = await ctrl.start();
    assert.equal(state.status, 'active');
    assert.equal(state.hasAudio, true);
    assert.equal(state.hasVideo, true);
    assert.equal(rec.stats().started, 1);

    // Ordinary utterance must NOT capture camera frame
    rec.emitFinal('Hey Larua how is the weather');
    await wait(60);
    assert.equal(captureCalls, 0);
    assert.deepEqual(sent[0], { text: 'Hey Larua how is the weather', hasSnap: false });

    // Explicit snapshot utterance MUST capture exactly one frame
    rec.emitFinal('Take a photo of what I am holding');
    await wait(60);
    assert.equal(captureCalls, 1);
    assert.deepEqual(sent[1], { text: 'Take a photo of what I am holding', hasSnap: true });

    // Explicit manual capture works while active
    const manual = ctrl.captureSnapshot();
    assert.ok(manual);
    assert.equal(captureCalls, 2);

    // Stop releases all tracks and blocks further captures
    ctrl.stop();
    assert.equal(audioTrack.isStopped(), true);
    assert.equal(videoTrack.isStopped(), true);
    assert.equal(rec.stats().stopped, 1);
    assert.equal(ctrl.captureSnapshot(), null);
    assert.equal(ctrl.getSnapshot().status, 'idle');
  });

  it('pauses utterance dispatch while LARUA is busy speaking/thinking', async () => {
    const rec = makeRecognition();
    let busy = true;
    const sent: string[] = [];

    const ctrl = new LivePresenceController({
      getUserMedia: async () => makeStream([makeTrack('audio')], []),
      createRecognition: () => rec,
      silenceMs: 20,
      isBusy: () => busy,
      onUtterance: (text) => sent.push(text),
      onStateChange: () => {}
    });

    await ctrl.start({ audioOnly: true });
    rec.emitFinal('echo from speaker');
    await wait(50);
    assert.equal(sent.length, 0);

    busy = false;
    rec.emitFinal('real user question');
    await wait(50);
    assert.deepEqual(sent, ['real user question']);
    ctrl.stop();
  });

  it('recovers cleanly to audio-only when camera fails (including NotAllowedError) and supports retryCamera', async () => {
    const audioTrack = makeTrack('audio');
    const retryVideoTrack = makeTrack('video');
    let attempt = 0;

    const ctrl = new LivePresenceController({
      getUserMedia: async (constraints) => {
        attempt++;
        if (constraints.audio && constraints.video) {
          const err = new Error('Camera blocked');
          err.name = 'NotAllowedError';
          throw err;
        }
        if (constraints.audio && !constraints.video) {
          return makeStream([audioTrack], []);
        }
        return makeStream([], [retryVideoTrack]);
      },
      createRecognition: () => makeRecognition(),
      captureFrame: () => ({ mimeType: 'image/jpeg', data: 'ok', name: 'snap.jpg', size: 2 }),
      onUtterance: () => {},
      onStateChange: () => {}
    });

    const state = await ctrl.start();
    assert.equal(attempt, 2);
    assert.equal(state.status, 'active');
    assert.equal(state.hasAudio, true);
    assert.equal(state.hasVideo, false);
    assert.match(state.cameraError || '', /Camera access denied.*voice is still active/i);
    assert.equal(ctrl.captureSnapshot(), null);

    // Retry camera attaches video without interrupting voice
    const recovered = await ctrl.retryCamera();
    assert.equal(recovered, true);
    assert.equal(ctrl.getSnapshot().hasVideo, true);
    assert.equal(ctrl.getSnapshot().cameraError, null);
    assert.equal(audioTrack.isStopped(), false);

    // Mid-session camera disconnect keeps voice alive
    retryVideoTrack.fireEnded();
    assert.equal(ctrl.getSnapshot().status, 'active');
    assert.equal(ctrl.getSnapshot().hasVideo, false);
    assert.equal(ctrl.getSnapshot().hasAudio, true);
    assert.match(ctrl.getSnapshot().cameraError || '', /disconnected/i);

    ctrl.stop();
    assert.equal(audioTrack.isStopped(), true);
  });

  it('handles full permission denial cleanly with error state and zero leaked tracks', async () => {
    const ctrl = new LivePresenceController({
      getUserMedia: async () => {
        const err = new Error('Permission denied');
        err.name = 'NotAllowedError';
        throw err;
      },
      createRecognition: () => makeRecognition(),
      onUtterance: () => {},
      onStateChange: () => {}
    });

    const state = await ctrl.start();
    assert.equal(state.status, 'error');
    assert.equal(state.hasAudio, false);
    assert.equal(state.hasVideo, false);
    assert.match(state.error || '', /Microphone permission was denied/i);
  });

  it('cancels stale getUserMedia resolution when stopped while starting and restarts cleanly', async () => {
    const staleAudio = makeTrack('audio');
    const staleVideo = makeTrack('video');
    let resolvePending!: (s: MediaStreamLike) => void;
    let callNum = 0;
    const freshAudio = makeTrack('audio');
    const freshVideo = makeTrack('video');

    const ctrl = new LivePresenceController({
      getUserMedia: async () => {
        callNum++;
        if (callNum === 1) {
          return new Promise<MediaStreamLike>((resolve) => {
            resolvePending = resolve;
          });
        }
        return makeStream([freshAudio], [freshVideo]);
      },
      createRecognition: () => makeRecognition(),
      onUtterance: () => {},
      onStateChange: () => {}
    });

    const pendingStart = ctrl.start();
    assert.equal(ctrl.getSnapshot().status, 'starting');

    // Stop while permission prompt is still open
    ctrl.stop();
    assert.equal(ctrl.getSnapshot().status, 'idle');

    // Now the stale permission resolves — tracks must stop immediately!
    resolvePending(makeStream([staleAudio], [staleVideo]));
    await pendingStart;
    assert.equal(staleAudio.isStopped(), true);
    assert.equal(staleVideo.isStopped(), true);
    assert.equal(ctrl.getSnapshot().status, 'idle');

    // Restart acquires fresh tracks cleanly
    const restarted = await ctrl.restart();
    assert.equal(restarted.status, 'active');
    assert.equal(freshAudio.isStopped(), false);
    assert.equal(freshVideo.isStopped(), false);

    // Stopping again releases fresh tracks
    ctrl.stop();
    assert.equal(freshAudio.isStopped(), true);
    assert.equal(freshVideo.isStopped(), true);
  });

  it('stops cleanly when SpeechRecognition reports not-allowed permission revocation', async () => {
    const audioTrack = makeTrack('audio');
    const videoTrack = makeTrack('video');
    const rec = makeRecognition();

    const ctrl = new LivePresenceController({
      getUserMedia: async () => makeStream([audioTrack], [videoTrack]),
      createRecognition: () => rec,
      onUtterance: () => {},
      onStateChange: () => {}
    });

    await ctrl.start();
    rec.emitError('not-allowed');
    assert.equal(ctrl.getSnapshot().status, 'error');
    assert.equal(audioTrack.isStopped(), true);
    assert.equal(videoTrack.isStopped(), true);
    assert.match(ctrl.getSnapshot().error || '', /Microphone permission is blocked/i);
  });
});
